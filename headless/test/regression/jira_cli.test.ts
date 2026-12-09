// `jobs jira ... --json`: the extension's Jira client from a terminal, against the sandbox's loopback REST stand-in (never a real Jira).
import '../../../extension/src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { main } from '../../src/cli';

interface Stand {
  url: string;
  pat: string;
  close(): Promise<void>;
}
let jira: Stand;
let dir = '';
let journal = '';
const STAND_IN = path.resolve(__dirname, '../../../sandbox/lib/jiraRest.mjs');

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-jira-cli-'));
  fs.mkdirSync(path.join(dir, 'state'));
  journal = path.join(dir, 'journal.jsonl');
  fs.writeFileSync(path.join(dir, 'state', 'ticket.json'), JSON.stringify({ key: 'ABC-103', summary: 'Add retries', description: 'h2. Why\n* flaky calls', status: 'To Do', labels: ['api'] }));
  fs.writeFileSync(path.join(dir, 'jira-world.json'), JSON.stringify({ viewerWrites: true, transitions: { default: [{ id: '21', name: 'In Progress' }, { id: '31', name: 'Done' }] }, created: { key: 'ABC-901' } }));
  const mod = (await import(pathToFileURL(STAND_IN).href)) as { startJiraRest(env: NodeJS.ProcessEnv): Promise<Stand> };
  jira = await mod.startJiraRest({ ...process.env, JOBS_SANDBOX_JOURNAL: journal, JOBS_SANDBOX_STATE: path.join(dir, 'state'), JOBS_SANDBOX_TICKET: path.join(dir, 'state', 'ticket.json'), JOBS_SANDBOX_MODEL: path.join(dir, 'model.jsonl'), JOBS_JIRA_PAT: 'cli-pat' });
});
after(async () => {
  await jira.close();
});

async function run(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number; out: string }> {
  let out = '';
  const code = await main(args, { ...process.env, JOBS_JIRA_URL: jira.url, JOBS_JIRA_PAT: 'cli-pat', ...extraEnv }, {}, (s) => (out += s));
  return { code, out };
}
const parse = (s: string): Record<string, any> => JSON.parse(s) as Record<string, any>;
const journalLines = (): Record<string, any>[] => fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);

test('test --json: four ok steps, exit 0', async () => {
  const r = await run(['jira', 'test', '--json']);
  assert.equal(r.code, 0);
  const j = parse(r.out);
  assert.equal(j.ok, true);
  assert.deepEqual(j.steps.map((s: { id: string }) => s.id), ['server', 'myself', 'project', 'fields']);
  assert.equal(j.user, 'sandbox.user');
  assert.doesNotMatch(r.out, /cli-pat/);
});

test('view --json: the ticket, its description as Markdown', async () => {
  const r = await run(['jira', 'view', 'ABC-103', '--json']);
  assert.equal(r.code, 0);
  const j = parse(r.out);
  assert.equal(j.view, 'jira-issue');
  assert.deepEqual({ key: j.key, summary: j.summary, status: j.status, labels: j.labels }, { key: 'ABC-103', summary: 'Add retries', status: 'To Do', labels: ['api'] });
  assert.match(j.description, /^## Why\n- flaky calls/);
});

test('search --json: the JQL goes to Jira and the tickets come back', async () => {
  const r = await run(['jira', 'search', 'project = ABC', '--json']);
  assert.equal(r.code, 0);
  const j = parse(r.out);
  assert.equal(j.count, 1);
  assert.equal(j.issues[0].key, 'ABC-103');
  assert.ok(journalLines().some((e) => /project = ABC/.test(e.jql ?? '')));
});

test('transitions, then move by NAME: resolved per ticket, journalled as a write that carries the marker', async () => {
  const t = await run(['jira', 'transitions', 'ABC-103', '--json']);
  assert.deepEqual(parse(t.out).transitions.map((x: { name: string }) => x.name), ['In Progress', 'Done']);
  const m = await run(['jira', 'move', 'ABC-103', '--to', 'in progress', '--comment', 'Starting now.', '--json']);
  assert.equal(m.code, 0, m.out);
  assert.equal(parse(m.out).transition.name, 'In Progress');
  const w = journalLines().filter((e) => e.write === 'viewer-approved' && /transitions/.test(e.path ?? '')).at(-1)!;
  assert.equal(w.transition_id, '21');
  assert.match(w.comment, /Starting now\./);
  const v = await run(['jira', 'view', 'ABC-103', '--json']);
  assert.equal(parse(v.out).status, 'In Progress');
});

test('move to an unknown name exits 1 with what Jira offers, and writes nothing', async () => {
  const before = journalLines().filter((e) => e.write).length;
  const r = await run(['jira', 'move', 'ABC-103', '--to', 'Ship it', '--json']);
  assert.equal(r.code, 1);
  const j = parse(r.out);
  assert.match(j.error, /no transition named 'Ship it'/);
  assert.equal(j.available.length, 2);
  assert.equal(journalLines().filter((e) => e.write).length, before);
});

test('assign (default: yourself), comment, create, worklog: each exits 0 with valid JSON and is journalled with the marker where it has text', async () => {
  const a = await run(["jira", "assign", "ABC-103", "--json"]); assert.equal(a.code, 0, a.out);
  assert.equal(parse(a.out).assignee, 'sandbox.user');
  const c = await run(['jira', 'comment', 'ABC-103', '--text', 'A **note**', '--json']);
  assert.equal(c.code, 0);
  assert.match(journalLines().filter((e) => /comment/.test(e.path ?? '')).at(-1)!.body, /\*note\*[\s\S]*Written by J\.O\.B\.S — run cli-/);
  const n = await run(['jira', 'create', '--project', 'ABC', '--summary', 'New thing', '--description', 'Details', '--json']);
  assert.equal(parse(n.out).key, 'ABC-901');
  const w = await run(['jira', 'worklog', 'ABC-103', '--time', '1h', '--comment', 'work', '--started', '2026-10-17T09:00:00Z', '--json']);
  assert.equal(w.code, 0);
  assert.equal(journalLines().filter((e) => /worklog/.test(e.path ?? '')).at(-1)!.started, '2026-10-17T09:00:00.000+0000');
});

test('errors are one JSON object with exit 1: no key, no JQL, unknown verb, no token, a wrong address (HTML)', async () => {
  for (const args of [['jira', 'view', '--json'], ['jira', 'search', '--json'], ['jira', 'nope', '--json'], ['jira', 'move', 'ABC-103', '--json']]) {
    const r = await run(args);
    assert.equal(r.code, 1, args.join(' '));
    assert.ok(typeof parse(r.out).error === 'string');
  }
  const noToken = await run(['jira', 'view', 'ABC-103', '--json'], { JOBS_JIRA_PAT: '' });
  assert.equal(noToken.code, 1);
  assert.match(parse(noToken.out).error, /no personal access token/);
  const bad = await run(['jira', 'view', 'ABC-103', '--json'], { JOBS_JIRA_PAT: 'wrong' });
  assert.equal(bad.code, 1);
  assert.match(parse(bad.out).error, /refused the Jira token/);
});

test('a web page instead of JSON is diagnosed (the stand-in answers a login page)', async () => {
  const mod = (await import(pathToFileURL(STAND_IN).href)) as { startJiraRest(env: NodeJS.ProcessEnv): Promise<Stand> };
  const html = await mod.startJiraRest({ ...process.env, JIRA_REST_HTML: '1', JOBS_JIRA_PAT: 'cli-pat' });
  try {
    const r = await run(['jira', 'test', '--json'], { JOBS_JIRA_URL: html.url });
    assert.equal(r.code, 1);
    const j = parse(r.out);
    assert.equal(j.html, true);
    assert.match(j.steps[0].detail, /web page instead of JSON/);
  } finally {
    await html.close();
  }
});
