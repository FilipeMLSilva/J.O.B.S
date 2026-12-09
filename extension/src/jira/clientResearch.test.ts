// The research reads of the Jira client: comments, links, sub-tasks, attachments over ONE issue GET, the attachment
// download rule (text-like and small only), and the guarantee that none of it writes. Plus FakeJira's matching behaviour.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CredentialChain } from '../github/credentials.js';
import { EpisodeReporter } from '../github/episodes.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from '../github/http.js';
import { markWrite } from '../provenance/index.js';
import { JiraClient } from './client.js';
import { JiraForbiddenError, JiraHtmlError } from './errors.js';
import { FakeJira, restIssue } from './fakeJira.js';
import { attachmentSkip, isTextLike, researchFromIssue } from './research.js';

const BASE = 'https://jira.example.test/jira';
const json = (status: number, body: unknown): HttpResponse => ({ status, text: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

class Fake implements HttpTransport {
  readonly sent: HttpRequest[] = [];
  constructor(private readonly handler: (req: HttpRequest, n: number) => HttpResponse) {}
  async send(req: HttpRequest): Promise<HttpResponse> {
    this.sent.push(req);
    return this.handler(req, this.sent.length);
  }
}
function make(handler: (req: HttpRequest, n: number) => HttpResponse, episodes?: EpisodeReporter) {
  const t = new Fake(handler);
  const jira = new JiraClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials: new CredentialChain([{ name: 'env', get: async () => 'pat-1' }]), baseUrl: () => BASE, ...(episodes ? { episodes } : {}) });
  return { jira, t };
}

const comment = (id: string, who: string, body: string, created = '2026-10-01T10:00:00.000+0000') => ({ id, author: { displayName: who, name: who.toLowerCase() }, body, created });
const ISSUE = {
  key: 'ABC-1',
  fields: {
    comment: { comments: [comment('1', 'Ann', 'first'), comment('2', 'Bob', 'h2. Second\n* a'), comment('3', 'Cy', 'third'), comment('4', 'Di', 'fourth')] },
    issuelinks: [
      { type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, outwardIssue: { key: 'ABC-7', fields: { summary: 'Downstream', status: { name: 'To Do' } } } },
      { type: { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' }, inwardIssue: { key: 'ABC-3', fields: { summary: 'Upstream', status: { name: 'Done' } } } },
    ],
    subtasks: [{ key: 'ABC-2', fields: { summary: 'Do part one', status: { name: 'In Progress' } } }],
    attachment: [
      { id: '501', filename: 'notes.txt', mimeType: 'text/plain', size: 12 },
      { id: '502', filename: 'shot.png', mimeType: 'image/png', size: 9000 },
    ],
  },
};

test('researchContext: ONE issue GET asks for comment, issuelinks, subtasks and attachment and nothing else is sent', async () => {
  const { jira, t } = make(() => json(200, ISSUE));
  await jira.researchContext('ABC-1');
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0]!.method, 'GET');
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/issue/ABC-1?fields=comment%2Cissuelinks%2Csubtasks%2Cattachment`);
});

test('comments: the latest N, newest first, with author, created and the body as Markdown', async () => {
  const { jira } = make(() => json(200, ISSUE));
  const r = await jira.researchContext('ABC-1', { maxComments: 3 });
  assert.deepEqual(r.comments.map((c) => c.author), ['Di', 'Cy', 'Bob']);
  assert.equal(r.comments[2]!.created, '2026-10-01T10:00:00.000+0000');
  assert.match(r.comments[2]!.body, /^## Second/);
  assert.match(r.comments[2]!.body, /- a/);
  assert.equal((await jira.researchContext('ABC-1')).comments.length, 4);
});

test('a comment carrying the J.O.B.S marker is flagged jobsWritten, the others are not', () => {
  const marked = markWrite('A summary.', 'run-9', 'jira');
  const issue = { key: 'ABC-1', fields: { comment: { comments: [comment('1', 'Ann', 'plain'), comment('2', 'Bot', marked)] } } };
  const r = researchFromIssue(issue);
  assert.deepEqual(r.comments.map((c) => [c.id, c.jobsWritten]), [['2', true], ['1', false]]);
});

test('links keep key, type, direction, relation wording, summary and status', async () => {
  const { jira } = make(() => json(200, ISSUE));
  const r = await jira.researchContext('ABC-1');
  assert.deepEqual(r.links, [
    { key: 'ABC-7', type: 'Blocks', direction: 'outward', relation: 'blocks', summary: 'Downstream', status: 'To Do' },
    { key: 'ABC-3', type: 'Blocks', direction: 'inward', relation: 'is blocked by', summary: 'Upstream', status: 'Done' },
  ]);
});

test('sub-tasks and attachment metadata', async () => {
  const { jira } = make(() => json(200, ISSUE));
  const r = await jira.researchContext('ABC-1');
  assert.deepEqual(r.subtasks, [{ key: 'ABC-2', summary: 'Do part one', status: 'In Progress' }]);
  assert.deepEqual(r.attachments, [
    { id: '501', filename: 'notes.txt', mimeType: 'text/plain', size: 12 },
    { id: '502', filename: 'shot.png', mimeType: 'image/png', size: 9000 },
  ]);
});

test('an issue with none of it, or odd values, gives empty lists', () => {
  assert.deepEqual(researchFromIssue({ key: 'A-1', fields: {} }), { comments: [], links: [], subtasks: [], attachments: [] });
  assert.deepEqual(researchFromIssue({ fields: { comment: 5, issuelinks: [{ type: {} }, null], subtasks: [{ fields: {} }], attachment: [{ filename: 'x' }] } }), { comments: [], links: [], subtasks: [], attachments: [] });
});

test('isTextLike: text/*, json, xml, yaml by type; octet-stream or no type by extension; images and archives never', () => {
  for (const [m, f] of [['text/plain', 'a'], ['text/csv', 'a.csv'], ['application/json', 'a'], ['application/xml', 'a'], ['application/x-yaml', 'a'], ['application/vnd.api+json', 'a'], ['application/octet-stream', 'x.log'], ['', 'README.md'], ['application/octet-stream', 'c.yaml']] as const) assert.equal(isTextLike(m, f), true, `${m} ${f}`);
  for (const [m, f] of [['image/png', 'a.png'], ['application/pdf', 'a.pdf'], ['application/zip', 'a.zip'], ['application/octet-stream', 'a.exe'], ['image/png', 'fake.txt']] as const) assert.equal(isTextLike(m, f), false, `${m} ${f}`);
});

test('attachmentSkip: binary first, then size', () => {
  assert.equal(attachmentSkip({ id: '1', filename: 'a.png', mimeType: 'image/png', size: 5 }, 100), 'skipped-binary');
  assert.equal(attachmentSkip({ id: '1', filename: 'a.txt', mimeType: 'text/plain', size: 101 }, 100), 'skipped-size');
  assert.equal(attachmentSkip({ id: '1', filename: 'a.txt', mimeType: 'text/plain', size: 100 }, 100), undefined);
});

test('attachmentText downloads a small text file from the configured host with the PAT, from the id and name, not from a URL Jira supplied', async () => {
  const { jira, t } = make(() => ({ status: 200, text: 'hello notes', headers: { 'content-type': 'text/plain' } }));
  const text = await jira.attachmentText({ id: '501', filename: 'my notes.txt', mimeType: 'text/plain', size: 11 });
  assert.equal(text, 'hello notes');
  assert.equal(t.sent[0]!.url, `${BASE}/secure/attachment/501/my%20notes.txt`);
  assert.equal(t.sent[0]!.headers!.authorization, 'Bearer pat-1');
  assert.equal(t.sent[0]!.method, 'GET');
});

test('attachmentText sends NOTHING for a binary, an oversized file or an odd id', async () => {
  const { jira, t } = make(() => ({ status: 200, text: 'x', headers: {} }));
  assert.equal(await jira.attachmentText({ id: '502', filename: 'a.png', mimeType: 'image/png', size: 5 }), undefined);
  assert.equal(await jira.attachmentText({ id: '503', filename: 'a.txt', mimeType: 'text/plain', size: 999_999 }), undefined);
  assert.equal(await jira.attachmentText({ id: '../x', filename: 'a.txt', mimeType: 'text/plain', size: 5 }), undefined);
  assert.equal(await jira.attachmentText({ id: '504', filename: 'a.txt', mimeType: 'text/plain', size: 50 }, 10), undefined, 'a caller cap below the size');
  assert.equal(t.sent.length, 0);
});

test('attachmentText cuts a body longer than the cap even when Jira under-reported the size', async () => {
  const { jira } = make(() => ({ status: 200, text: 'x'.repeat(500), headers: { 'content-type': 'text/plain' } }));
  assert.equal((await jira.attachmentText({ id: '505', filename: 'a.txt', mimeType: 'text/plain', size: 5 }, 100))!.length, 100);
});

test('attachmentText: a login page or a 403 is diagnosed like any other call, not returned as the file', async () => {
  const html = make(() => ({ status: 200, text: '<!DOCTYPE html><html>Sign in</html>', headers: { 'content-type': 'text/html' } }));
  await assert.rejects(html.jira.attachmentText({ id: '1', filename: 'a.txt', mimeType: 'text/plain', size: 5 }), JiraHtmlError);
  const f = make(() => json(403, { errorMessages: ['no'] }));
  await assert.rejects(f.jira.attachmentText({ id: '1', filename: 'a.txt', mimeType: 'text/plain', size: 5 }), JiraForbiddenError);
});

test('the research reads keep the retry rule: a 502 is retried (reads), and trouble is reported once per episode', async () => {
  const events: unknown[] = [];
  const episodes = new EpisodeReporter('jira', { report: (e) => void events.push(e) });
  const { jira, t } = make((_r, n) => (n === 1 ? { status: 502, text: 'bad gateway', headers: {} } : json(200, ISSUE)), episodes);
  const r = await jira.researchContext('ABC-1');
  assert.equal(r.subtasks.length, 1);
  assert.equal(t.sent.length, 2);
  const g = make(() => json(403, { errorMessages: ['no'] }), episodes);
  await assert.rejects(g.jira.researchContext('ABC-1'), JiraForbiddenError);
  await assert.rejects(g.jira.researchContext('ABC-1'), JiraForbiddenError);
  assert.equal(events.filter((e) => (e as { kind: string }).kind === 'jira_access').length, 1);
});

test('the reads never write: every request is a GET', async () => {
  const { jira, t } = make((req) => (req.url.includes('/secure/') ? { status: 200, text: 'x', headers: { 'content-type': 'text/plain' } } : json(200, ISSUE)));
  await jira.researchContext('ABC-1');
  await jira.attachmentText({ id: '501', filename: 'a.txt', mimeType: 'text/plain', size: 1 });
  assert.ok(t.sent.every((r) => r.method === 'GET' && r.body === undefined));
});

test('a bad ticket key is refused before anything is sent', async () => {
  const { jira, t } = make(() => json(200, ISSUE));
  await assert.rejects(jira.researchContext('nonsense'), /not a ticket key/);
  assert.equal(t.sent.length, 0);
});

// ---- FakeJira -------------------------------------------------------------------------------------------------------------

test('FakeJira.researchContext answers from its table, applies the comment cap, records the call, and 404s an unknown key', async () => {
  const fake = new FakeJira({
    issues: { 'ABC-1': restIssue('ABC-1') },
    research: { 'ABC-1': { comments: [1, 2, 3].map((i) => ({ id: String(i), author: 'A', created: '', body: `c${i}`, jobsWritten: false })), subtasks: [{ key: 'ABC-2', summary: 's', status: 'To Do' }] } },
  });
  const r = await fake.researchContext('ABC-1', { maxComments: 2 });
  assert.equal(r.comments.length, 2);
  assert.equal(r.links.length, 0);
  assert.equal(r.subtasks.length, 1);
  assert.equal(fake.of('researchContext').length, 1);
  await assert.rejects(fake.researchContext('ABC-9'), /404/);
});

test('FakeJira.attachmentText applies the same rule as the client and can be made to fail', async () => {
  const fake = new FakeJira({ attachmentTexts: { '1': 'body' } });
  assert.equal(await fake.attachmentText({ id: '1', filename: 'a.txt', mimeType: 'text/plain', size: 4 }), 'body');
  assert.equal(await fake.attachmentText({ id: '1', filename: 'a.png', mimeType: 'image/png', size: 4 }), undefined);
  assert.equal(await fake.attachmentText({ id: '1', filename: 'a.txt', mimeType: 'text/plain', size: 400_000 }), undefined);
  const bad = new FakeJira({ fail: { researchContext: new Error('boom') } });
  await assert.rejects(bad.researchContext('ABC-1'), /boom/);
});
