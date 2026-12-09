// The Jira client's writes: the request shapes, the provenance marker in WIKI format on every text a write carries, Markdown converted to
// wiki, a transition resolved from its name per ticket, no retry of a write, and a refused write when there is no run id.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CredentialChain } from '../github/credentials.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from '../github/http.js';
import { JiraClient, jiraStarted } from './client.js';
import { JiraApiError, UnknownTransitionError } from './errors.js';
import { FakeJira } from './fakeJira.js';

const json = (status: number, body: unknown): HttpResponse => ({ status, text: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const empty = (status: number): HttpResponse => ({ status, text: '', headers: {} });
const BASE = 'https://jira.example.test';
const MARK = /----\n_Written by J\.O\.B\.S — run run-1_/;

class Fake implements HttpTransport {
  readonly sent: HttpRequest[] = [];
  constructor(private readonly handler: (req: HttpRequest, n: number) => HttpResponse) {}
  async send(req: HttpRequest): Promise<HttpResponse> {
    this.sent.push(req);
    return this.handler(req, this.sent.length);
  }
}
function make(handler: (req: HttpRequest, n: number) => HttpResponse) {
  const t = new Fake(handler);
  const jira = new JiraClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials: new CredentialChain([{ name: 'env', get: async () => 'pat' }]), baseUrl: () => BASE });
  return { jira, t };
}
const W = { runId: 'run-1' };
const body = (r: HttpRequest): Record<string, any> => JSON.parse(r.body!) as Record<string, any>;
const post = (t: Fake): HttpRequest => t.sent.find((r) => r.method === 'POST')!;

const TRANSITIONS = { transitions: [{ id: '21', name: 'In Progress', to: { name: 'In Progress' } }, { id: '31', name: 'Done', to: { name: 'Done' } }] };

test('transition by id: POST /transitions with the id and a comment that carries the wiki marker', async () => {
  const { jira, t } = make(() => empty(204));
  const moved = await jira.transition('ABC-1', { id: '21' }, W);
  assert.equal(t.sent.length, 1, 'by id there is no lookup');
  assert.equal(t.sent[0]!.method, 'POST');
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/issue/ABC-1/transitions`);
  const b = body(t.sent[0]!);
  assert.deepEqual(b.transition, { id: '21' });
  assert.match(b.update.comment[0].add.body, MARK);
  assert.equal(moved.id, '21');
});

test('transition by NAME is resolved against this ticket\'s own transitions, ignoring case, then sent by id', async () => {
  const { jira, t } = make((req) => (req.method === 'GET' ? json(200, TRANSITIONS) : empty(204)));
  const moved = await jira.transition('ABC-1', { name: 'done' }, { ...W, comment: 'All merged.' });
  assert.equal(t.sent.length, 3, 'the transitions, the comments (is this note there already?), the move');
  assert.equal(moved.name, 'Done');
  const b = body(post(t));
  assert.deepEqual(b.transition, { id: '31' });
  assert.match(b.update.comment[0].add.body, /^All merged\./);
  assert.match(b.update.comment[0].add.body, MARK);
});

test('an unknown transition name writes nothing and carries what Jira offers (the h13 path asks once)', async () => {
  const { jira, t } = make(() => json(200, TRANSITIONS));
  await assert.rejects(jira.transition('ABC-1', { name: 'Ship it' }, W), (e: Error) => e instanceof UnknownTransitionError && e.available.length === 2 && /In Progress, Done/.test(e.message));
  assert.equal(t.sent.length, 1, 'only the lookup was sent');
  assert.equal(t.sent[0]!.method, 'GET');
});

test('assign: PUT /assignee with {name} (Data Center takes the login, not an account id)', async () => {
  const { jira, t } = make(() => empty(204));
  await jira.assign('ABC-1', 'alice', W);
  assert.equal(t.sent[0]!.method, 'PUT');
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/issue/ABC-1/assignee`);
  assert.deepEqual(body(t.sent[0]!), { name: 'alice' });
});

test('comment: Markdown becomes wiki and the marker is appended in wiki format', async () => {
  const { jira, t } = make(() => json(201, { id: '1' }));
  await jira.comment('ABC-1', '## Questions\n\n- is **this** blue?', W);
  const b = body(post(t));
  assert.equal(post(t).url, `${BASE}/rest/api/2/issue/ABC-1/comment`);
  assert.match(b.body, /^h2\. Questions\n\n\* is \*this\* blue\?/);
  assert.match(b.body, MARK);
  assert.ok(!/\*\*/.test(b.body), 'no Markdown bold left');
});

test('editIssue: description (and summary) go as update/set, converted, with the marker; a summary-only edit is refused', async () => {
  const { jira, t } = make(() => empty(204));
  await jira.editIssue('ABC-1', { summary: 'New title', description: '# Story\n\n- one' }, W);
  assert.equal(t.sent[0]!.method, 'PUT');
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/issue/ABC-1`);
  const b = body(t.sent[0]!);
  assert.equal(b.update.summary[0].set, 'New title');
  assert.match(b.update.description[0].set, /^h1\. Story\n\n\* one/);
  assert.match(b.update.description[0].set, MARK);
  // @ts-expect-error a description is required: it is what carries the marker
  await assert.rejects(jira.editIssue('ABC-1', { summary: 'x' }, W), /description/);
});

test('create: POST /issue with project, summary, issue type (Story by default) and a marked wiki description; resolves to the key', async () => {
  const { jira, t } = make(() => json(201, { id: '10', key: 'ABC-9' }));
  const made = await jira.create({ projectKey: 'ABC', summary: 'Do the thing', description: 'As a user...' }, W);
  assert.deepEqual(made, { key: 'ABC-9', id: '10' });
  const f = body(t.sent[0]!).fields;
  assert.deepEqual(f.project, { key: 'ABC' });
  assert.deepEqual(f.issuetype, { name: 'Story' });
  assert.equal(f.summary, 'Do the thing');
  assert.match(f.description, MARK);
});

test('create: extra custom text fields ride along in wiki markup, unmarked; only customfield ids, never a core field', async () => {
  const { jira, t } = make(() => json(201, { id: '10', key: 'ABC-9' }));
  await jira.create({ projectKey: 'ABC', summary: 's', description: 'd', fields: { customfield_10100: '- one\n- two' } }, W);
  const f = body(t.sent[0]!).fields;
  assert.equal(f.customfield_10100, '* one\n* two');
  assert.doesNotMatch(f.customfield_10100, /Written by/);
  assert.match(f.description, MARK);
  await assert.rejects(jira.create({ projectKey: 'ABC', summary: 's', description: 'd', fields: { summary: 'x' } }, W), /not a custom field id/);
  assert.equal(t.sent.length, 1, 'a refused field sends nothing');
});

test('worklog: timeSpent, a marked comment, and a started time in the format Jira reads (+0000, not Z)', async () => {
  const { jira, t } = make(() => json(201, { id: '5' }));
  await jira.worklog('ABC-1', { timeSpent: '1h 30m', comment: 'Standup work', started: '2026-10-17T09:00:00Z' }, W);
  const b = body(t.sent[0]!);
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/issue/ABC-1/worklog`);
  assert.equal(b.timeSpent, '1h 30m');
  assert.equal(b.started, '2026-10-17T09:00:00.000+0000');
  assert.match(b.comment, MARK);
  assert.equal(jiraStarted('2026-10-17T09:00:00+02:00'), '2026-10-17T07:00:00.000+0000');
  assert.equal(jiraStarted('not a date'), undefined);
});

test('every write is refused without a run id (nothing is sent), and a run id that could break the marker is refused', async () => {
  const { jira, t } = make(() => empty(204));
  for (const runId of ['', 'has space', 'x'.repeat(65), '../x']) {
    await assert.rejects(jira.comment('ABC-1', 'x', { runId }), /run id/);
    await assert.rejects(jira.assign('ABC-1', 'a', { runId }), /run id/);
    await assert.rejects(jira.transition('ABC-1', { id: '1' }, { runId }), /run id/);
  }
  assert.equal(t.sent.length, 0);
});

test('a write is NEVER retried: a 502 on a comment is one request and an error', async () => {
  const { jira, t } = make((req) => (req.method === 'GET' ? json(200, { comments: [] }) : json(502, {})));
  await assert.rejects(jira.comment('ABC-1', 'x', W));
  assert.equal(t.sent.filter((r) => r.method === 'POST').length, 1);
});

test('Jira\'s validation error on a write says what Jira said (a required field on create)', async () => {
  const { jira } = make(() => json(400, { errorMessages: [], errors: { customfield_10300: 'Team is required.' } }));
  await assert.rejects(jira.create({ projectKey: 'ABC', summary: 's', description: 'd' }, W), (e: Error) => e instanceof JiraApiError && /Team is required/.test(e.message));
});

test('the marker is not added twice to text that already has it', async () => {
  const { jira, t } = make(() => json(201, {}));
  await jira.comment('ABC-1', 'hello\n\n----\n_Written by J.O.B.S — run run-1_', W);
  assert.equal((body(post(t)).body.match(/Written by J\.O\.B\.S/g) ?? []).length, 1);
});

test('an empty 204 is success even when a server labels it text/html (a catch from the CLI run against the stand-in)', async () => {
  const { jira } = make(() => ({ status: 204, text: '', headers: { 'content-type': 'text/html;charset=UTF-8' } }));
  await jira.assign('ABC-1', 'alice', W);
});

// ---- Stage U item 11 (TS half): unassign ------------------------------------------------------------------------------------------

test('unassign: PUT /assignee with {name: null} (Data Center clears the assignee), no marker text, and sent once', async () => {
  const { jira, t } = make(() => empty(204));
  await jira.unassign('ABC-1', W);
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0]!.method, 'PUT');
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/issue/ABC-1/assignee`);
  assert.deepEqual(body(t.sent[0]!), { name: null });
  const flaky = make(() => ({ status: 503, text: 'down', headers: {} }));
  await assert.rejects(flaky.jira.unassign('ABC-1', W));
  assert.equal(flaky.t.sent.length, 1, 'a write is never retried');
});

test('unassign is refused without a run id, and nothing is sent', async () => {
  const { jira, t } = make(() => empty(204));
  await assert.rejects(jira.unassign('ABC-1', { runId: '' }), /run id/);
  assert.equal(t.sent.length, 0);
});

test('FakeJira records unassign as a write, with the key and the run id, and honours fail', async () => {
  const fake = new FakeJira();
  await fake.unassign('ABC-1', W);
  await fake.assign('ABC-1', 'alice', W);
  assert.deepEqual(fake.of('unassign').map((c) => c.args), [{ key: 'ABC-1', runId: 'run-1' }]);
  assert.deepEqual(fake.writes().map((c) => c.op), ['unassign', 'assign']);
  const broken = new FakeJira({ fail: { unassign: new Error('no') } });
  await assert.rejects(broken.unassign('ABC-1', W), /no/);
});

test('close as duplicate, the Jira way: the transition carries the Duplicate resolution, the link is Jira\'s Duplicate type with the ORIGINAL as the inward issue, resolutions are listed by name; Relates stays plain "relates to"', async () => {
  const { jira, t } = make((req) => (req.url.endsWith('/resolution') ? json(200, [{ name: 'Done' }, { name: 'Duplicate' }]) : empty(204)));
  assert.deepEqual(await jira.resolutions(), ['Done', 'Duplicate']);
  await jira.transition('ABC-1', { id: '31' }, { ...W, comment: 'Closed as a duplicate of ABC-2.', resolution: 'Duplicate' });
  const tb = body(t.sent.at(-1)!);
  assert.deepEqual(tb.fields, { resolution: { name: 'Duplicate' } });
  assert.deepEqual(tb.transition, { id: '31' });
  await jira.linkIssues('ABC-1', 'ABC-2', W, 'Duplicate');
  assert.deepEqual(body(t.sent.at(-1)!), { type: { name: 'Duplicate' }, inwardIssue: { key: 'ABC-2' }, outwardIssue: { key: 'ABC-1' } });
  await jira.linkIssues('ABC-1', 'ABC-2', W);
  assert.deepEqual(body(t.sent.at(-1)!), { type: { name: 'Relates' }, inwardIssue: { key: 'ABC-1' }, outwardIssue: { key: 'ABC-2' } });
  await jira.transition('ABC-1', { id: '31' }, W);
  assert.equal(body(t.sent.at(-1)!).fields, undefined, 'no resolution unless asked for');
});

const POSTED = { comments: [{ id: '7', body: 'h2. Questions\n\n* is *this* blue?\n\n----\n_Written by J.O.B.S — run older-run_' }] };

test('A comment the ticket already has (another run, other spacing) is not posted again', async () => {
  const { jira, t } = make((req) => (req.method === 'GET' ? json(200, POSTED) : json(201, {})));
  await jira.comment('ABC-1', '## Questions\n\n- is   **this** blue?', W);
  assert.equal(t.sent.length, 1, 'only the read');
  assert.match(t.sent[0]!.url, /\/issue\/ABC-1\/comment\?orderBy=-created/);
  await jira.comment('ABC-1', 'A different note.', W);
  assert.equal(t.sent.filter((r) => r.method === 'POST').length, 1, 'a new text is posted');
});

test('The same comment asked twice at once is posted once', async () => {
  const { jira, t } = make((req) => (req.method === 'GET' ? json(200, { comments: [] }) : json(201, {})));
  await Promise.all([jira.comment('ABC-1', 'Merged.', W), jira.comment('ABC-1', 'Merged.', W)]);
  assert.equal(t.sent.filter((r) => r.method === 'POST').length, 1);
});

test('A transition whose note the ticket already has moves with the marker alone', async () => {
  const { jira, t } = make((req) => (req.method === 'GET' ? json(200, POSTED) : empty(204)));
  await jira.transition('ABC-1', { id: '31' }, { ...W, comment: '## Questions\n\n- is **this** blue?' });
  const note = body(post(t)).update.comment[0].add.body as string;
  assert.doesNotMatch(note, /Questions/);
  assert.match(note, MARK);
});

// ---- the dedupe read is best effort: it never loses a note, never blocks a move, and drops only a recent repeat ----

const NOW0 = Date.parse('2026-11-18T12:00:00Z');
const ago = (ms: number): string => new Date(NOW0 - ms).toISOString();
const MIN = 60_000;
const jobs = (text: string, run = 'older-run'): string => `${text}\n\n----\n_Written by J.O.B.S — run ${run}_`;
function makeAt(handler: (req: HttpRequest, n: number) => HttpResponse, trace?: (l: string) => void) {
  const t = new Fake(handler);
  const jira = new JiraClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials: new CredentialChain([{ name: 'env', get: async () => 'pat' }]), baseUrl: () => BASE, now: () => NOW0, ...(trace ? { trace } : {}) });
  return { jira, t };
}

test('S6: a failed comment read posts the comment anyway, and the trace says a duplicate is possible', async () => {
  const lines: string[] = [];
  const { jira, t } = makeAt((req) => (req.method === 'GET' ? json(403, { errorMessages: ['no permission to browse comments'] }) : json(201, {})), (l) => lines.push(l));
  await jira.comment('ABC-1', 'Merged.', W);
  assert.equal(t.sent.filter((r) => r.method === 'POST').length, 1, 'the note is not lost');
  assert.ok(lines.some((l) => /could not read/.test(l) && /duplicate/.test(l)), lines.join('\n'));
});

test('S6: a failed comment read never blocks a transition: it moves, with the whole note', async () => {
  const { jira, t } = makeAt((req) => (req.method === 'GET' ? json(500, { errorMessages: ['boom'] }) : empty(204)));
  await jira.transition('ABC-1', { id: '31' }, { ...W, comment: 'Moved to In Review.' });
  const note = body(post(t)).update.comment[0].add.body as string;
  assert.match(note, /Moved to In Review\./, 'the note rides, a duplicate is cheaper than a lost note');
});

test('S6: the same text posted in the last 10 minutes is dropped; a deliberate repeat later posts again', async () => {
  const recent = makeAt((req) => (req.method === 'GET' ? json(200, { comments: [{ id: '1', created: ago(5 * MIN), body: 'Moved to In Review.' }] }) : json(201, {})));
  await recent.jira.comment('ABC-1', 'Moved to In Review.', W);
  assert.equal(recent.t.sent.filter((r) => r.method === 'POST').length, 0, 'five minutes ago: a repeat');
  // Two hours ago, and J.O.B.S has written something else since: the person asks for it again, on purpose.
  const later = makeAt((req) => (req.method === 'GET' ? json(200, { comments: [{ id: '2', created: ago(30 * MIN), body: jobs('Something else.') }, { id: '1', created: ago(120 * MIN), body: jobs('Moved to In Review.') }] }) : json(201, {})));
  await later.jira.comment('ABC-1', 'Moved to In Review.', W);
  assert.equal(later.t.sent.filter((r) => r.method === 'POST').length, 1, 'two hours ago and not the newest J.O.B.S comment: posts');
  // The ticket's newest J.O.B.S comment is the same text, however old: still a repeat.
  const newest = makeAt((req) => (req.method === 'GET' ? json(200, { comments: [{ id: '1', created: ago(120 * MIN), body: jobs('Moved to In Review.') }] }) : json(201, {})));
  await newest.jira.comment('ABC-1', 'Moved to In Review.', W);
  assert.equal(newest.t.sent.filter((r) => r.method === 'POST').length, 0, 'the newest J.O.B.S comment');
});

test('S6: the in-process lock is module-level: two clients asking the same text at once post it once', async () => {
  const mk = () => makeAt((req) => (req.method === 'GET' ? json(200, { comments: [] }) : json(201, {})));
  const a = mk();
  const b = mk();
  await Promise.all([a.jira.comment('ABC-1', 'Merged.', W), b.jira.comment('ABC-1', 'Merged.', W)]);
  assert.equal(a.t.sent.filter((r) => r.method === 'POST').length + b.t.sent.filter((r) => r.method === 'POST').length, 1);
});

// The run's proof attached to the ticket, in one multipart upload, never retried, refused without a run id.
test('attach: one POST /attachments, multipart with each file, the no-check header, no retry; no run id refuses before any request', async () => {
  const { jira, t } = make(() => json(200, [{ id: '10', filename: 'login.png' }, { id: '11', filename: 'run.mp4' }]));
  const out = await jira.attach('ABC-1', [{ name: 'login.png', data: new Uint8Array([1, 2, 3]), mime: 'image/png' }, { name: 'run"\n.mp4', data: new Uint8Array([4]) }], W);
  assert.deepEqual(out, [{ id: '10', name: 'login.png' }, { id: '11', name: 'run.mp4' }]);
  const r = post(t);
  assert.equal(r.url, `${BASE}/rest/api/2/issue/ABC-1/attachments`);
  assert.match(r.headers!['content-type']!, /^multipart\/form-data; boundary=----jobs[0-9a-f]{24}$/);
  assert.equal(r.headers!['x-atlassian-token'], 'no-check');
  assert.equal(r.body, undefined);
  const sent = Buffer.from(r.bytes!).toString('latin1');
  assert.match(sent, /Content-Disposition: form-data; name="file"; filename="login.png"\r\nContent-Type: image\/png\r\n\r\n\x01\x02\x03\r\n/);
  assert.match(sent, /filename="run__.mp4"\r\nContent-Type: application\/octet-stream/, 'a quote or newline in a name cannot break the form');
  const busy = make(() => json(503, { errorMessages: ['busy'] }));
  await assert.rejects(busy.jira.attach('ABC-1', [{ name: 'a', data: new Uint8Array([1]) }], W));
  assert.equal(busy.t.sent.length, 1, 'an upload that perhaps landed is never sent twice');
  const none = make(() => json(200, []));
  await assert.rejects(none.jira.attach('ABC-1', [{ name: 'a', data: new Uint8Array([1]) }], { runId: '' }), /needs a run id/);
  assert.equal(none.t.sent.length, 0);
});
