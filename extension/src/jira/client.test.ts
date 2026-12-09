// The Jira client: the reads (search, issue, transitions, myself, projects, fields, serverInfo), bearer and basic auth, paging, the
// long-JQL POST, and the diagnoses (a web page instead of JSON, a 200 that is not JSON, 401, 403, CAPTCHA, a wrong address).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CredentialChain, type TokenSource } from '../github/credentials.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from '../github/http.js';
import { RateLimitError } from '../inbox/feedTypes.js';
import { EpisodeReporter } from '../github/episodes.js';
import type { ResilienceEvent } from '../resilience/report.js';
import { JiraClient } from './client.js';
import { JiraApiError, JiraAuthError, JiraCaptchaError, JiraForbiddenError, JiraHtmlError, JiraNotConfigured, JiraNotJsonError } from './errors.js';

const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({ status, text: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
const html = (status: number): HttpResponse => ({ status, text: '<!DOCTYPE html><html><body>Sign in</body></html>', headers: { 'content-type': 'text/html' } });

class Fake implements HttpTransport {
  readonly sent: HttpRequest[] = [];
  constructor(private readonly handler: (req: HttpRequest, n: number) => HttpResponse) {}
  async send(req: HttpRequest): Promise<HttpResponse> {
    this.sent.push(req);
    return this.handler(req, this.sent.length);
  }
}

const BASE = 'https://jira.example.test/jira';
const source = (token: string | undefined): TokenSource => ({ name: 'env', get: async () => token });

function make(handler: (req: HttpRequest, n: number) => HttpResponse, opts: { token?: string | undefined; url?: string; user?: string } = {}) {
  const t = new Fake(handler);
  const credentials = new CredentialChain([source('token' in opts ? opts.token : 'pat-1')]);
  const jira = new JiraClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials, baseUrl: () => opts.url ?? BASE, ...(opts.user ? { user: () => opts.user } : {}) });
  return { jira, t, credentials };
}

const issueJson = (key: string, extra: Record<string, unknown> = {}) => ({ id: '1', key, self: `${BASE}/rest/api/2/issue/1`, fields: { summary: `Summary of ${key}`, status: { name: 'To Do' }, description: 'h2. Why\n* one\n* two', ...extra } });

// ---- address and auth -----------------------------------------------------------------------------------------------------

test('requests go to <base>/rest/api/2 with the context path kept, and carry the PAT as a Bearer token', async () => {
  const { jira, t } = make(() => json(200, { name: 'alice', displayName: 'Alice A' }));
  await jira.myself();
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/myself`);
  assert.equal(t.sent[0]!.headers!.authorization, 'Bearer pat-1');
  assert.equal(t.sent[0]!.method, 'GET');
});

test('a trailing slash on the address, or a pasted /rest/api path, does not double up', async () => {
  const a = make(() => json(200, { name: 'a', displayName: 'A' }), { url: `${BASE}/` });
  await a.jira.myself();
  assert.equal(a.t.sent[0]!.url, `${BASE}/rest/api/2/myself`);
  assert.equal(a.jira.baseUrl(), BASE);
  const b = make(() => json(200, { name: 'a', displayName: 'A' }), { url: `${BASE}/rest/api/2` });
  await b.jira.myself();
  assert.equal(b.t.sent[0]!.url, `${BASE}/rest/api/2/myself`);
});

test('basic auth when a user is configured (a Cloud-style API token, or a Server password)', async () => {
  const { jira, t } = make(() => json(200, { name: 'a', displayName: 'A' }), { user: 'alice' });
  await jira.myself();
  assert.equal(t.sent[0]!.headers!.authorization, `Basic ${Buffer.from('alice:pat-1').toString('base64')}`);
});

test('no address and no token are two different, plain errors, and nothing is sent', async () => {
  const noUrl = make(() => json(200, {}), { url: '' });
  await assert.rejects(noUrl.jira.myself(), (e: Error) => e instanceof JiraNotConfigured && /no address/.test(e.message));
  assert.equal(noUrl.t.sent.length, 0);
  const noToken = make(() => json(200, {}), { token: undefined });
  await assert.rejects(noToken.jira.myself(), (e: Error) => e instanceof JiraNotConfigured && /no personal access token/.test(e.message));
  assert.equal(noToken.t.sent.length, 0);
});

test('an address that is not http(s) is refused before anything is sent', async () => {
  const { jira, t } = make(() => json(200, {}), { url: 'jira.example.test' });
  await assert.rejects(jira.myself(), /https?:\/\//);
  assert.equal(t.sent.length, 0);
});

// ---- the diagnoses --------------------------------------------------------------------------------------------------------

test('HTML where JSON was expected is diagnosed (a proxy, a login page, or a wrong context path), whatever the status', async () => {
  for (const status of [200, 404, 302, 401]) {
    const { jira } = make(() => html(status));
    await assert.rejects(jira.myself(), (e: Error) => e instanceof JiraHtmlError && /web page instead of JSON/.test(e.message) && /context path/.test(e.message) && !/pat-1/.test(e.message), `status ${status}`);
  }
});

test('a 200 whose body is text, not JSON (the field case) is its own error, with the start of the text', async () => {
  const { jira } = make(() => ({ status: 200, text: 'Search is temporarily unavailable', headers: { 'content-type': 'application/json' } }));
  await assert.rejects(jira.search({ jql: 'project = ABC' }), (e: Error) => e instanceof JiraNotJsonError && /Search is temporarily unavailable/.test(e.message));
});

test('401: the credential is asked for again once, then the error says what to do and never shows the token', async () => {
  let asked = 0;
  const credentials = new CredentialChain([{ name: 'env', get: async () => (asked++, `pat-${asked}`) }]);
  const t = new Fake(() => json(401, { errorMessages: ['nope'] }));
  const jira = new JiraClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials, baseUrl: () => BASE });
  await assert.rejects(jira.myself(), (e: Error) => e instanceof JiraAuthError && /expired, been revoked|turned off/.test(e.message) && !/pat-/.test(e.message));
  assert.equal(t.sent.length, 2, 'one retry with a re-read credential');
  assert.equal(t.sent[1]!.headers!.authorization, 'Bearer pat-2');
});

test('401 with a CAPTCHA header names the CAPTCHA', async () => {
  const { jira } = make(() => json(401, {}, { 'x-authentication-denied-reason': 'CAPTCHA_CHALLENGE; login-url=https://jira.example.test/login.jsp' }));
  await assert.rejects(jira.myself(), (e: Error) => e instanceof JiraCaptchaError);
});

test('403 is a permission refusal, not a rate limit; 429 is a RateLimitError with its wait', async () => {
  const f = make(() => json(403, { errorMessages: ['You do not have the permission to see the specified issue.'] }));
  await assert.rejects(f.jira.issue('ABC-1'), (e: Error) => e instanceof JiraForbiddenError && /permission/.test(e.message));
  const r = make(() => json(429, {}, { 'retry-after': '120' }));
  await assert.rejects(r.jira.issue('ABC-1'), (e: Error) => e instanceof RateLimitError);
});

test('a 404 with Jira\'s JSON says what Jira said', async () => {
  const { jira } = make(() => json(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} }));
  await assert.rejects(jira.issue('ABC-9'), (e: Error) => e instanceof JiraApiError && e.status === 404 && /does not exist/.test(e.message));
});

// ---- reads ----------------------------------------------------------------------------------------------------------------

test('serverInfo, myself, projects and fields map to plain data', async () => {
  const { jira } = make((req) => {
    if (req.url.endsWith('/serverInfo')) return json(200, { version: '9.12.1', deploymentType: 'Server', baseUrl: BASE });
    if (req.url.endsWith('/myself')) return json(200, { name: 'alice', displayName: 'Alice A', emailAddress: 'a@example.test', key: 'JIRAUSER1' });
    if (req.url.endsWith('/project')) return json(200, [{ key: 'ABC', name: 'Alpha', id: '10' }, { key: 'OPS', name: 'Ops' }]);
    if (req.url.endsWith('/field')) return json(200, [{ id: 'summary', name: 'Summary', custom: false, schema: { type: 'string' } }, { id: 'customfield_10201', name: 'Acceptance Criteria', custom: true, schema: { type: 'string', custom: 'x' } }]);
    return json(404, {});
  });
  assert.deepEqual(await jira.serverInfo(), { version: '9.12.1', deploymentType: 'Server', baseUrl: BASE });
  assert.deepEqual(await jira.myself(), { name: 'alice', displayName: 'Alice A', email: 'a@example.test', key: 'JIRAUSER1' });
  assert.deepEqual(await jira.projects(), [{ key: 'ABC', name: 'Alpha' }, { key: 'OPS', name: 'Ops' }]);
  const fields = await jira.fields();
  assert.deepEqual(fields[1], { id: 'customfield_10201', name: 'Acceptance Criteria', custom: true, type: 'string', plugin: 'x' });
});

test('fields() is read once and remembered until reset()', async () => {
  const { jira, t } = make(() => json(200, [{ id: 'summary', name: 'Summary', custom: false }]));
  await jira.fields();
  await jira.fields();
  assert.equal(t.sent.length, 1);
  jira.reset();
  await jira.fields();
  assert.equal(t.sent.length, 2);
});

test('issue(): fields are asked as one comma list, the answer is the nested shape plus a browse URL, and the description is Markdown', async () => {
  const { jira, t } = make(() => json(200, issueJson('ABC-1')));
  const issue = await jira.issue('ABC-1', ['summary', 'description', 'status']);
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/issue/ABC-1?fields=summary%2Cdescription%2Cstatus`);
  assert.equal(issue.key, 'ABC-1');
  assert.equal(issue.url, `${BASE}/browse/ABC-1`);
  assert.equal((issue.fields as Record<string, unknown>).description, '## Why\n- one\n- two\n');
  assert.equal(((issue.fields as Record<string, unknown>).status as Record<string, unknown>).name, 'To Do');
});

test('issue(): a key that is not a key is refused before anything is sent', async () => {
  const { jira, t } = make(() => json(200, {}));
  await assert.rejects(jira.issue('../../admin'), /not a ticket key/);
  assert.equal(t.sent.length, 0);
});

test('search(): GET with jql, startAt, maxResults and fields; the page is mapped', async () => {
  const { jira, t } = make(() => json(200, { startAt: 0, maxResults: 50, total: 2, issues: [issueJson('ABC-1'), issueJson('ABC-2')] }));
  const page = await jira.search({ jql: 'project = ABC AND sprint in openSprints()', fields: ['summary', 'status'], maxResults: 50 });
  const url = new URL(t.sent[0]!.url);
  assert.equal(url.pathname, '/jira/rest/api/2/search');
  assert.equal(url.searchParams.get('jql'), 'project = ABC AND sprint in openSprints()');
  assert.equal(url.searchParams.get('fields'), 'summary,status');
  assert.equal(url.searchParams.get('maxResults'), '50');
  assert.equal(url.searchParams.get('startAt'), '0');
  assert.equal(page.total, 2);
  assert.deepEqual(page.issues.map((i) => i.key), ['ABC-1', 'ABC-2']);
  assert.equal(page.issues[0]!.url, `${BASE}/browse/ABC-1`);
});

test('search(): a very long JQL goes by POST with the same fields in the body', async () => {
  const { jira, t } = make(() => json(200, { startAt: 0, maxResults: 50, total: 0, issues: [] }));
  const jql = `key in (${Array.from({ length: 600 }, (_, i) => `ABC-${i + 1}`).join(',')})`;
  await jira.search({ jql, fields: ['summary'] });
  assert.equal(t.sent[0]!.method, 'POST');
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/search`);
  const body = JSON.parse(t.sent[0]!.body!) as Record<string, unknown>;
  assert.equal(body.jql, jql);
  assert.deepEqual(body.fields, ['summary']);
});

test('searchAll(): pages until the total, and stops at maxTotal', async () => {
  const all = Array.from({ length: 230 }, (_, i) => issueJson(`ABC-${i + 1}`));
  const answer = (req: HttpRequest): HttpResponse => {
    const u = new URL(req.url);
    const start = Number(u.searchParams.get('startAt'));
    const max = Number(u.searchParams.get('maxResults'));
    return json(200, { startAt: start, maxResults: max, total: all.length, issues: all.slice(start, start + max) });
  };
  const a = make(answer);
  assert.equal((await a.jira.searchAll({ jql: 'project = ABC' }, 1000)).length, 230);
  assert.equal(a.t.sent.length, 3, '100 + 100 + 30');
  const b = make(answer);
  assert.equal((await b.jira.searchAll({ jql: 'project = ABC' }, 120)).length, 120);
});

test('searchAll(): an empty page ends the loop even when total is wrong', async () => {
  const { jira, t } = make(() => json(200, { startAt: 0, maxResults: 100, total: 999, issues: [] }));
  assert.deepEqual(await jira.searchAll({ jql: 'project = ABC' }, 1000), []);
  assert.equal(t.sent.length, 1);
});

test('transitions(): id, name and the status each leads to', async () => {
  const { jira, t } = make(() => json(200, { transitions: [{ id: '21', name: 'In Progress', to: { name: 'In Progress' } }, { id: '31', name: 'Done', to: { name: 'Done' } }] }));
  assert.deepEqual(await jira.transitions('ABC-1'), [{ id: '21', name: 'In Progress', to: 'In Progress' }, { id: '31', name: 'Done', to: 'Done' }]);
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/issue/ABC-1/transitions`);
});

test('a read is retried on a 502, a write is not (checked for the writes in the write tests)', async () => {
  const { jira, t } = make((_req, n) => (n === 1 ? json(502, {}) : json(200, { name: 'a', displayName: 'A' })));
  assert.equal((await jira.myself()).name, 'a');
  assert.equal(t.sent.length, 2);
});

test('reset() makes the next call read the credential again (a new token stored)', async () => {
  let token = 'old';
  const credentials = new CredentialChain([{ name: 'env', get: async () => token }]);
  const t = new Fake(() => json(200, { name: 'a', displayName: 'A' }));
  const jira = new JiraClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials, baseUrl: () => BASE });
  await jira.myself();
  token = 'new';
  await jira.myself();
  assert.equal(t.sent[1]!.headers!.authorization, 'Bearer old', 'remembered');
  jira.reset();
  await jira.myself();
  assert.equal(t.sent[2]!.headers!.authorization, 'Bearer new');
});

test('the address is read at each call, so a changed setting is used by the next one', async () => {
  let url = BASE;
  const t = new Fake(() => json(200, { name: 'a', displayName: 'A' }));
  const jira = new JiraClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials: new CredentialChain([source('p')]), baseUrl: () => url });
  await jira.myself();
  url = 'https://other.example.test';
  await jira.myself();
  assert.equal(t.sent[1]!.url, 'https://other.example.test/rest/api/2/myself');
});

// ---- the maintainers reports: ONE per episode of trouble, closed by a clean answer, with no token and no host in it (T4) --------------------

function reported(handler: (req: HttpRequest, n: number) => HttpResponse, sources: TokenSource[] = [source('pat-SECRET-1')]) {
  const events: ResilienceEvent[] = [];
  const t = new Fake(handler);
  const jira = new JiraClient({
    http: new HttpClient({ transport: t, sleep: async () => undefined }),
    credentials: new CredentialChain(sources),
    baseUrl: () => BASE,
    episodes: new EpisodeReporter('jira', { report: (e) => void events.push(e) }),
  });
  return { jira, t, events };
}
const attempt = async (p: Promise<unknown>): Promise<void> => void (await p.catch(() => undefined));
const NO_LEAK = /SECRET|example\.test|Bearer|Basic|https?:/i;

test('report: no credential files ONE jira_access report (stage no-credential), however many calls', async () => {
  const { jira, events } = reported(() => json(200, {}), [source(undefined)]);
  for (let i = 0; i < 4; i++) await attempt(jira.myself());
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'jira_access', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'no-credential' });
});

test('report: a refused 401 files ONE jira_access gave-up naming the source only', async () => {
  const { jira, events } = reported(() => json(401, {}));
  await attempt(jira.myself());
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'jira_access', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'refused', sample: 'HTTP 401', subject: 'env' });
});

test('report: a 401 that a re-read credential fixes files ONE jira_access recovered via next-source', async () => {
  const tokens = ['pat-SECRET-1', 'pat-SECRET-2'];
  let i = 0;
  const changing: TokenSource = { name: 'env', get: async () => tokens[Math.min(i++, 1)] };
  const { jira, events } = reported((req) => (req.headers?.authorization === 'Bearer pat-SECRET-2' ? json(200, { name: 'alice', displayName: 'Alice A' }) : json(401, {})), [changing]);
  assert.equal((await jira.myself()).name, 'alice');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'jira_access', outcome: 'recovered', attempts: 2, via: 'next-source', stage: 'refused', sample: 'HTTP 401', subject: 'env' });
});

test('report: a CAPTCHA 401 files ONE jira_access gave-up (stage captcha)', async () => {
  const { jira, events } = reported(() => json(401, {}, { 'x-authentication-denied-reason': 'CAPTCHA_CHALLENGE; login-url=https://jira.example.test/login.jsp' }));
  await attempt(jira.myself());
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'jira_access', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'captcha', sample: 'HTTP 401', subject: 'env' });
});

test('report: a permission 403 files ONE jira_access gave-up (stage permission)', async () => {
  const { jira, events } = reported(() => json(403, { errorMessages: ['You do not have the permission.'] }));
  await attempt(jira.issue('ABC-1'));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'jira_access', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'permission', sample: 'HTTP 403' });
});

test('report: a web page where JSON was expected files ONE jira_html report', async () => {
  const { jira, events } = reported(() => html(200));
  await attempt(jira.myself());
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'jira_html', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'proxy-or-login', sample: 'HTTP 200' });
});

test('report: a 200 that is text, not JSON, files ONE jira_html report (stage not-json)', async () => {
  const { jira, events } = reported(() => ({ status: 200, text: 'Search is temporarily unavailable', headers: { 'content-type': 'application/json' } }));
  await attempt(jira.search({ jql: 'project = ABC' }));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'jira_html', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'not-json', sample: 'HTTP 200' });
});

test('report: ten failing calls file one report; a clean 200 ends the episode, so the next failure files a second', async () => {
  let failing = true;
  const { jira, events } = reported(() => (failing ? html(200) : json(200, { name: 'alice', displayName: 'Alice A' })));
  for (let i = 0; i < 10; i++) await attempt(jira.myself());
  assert.equal(events.length, 1);
  failing = false;
  await jira.myself();
  assert.equal(events.length, 1, 'a clean answer files nothing');
  failing = true;
  await attempt(jira.myself());
  assert.equal(events.length, 2);
});

test('report: no token and no host in any field of any event', async () => {
  const all: ResilienceEvent[] = [];
  for (const run of [
    reported(() => json(200, {}), [source(undefined)]),
    reported(() => json(401, { errorMessages: ['pat-SECRET-1 on jira.example.test'] })),
    reported(() => json(401, {}, { 'x-authentication-denied-reason': 'CAPTCHA_CHALLENGE; login-url=https://jira.example.test/login.jsp' })),
    reported(() => json(403, { errorMessages: ['pat-SECRET-1 jira.example.test'] })),
    reported(() => ({ status: 200, text: '<html>jira.example.test pat-SECRET-1</html>', headers: { 'content-type': 'text/html' } })),
    reported(() => ({ status: 200, text: 'pat-SECRET-1 jira.example.test', headers: { 'content-type': 'application/json' } })),
  ]) {
    await attempt(run.jira.myself());
    all.push(...run.events);
  }
  assert.ok(all.length >= 6);
  assert.doesNotMatch(JSON.stringify(all), NO_LEAK);
});

// ---- M6: the priority scheme, in Jira's own order

test('M6 priorities(): GET /priority, kept in Jira\'s order (highest first), read once and remembered until reset()', async () => {
  const { jira, t } = make(() => json(200, [{ id: '1', name: 'Blocker' }, { id: '2', name: 'Normal' }, { id: '3', name: 'Minor' }, { name: '' }]));
  assert.deepEqual(await jira.priorities(), [{ id: '1', name: 'Blocker' }, { id: '2', name: 'Normal' }, { id: '3', name: 'Minor' }]);
  await jira.priorities();
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/priority`);
  jira.reset();
  await jira.priorities();
  assert.equal(t.sent.length, 2);
});

test('statuses(): GET /status with each status\'s category, read once and remembered until reset()', async () => {
  const { jira, t } = make(() => json(200, [{ id: '1', name: 'Open', statusCategory: { key: 'new' } }, { id: '3', name: 'In Progress', statusCategory: { key: 'indeterminate' } }, { id: 'x', name: 'bad' }]));
  assert.deepEqual(await jira.statuses(), [{ id: '1', name: 'Open', category: 'new' }, { id: '3', name: 'In Progress', category: 'indeterminate' }]);
  await jira.statuses();
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/status`);
  jira.reset();
  await jira.statuses();
  assert.equal(t.sent.length, 2);
});

// FX7: an HTTP 999 (a proxy / gateway / bot-filter block) is a network block, not a Jira fault: one jira_html report, not retried, proxy advice.
test('report: HTTP 999 files ONE jira_html report and is not retried as a server error', async () => {
  let calls = 0;
  const { jira, events } = reported(() => (calls++, { status: 999, text: 'Request denied', headers: { 'content-type': 'text/plain' } }));
  const err = await jira.myself().then(() => undefined, (e: unknown) => e as Error);
  assert.equal(calls, 1);
  assert.match(err?.message ?? '', /proxy/i);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'jira_html', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'proxy-or-login', sample: 'HTTP 999' });
});

test('The board\'s active sprints (agile API) and a move into one (a write, never retried), keys checked', async () => {
  const { jira, t } = make((req) => (req.method === 'GET' ? json(200, { values: [{ id: 41, name: 'Sprint 41', state: 'active' }, { id: 'x' }] }) : { status: 204, text: '', headers: {} }));
  assert.deepEqual(await jira.activeSprints(154), [{ id: 41, name: 'Sprint 41' }]);
  assert.equal(t.sent[0]!.url, `${BASE}/rest/agile/1.0/board/154/sprint?state=active&maxResults=50`);
  await jira.moveToSprint(41, ['ABC-7'], { runId: 'adhoc-start-1' });
  assert.equal(t.sent[1]!.method, 'POST');
  assert.equal(t.sent[1]!.url, `${BASE}/rest/agile/1.0/sprint/41/issue`);
  assert.deepEqual(JSON.parse(t.sent[1]!.body as string), { issues: ['ABC-7'] });
  await assert.rejects(jira.moveToSprint(41, ['not a key'], { runId: 'adhoc-start-1' }));
  await assert.rejects(jira.moveToSprint(0, ['ABC-7'], { runId: 'adhoc-start-1' }));
});

test('Revert & Let Go reads the ticket\'s history (expand=changelog) and takes it back to the backlog (agile API, a write), keys checked', async () => {
  const { jira, t } = make((req) => (req.method === 'GET' ? json(200, { key: 'ABC-7', changelog: { histories: [] } }) : { status: 204, text: '', headers: {} }));
  assert.deepEqual(await jira.history('ABC-7'), { key: 'ABC-7', changelog: { histories: [] } });
  assert.equal(t.sent[0]!.url, `${BASE}/rest/api/2/issue/ABC-7?fields=status,assignee&expand=changelog`);
  await jira.moveToBacklog(['ABC-7'], { runId: 'letgo-1' });
  assert.equal(t.sent[1]!.method, 'POST');
  assert.equal(t.sent[1]!.url, `${BASE}/rest/agile/1.0/backlog/issue`);
  assert.deepEqual(JSON.parse(t.sent[1]!.body as string), { issues: ['ABC-7'] });
  await assert.rejects(jira.moveToBacklog(['not a key'], { runId: 'letgo-1' }));
  await assert.rejects(jira.history('not a key'));
});
