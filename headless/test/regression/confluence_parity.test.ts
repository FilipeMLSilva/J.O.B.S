// Parity: `jobs confluence` is symmetrical with `jobs jira` and `jobs gh`. Same --json envelope (`{view: "<tool>-<verb>", ...}` on success,
// `{error, ...}` with exit 1 on failure), the same verbs where they apply, the same `test` report, the same list convention (`count` = list
// length), and the SAME error classes: for one HTTP answer, whatever class the Jira client throws, the Confluence client throws an instance of it.
// A shape that drifts in either wrapper fails here, so configuration tooling can be built over all three.
import '../../../extension/src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CredentialChain } from '../../../extension/src/github/credentials';
import { HttpClient, type HttpResponse, type HttpTransport } from '../../../extension/src/github/http';
import { ConfluenceClient } from '../../../extension/src/confluence/client';
import { confluenceErrorCode } from '../../../extension/src/confluence/errors';
import { JiraClient } from '../../../extension/src/jira/client';
import { CONFLUENCE_USAGE, runConfluence } from '../../src/confluence';
import { loadConfig } from '../../src/config';
import { runGh } from '../../src/gh';
import { JIRA_USAGE, runJira } from '../../src/jira';

const ROOT = path.resolve(__dirname, '../../..');
let dir = '';
let jiraStand: { url: string; close(): Promise<void> };
let confStand: { url: string; close(): Promise<void> };
const ENV = (): NodeJS.ProcessEnv => ({ ...process.env, JOBS_JIRA_URL: jiraStand.url, JOBS_JIRA_PAT: 'p', JOBS_CONFLUENCE_URL: confStand.url, JOBS_CONFLUENCE_PAT: 'p' });

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-parity-'));
  fs.mkdirSync(path.join(dir, 'state'));
  fs.writeFileSync(path.join(dir, 'state', 'ticket.json'), JSON.stringify({ key: 'ABC-103', summary: 'Add retries', description: 'text', status: 'To Do', labels: [] }));
  fs.writeFileSync(path.join(dir, 'jira-world.json'), JSON.stringify({ viewerWrites: true, created: { key: 'ABC-901' } }));
  const j = (await import(pathToFileURL(path.join(ROOT, 'sandbox/lib/jiraRest.mjs')).href)) as { startJiraRest(e: NodeJS.ProcessEnv): Promise<typeof jiraStand> };
  const c = (await import(pathToFileURL(path.join(ROOT, 'sandbox/lib/confluenceRest.mjs')).href)) as { startConfluenceRest(e: NodeJS.ProcessEnv): Promise<typeof confStand> };
  jiraStand = await j.startJiraRest({ ...process.env, JOBS_JIRA_PAT: 'p', JOBS_SANDBOX_STATE: path.join(dir, 'state'), JOBS_SANDBOX_TICKET: path.join(dir, 'state', 'ticket.json'), JOBS_SANDBOX_MODEL: path.join(dir, 'model.jsonl') });
  confStand = await c.startConfluenceRest({ ...process.env, JOBS_CONFLUENCE_PAT: 'p' });
});
after(async () => {
  await jiraStand.close();
  await confStand.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const cfg = () => loadConfig({ env: ENV() });
const jira = (verb: string, args: string[], env = ENV()) => runJira(verb, [...args, '--json'], cfg(), env);
const conf = (verb: string, args: string[], env = ENV()) => runConfluence(verb, [...args, '--json'], cfg(), env);
const parse = (s: string): Record<string, any> => JSON.parse(s) as Record<string, any>;

test('success envelope: one JSON object, {view: "<tool>-<verb>"}, exit 0, the same in jira and confluence', async () => {
  const pairs: [string, { exitCode: number; text: string }, { exitCode: number; text: string }][] = [
    ['search', await jira('search', ['project = ABC']), await conf('search', ['release'])],
    ['view', await jira('view', ['ABC-103']), await conf('view', ['100'])],
    ['test', await jira('test', []), await conf('test', [])],
  ];
  for (const [verb, a, b] of pairs) {
    assert.equal(a.exitCode, 0, `jira ${verb}`);
    assert.equal(b.exitCode, 0, `confluence ${verb}`);
    const ja = parse(a.text);
    const jb = parse(b.text);
    assert.match(String(ja.view), new RegExp(`^jira-[a-z]+$`));
    assert.match(String(jb.view), /^confluence-[a-z]+$/);
    if (verb !== 'view') assert.equal(String(jb.view).replace('confluence-', ''), String(ja.view).replace('jira-', ''), `same view name for ${verb}`);
  }
});

test('`test` report: the same keys and the same step shape', async () => {
  const a = parse((await jira('test', [])).text);
  const b = parse((await conf('test', [])).text);
  for (const k of ['view', 'ok', 'steps', 'user']) assert.ok(k in a && k in b, `key ${k}`);
  assert.equal(typeof a.ok, typeof b.ok);
  assert.deepEqual(Object.keys(a.steps[0]).sort(), Object.keys(b.steps[0]).sort());
  assert.deepEqual(Object.keys(a.steps[0]).sort(), ['detail', 'id', 'label', 'ok']);
  assert.ok(b.steps.every((s: { id: string }) => ['server', 'myself', 'project', 'fields'].includes(s.id)), 'step ids come from the shared set');
});

test('lists carry `count` equal to the list length', async () => {
  const a = parse((await jira('search', ['project = ABC'])).text);
  assert.equal(a.count, a.issues.length);
  for (const [verb, args, key] of [['search', ['release'], 'results'], ['spaces', [], 'spaces'], ['children', ['100'], 'pages'], ['comments', ['100'], 'comments'], ['attachments', ['100'], 'attachments'], ['research', ['100'], 'pages']] as const) {
    const b = parse((await conf(verb, [...args])).text);
    assert.ok(Array.isArray(b[key]), `${verb}.${key}`);
    assert.equal(b.count, b[key].length, `${verb} count`);
    assert.match(b.view, /^confluence-/);
  }
});

test('failure envelope: exit 1 and a string `error` for the same faults in jira, confluence and gh', async () => {
  const faults: [string, () => Promise<{ exitCode: number; text: string }>][] = [
    ['jira unknown verb', () => jira('nope', [])],
    ['confluence unknown verb', () => conf('nope', [])],
    ['gh unknown verb', () => runGh('nope', ['--json'], cfg(), ENV())],
    ['jira no key', () => jira('view', [])],
    ['confluence no id', () => conf('view', [])],
    ['jira no token', () => jira('view', ['ABC-103'], { ...ENV(), JOBS_JIRA_PAT: '' })],
    ['confluence no token', () => conf('view', ['100'], { ...ENV(), JOBS_CONFLUENCE_PAT: '' })],
    ['jira wrong token', () => jira('view', ['ABC-103'], { ...ENV(), JOBS_JIRA_PAT: 'bad' })],
    ['confluence wrong token', () => conf('view', ['100'], { ...ENV(), JOBS_CONFLUENCE_PAT: 'bad' })],
  ];
  for (const [name, f] of faults) {
    const r = await f();
    assert.equal(r.exitCode, 1, name);
    const j = parse(r.text);
    assert.equal(typeof j.error, 'string', `${name}: error is a string`);
    assert.ok(!('view' in j), `${name}: a failure has no view`);
  }
  const c = parse((await conf('nope', [])).text);
  assert.equal(c.code, 'VALIDATION');
  const noTok = await Promise.all([jira('view', ['ABC-103'], { ...ENV(), JOBS_JIRA_PAT: '' }), conf('view', ['100'], { ...ENV(), JOBS_CONFLUENCE_PAT: '' })]);
  for (const r of noTok) assert.match(parse(r.text).error, /no personal access token/);
});

test('a web page instead of JSON: both `test` reports say so with html:true', async () => {
  const jr = (await import(pathToFileURL(path.join(ROOT, 'sandbox/lib/jiraRest.mjs')).href)) as { startJiraRest(e: NodeJS.ProcessEnv): Promise<typeof jiraStand> };
  const cr = (await import(pathToFileURL(path.join(ROOT, 'sandbox/lib/confluenceRest.mjs')).href)) as { startConfluenceRest(e: NodeJS.ProcessEnv): Promise<typeof confStand> };
  const jh = await jr.startJiraRest({ ...process.env, JIRA_REST_HTML: '1', JOBS_JIRA_PAT: 'p' });
  const ch = await cr.startConfluenceRest({ ...process.env, CONFLUENCE_REST_HTML: '1', JOBS_CONFLUENCE_PAT: 'p' });
  try {
    const a = await jira('test', [], { ...ENV(), JOBS_JIRA_URL: jh.url });
    const b = await conf('test', [], { ...ENV(), JOBS_CONFLUENCE_URL: ch.url });
    for (const r of [a, b]) {
      assert.equal(r.exitCode, 1);
      const j = parse(r.text);
      assert.equal(j.html, true);
      assert.match(j.steps[0].detail, /web page instead of JSON/);
    }
  } finally {
    await jh.close();
    await ch.close();
  }
});

test('common verbs exist in both wrappers (usage and dispatch)', async () => {
  for (const verb of ['test', 'search', 'view', 'comment', 'create']) {
    assert.match(JIRA_USAGE, new RegExp(`jira ${verb}\\b`), `jira ${verb}`);
    assert.match(CONFLUENCE_USAGE, new RegExp(`confluence ${verb}\\b`), `confluence ${verb}`);
  }
  // Writes: the Jira wrapper writes on the person's word; the Confluence one also needs --allow-write, and says so in its usage.
  assert.match(CONFLUENCE_USAGE, /--allow-write/);
  assert.doesNotMatch(CONFLUENCE_USAGE, /\bdelete\b/i);
  const unknown = parse((await conf('delete', ['100'])).text).error as string;
  const unknownJira = parse((await jira('delete', ['ABC-1'])).text).error as string;
  assert.match(unknown, /^unknown confluence command 'delete'\. Use /);
  assert.match(unknownJira, /^unknown jira command 'delete'\. Use /);
});

test('error classes: for one HTTP answer, the Confluence client throws an instance of whatever the Jira client throws', async () => {
  const answers: [string, HttpResponse][] = [
    ['401', { status: 401, text: '{}', headers: { 'content-type': 'application/json' } }],
    ['401 captcha', { status: 401, text: '{}', headers: { 'content-type': 'application/json', 'x-authentication-denied-reason': 'CAPTCHA_CHALLENGE' } }],
    ['403', { status: 403, text: '{"message":"no"}', headers: { 'content-type': 'application/json' } }],
    ['404', { status: 404, text: '{"message":"gone"}', headers: { 'content-type': 'application/json' } }],
    ['400', { status: 400, text: '{"message":"bad"}', headers: { 'content-type': 'application/json' } }],
    ['500', { status: 500, text: '{"message":"boom"}', headers: { 'content-type': 'application/json' } }],
    ['login page', { status: 200, text: '<!DOCTYPE html><html><body>Sign in</body></html>', headers: { 'content-type': 'text/html' } }],
    ['200 not json', { status: 200, text: 'words', headers: { 'content-type': 'application/json' } }],
  ];
  const http = (res: HttpResponse): HttpClient => new HttpClient({ transport: { send: async () => res } satisfies HttpTransport, sleep: async () => undefined, retries: 0 });
  const creds = (token: string | undefined) => new CredentialChain([{ name: 'env', get: async () => token }]);
  const thrown = async (f: () => Promise<unknown>): Promise<Error> => {
    try {
      await f();
    } catch (e) {
      return e as Error;
    }
    throw new Error('did not throw');
  };
  for (const [name, res] of answers) {
    const j = await thrown(() => new JiraClient({ http: http(res), credentials: creds('p'), baseUrl: () => 'https://jira.example.test' }).myself());
    const c = await thrown(() => new ConfluenceClient({ http: http(res), credentials: creds('p'), baseUrl: () => 'https://confluence.example.test' }).currentUser());
    assert.ok(c instanceof j.constructor, `${name}: ${c.name} must be an instance of ${j.constructor.name}`);
    assert.ok(['AUTH_FAILED', 'NOT_FOUND', 'VALIDATION', 'API_ERROR', 'NETWORK'].includes(confluenceErrorCode(c)), `${name}: code`);
  }
  const jn = await thrown(() => new JiraClient({ http: http(answers[0]![1]), credentials: creds(undefined), baseUrl: () => 'https://jira.example.test' }).myself());
  const cn = await thrown(() => new ConfluenceClient({ http: http(answers[0]![1]), credentials: creds(undefined), baseUrl: () => 'https://confluence.example.test' }).currentUser());
  assert.ok(cn instanceof jn.constructor, 'no token');
});
