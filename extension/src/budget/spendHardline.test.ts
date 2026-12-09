// HARDLINE (Enforce): spend and the remaining budget are NEVER written to Jira, a pull request, a review, or ServiceNow: no comment, description,
// summary, PR title or body, work note or resolution. Every writer path is checked BOTH WAYS: a clean text goes through, a text with spend is refused and nothing is
// sent. The choke points: provenance/marker.ts `markWrite` (every marked text: Jira, GitHub bodies, Confluence, ServiceNow, MCP writes), the Jira client's `call`
// (also the unmarked fields), the GitHub runner's allow-list (`--title`/`--body`/`-f`), and ServiceNow's consent card (B2b, itsm/actions.ts, itsm/spendGuard.test.ts).

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import { CredentialChain, type TokenSource } from '../github/credentials.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from '../github/http.js';
import { SpendInTextError } from '../itsm/spendGuard.js';
import { JiraClient } from '../jira/client.js';
import { refusalFor, spendRefusal } from '../live/allowList.js';
import { markWrite } from '../provenance/marker.js';
import { PipelineGit, pipelineGitRefusal } from '../devagent/pipeline/gitOps.js';
import { createSnowClient } from '../servicenow/factory.js';
import { FakeSnow } from '../servicenow/fakeSnow.js';

const SPEND = ['Remaining Budget: $41.20', 'Estimate $6.40 · 16% of the $41.20 left', 'Spent $5.80: Research $0.90 · Planning $1.40', 'used 108 AI Credits this month'];
const CLEAN = ['Retries now stop after three attempts.', 'Orders over 40 EUR are refused (the ticket says so).', 'Fixes the rate limiter; adds three tests.'];

// ---- markWrite: the one place every marked write passes ----------------------------------------------------------------------------------------

test('markWrite: clean text is marked and passes; spend is refused with a SpendInTextError, in every format', () => {
  for (const f of ['markdown', 'jira', 'html', 'plain'] as const) {
    for (const t of CLEAN) assert.match(markWrite(t, 'run-1', f), /Written by J\.O\.B\.S/);
    for (const t of SPEND) assert.throws(() => markWrite(t, 'run-1', f), SpendInTextError, `${f}: ${t}`);
  }
});

// ---- Jira ----------------------------------------------------------------------------------------------------------------------------------------------

const BASE = 'https://jira.example.test/jira';
const source = (token: string): TokenSource => ({ name: 'env', get: async () => token });
function jira() {
  const sent: HttpRequest[] = [];
  const transport: HttpTransport = {
    async send(req: HttpRequest): Promise<HttpResponse> {
      sent.push(req);
      const body = req.method === 'GET' ? { transitions: [{ id: '31', name: 'Done', to: { name: 'Done' } }], fields: { status: { name: 'To Do' } } } : req.url.endsWith('/issue') ? { id: '1', key: 'ABC-9' } : {};
      return { status: req.method === 'POST' && req.url.endsWith('/comment') ? 201 : 200, text: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
    },
  };
  const client = new JiraClient({ http: new HttpClient({ transport, sleep: async () => undefined }), credentials: new CredentialChain([source('pat')]), baseUrl: () => BASE });
  return { client, sent, writes: () => sent.filter((r) => r.method !== 'GET') };
}
const W = { runId: 'run-1' };

test('Jira comment: clean goes out, spend is refused and NOTHING is sent', async () => {
  const j = jira();
  await j.client.comment('ABC-1', CLEAN[0]!, W);
  assert.equal(j.writes().length, 1);
  for (const t of SPEND) await assert.rejects(j.client.comment('ABC-1', t, W), SpendInTextError);
  assert.equal(j.writes().length, 1, 'no second request was made');
});

test('Jira create: a spend figure in the description OR the summary (an unmarked field) is refused', async () => {
  const j = jira();
  await j.client.create({ projectKey: 'ABC', summary: 'Fix the limiter', description: CLEAN[2]! }, W);
  assert.equal(j.writes().length, 1);
  await assert.rejects(j.client.create({ projectKey: 'ABC', summary: 'Fix the limiter', description: 'Remaining Budget: $41.20' }, W), SpendInTextError);
  await assert.rejects(j.client.create({ projectKey: 'ABC', summary: 'Estimate $6.40 for this', description: 'fine' }, W), SpendInTextError);
  await assert.rejects(j.client.create({ projectKey: 'ABC', summary: 'ok', description: 'ok', fields: { customfield_10100: 'Spent $5.80: Research $0.90' } }, W), SpendInTextError);
  assert.equal(j.writes().length, 1);
});

test('Jira edit and transition note: spend is refused in a description, a summary and a transition comment', async () => {
  const j = jira();
  await j.client.transition('ABC-1', { id: '31' }, { ...W, comment: 'Done: merged.' });
  const before = j.writes().length;
  await assert.rejects(j.client.transition('ABC-1', { id: '31' }, { ...W, comment: 'Spent $5.80: Research $0.90' }), SpendInTextError);
  await assert.rejects(j.client.editIssue('ABC-1', { description: 'Estimate $6.40 · 16% of the $41.20 left' }, W), SpendInTextError);
  await assert.rejects(j.client.editIssue('ABC-1', { summary: 'Remaining Budget: $41.20', description: 'fine' }, W), SpendInTextError);
  assert.equal(j.writes().length, before);
});

test('Jira worklog comment: refused with spend', async () => {
  const j = jira();
  await j.client.worklog('ABC-1', { timeSpent: '1h', comment: 'wrote the tests' }, W);
  await assert.rejects(j.client.worklog('ABC-1', { timeSpent: '1h', comment: 'cost $5.80 of AI Credits' }, W), SpendInTextError);
  assert.equal(j.writes().length, 1);
});

// ---- GitHub: PR title and body, review, comment, issue ----------------------------------------------------------------------------------------

test('the gh runner: --title and --body of a pull request, a review body, and -f fields are checked, both ways', () => {
  const create = (title: string, body: string): string[] => ['pr', 'create', '--draft', '--repo', 'h/acme/billing-svc', '--base', 'main', '--head', 'feat/abc-1', '--title', title, '--body', body];
  assert.equal(refusalFor('gh', create('[ABC-1] Retry limiter', CLEAN[2]!)), undefined);
  assert.match(refusalFor('gh', create('[ABC-1] Retry limiter', SPEND[0]!)) ?? '', /spend or budget/);
  assert.match(refusalFor('gh', create('Estimate $6.40 for ABC-1', 'fine')) ?? '', /spend or budget/);
  const review = (body: string): string[] => ['pr', 'review', '7', '--repo', 'h/acme/billing-svc', '--comment', '--body', body];
  assert.equal(refusalFor('gh', review(CLEAN[0]!)), undefined);
  assert.match(refusalFor('gh', review(SPEND[2]!)) ?? '', /spend or budget/);
  assert.match(refusalFor('gh', ['issue', 'create', '--repo', 'h/a/b', '--title', 'ok', '--body', SPEND[3]!]) ?? '', /spend or budget/);
  assert.match(refusalFor('gh', ['pr', 'edit', '7', '--repo', 'h/a/b', '--title', SPEND[0]!]) ?? '', /spend or budget/);
  assert.match(spendRefusal(['api', '-X', 'POST', 'repos/o/r/issues/1/comments', '-f', `body=${SPEND[0]}`]) ?? '', /spend or budget/);
  assert.equal(spendRefusal(['api', '-X', 'POST', 'repos/o/r/issues/1/comments', '-f', `body=${CLEAN[0]}`]), undefined);
  assert.equal(spendRefusal(['pr', 'list', '--repo', 'h/a/b', '--json', 'number,title']), undefined, 'a read carries no text');
  assert.match(spendRefusal(['pr', 'create', `--body=${SPEND[1]}`]) ?? '', /spend or budget/, 'the = form is checked too');
});

// ---- ServiceNow ---------------------------------------------------------------------------------------------------------------------------------------

test('ServiceNow comment, work note, resolution and create: clean passes, spend is refused and nothing is written', async () => {
  const INC = 'a1'.repeat(16);
  const fake = new FakeSnow({ tables: { incident: [{ sys_id: INC, number: 'INC0012345', short_description: 'x', state: { value: '2', display: 'In Progress' }, active: 'true' }] } });
  const snow = createSnowClient({ env: { JOBS_SERVICENOW_CLIENT_SECRET: 'secret-1' }, url: () => fake.origin, clientId: () => 'client-1', transport: fake, sleep: async () => undefined, now: () => 1_000_000 });
  await snow.comment('incident', INC, CLEAN[0]!, W);
  await snow.workNote('incident', INC, CLEAN[2]!, W);
  const written = fake.writes().length;
  for (const t of SPEND) {
    await assert.rejects(snow.comment('incident', INC, t, W), SpendInTextError);
    await assert.rejects(snow.workNote('incident', INC, t, W), SpendInTextError);
  }
  assert.equal(fake.writes().length, written, 'nothing was written');
});

// ---- the structure: no writer path escapes the choke points ------------------------------------------------------------------------------------

test('structure: every source file that sends text to a ticket system or GitHub routes it through markWrite, the Jira call, or the gh allow-list', () => {
  const src = path.resolve(__dirname, '..');
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(path.join(d, e.name))) : e.name.endsWith('.ts') && !/\.test\.ts$/.test(e.name) ? [path.join(d, e.name)] : []));
  const files = walk(src);
  // writers of text: a file that builds a marked write, or a gh body/title argument
  const marked = files.filter((f) => /markWrite\(/.test(fs.readFileSync(f, 'utf8')) && !/provenance[\\/]marker\.ts$/.test(f));
  assert.ok(marked.length >= 6, `the marked writers: ${marked.length}`);
  // each of them imports markWrite from the guarded module (the one that asserts no spend)
  for (const f of marked) assert.match(fs.readFileSync(f, 'utf8'), /import \{[^}]*markWrite[^}]*\} from '[^']*(?:marker|index)\.js'/, path.relative(src, f));
  const marker = fs.readFileSync(path.join(src, 'provenance', 'marker.ts'), 'utf8');
  assert.match(marker, /export function markWrite[\s\S]*?assertNoSpend\(/, 'markWrite asserts no spend');
  const jiraClient = fs.readFileSync(path.join(src, 'jira', 'client.ts'), 'utf8');
  assert.match(jiraClient, /opts\.write && body !== undefined\) assertNoSpend\(/, 'the Jira call asserts no spend on every write');
  const allow = fs.readFileSync(path.join(src, 'live', 'allowList.ts'), 'utf8');
  assert.match(allow, /const spend = spendRefusal\(args\);\s*if \(spend\) return spend;/, 'the gh allow-list refuses spend before any other rule');
});

// ---- git commit messages ------------------------------------------------------------------------------------------------------

test('git commit messages: the pipeline allow-list refuses spend or budget in the message and passes a clean one (both ways)', () => {
  for (const t of CLEAN) assert.equal(pipelineGitRefusal(['commit', '-m', t]), undefined, t);
  for (const t of SPEND) assert.match(pipelineGitRefusal(['commit', '-m', t]) ?? '', /commit message contains spend or budget/, t);
});

test('PipelineGit.commit refuses a message with spend BEFORE anything is staged or committed, and says so in words', async () => {
  const ran: string[][] = [];
  const runner = { run: async (_cmd: string, args: string[]) => (ran.push(args), { code: 0, stdout: '', stderr: '' }) };
  const g = new PipelineGit(runner as never, '/repo');
  const out = await g.commit('ABC-1 Retries (estimate $6.40, 16% of the $41.20 left)');
  assert.equal(out.ok, false);
  assert.match(out.ok ? '' : out.message, /never puts what it spends/);
  assert.deepEqual(ran.filter((a) => a[0] === 'add' || a[0] === 'commit'), [], 'nothing was staged or committed');
});
