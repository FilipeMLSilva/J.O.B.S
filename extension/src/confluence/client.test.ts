// The Confluence client over a fake transport: addresses (Data Center vs Cloud), auth, reads, paging, writes (read-only default, marker,
// version increment, conflict, no retry), error mapping into the Jira wrapper's classes, HTTPS-only, and "no delete".

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CredentialChain } from '../github/credentials.js';
import { HttpClient, HttpNetworkError, type HttpRequest, type HttpResponse, type HttpTransport } from '../github/http.js';
import { JiraApiError, JiraAuthError, JiraForbiddenError, JiraHtmlError, JiraNotConfigured, JiraNotJsonError } from '../jira/errors.js';
import { buildCql, ConfluenceClient, normalizeConfluenceUrl, parsePageRef } from './client.js';
import {
  ConfluenceAuthError, ConfluenceForbiddenError, ConfluenceHtmlError, ConfluenceInsecureUrlError, ConfluenceNotConfigured, ConfluenceNotFoundError, ConfluenceNotJsonError, ConfluenceRedirectError, ConfluenceValidationError, ConfluenceWriteRefused,
  confluenceErrorCode,
} from './errors.js';
import { confluenceSecretSource } from './credentials.js';
import { wrongAddress } from './wizardStep.js';

const json = (status: number, body: unknown): HttpResponse => ({ status, text: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const html = (status: number): HttpResponse => ({ status, text: '<!DOCTYPE html><html><body>Sign in</body></html>', headers: { 'content-type': 'text/html' } });
const DC = 'https://confluence.example.test/confluence';
const W = { runId: 'run-1' };

class Fake implements HttpTransport {
  readonly sent: HttpRequest[] = [];
  constructor(private readonly handler: (req: HttpRequest, n: number) => HttpResponse) {}
  async send(req: HttpRequest): Promise<HttpResponse> {
    this.sent.push(req);
    return this.handler(req, this.sent.length);
  }
}
function make(handler: (req: HttpRequest, n: number) => HttpResponse, opts: { url?: string; email?: string; token?: string | undefined; allowWrite?: boolean } = {}) {
  const t = new Fake(handler);
  const credentials = new CredentialChain([{ name: 'env', get: async () => ('token' in opts ? opts.token : 'pat-1') }]);
  const c = new ConfluenceClient({
    http: new HttpClient({ transport: t, sleep: async () => undefined }),
    credentials,
    baseUrl: () => ('url' in opts ? opts.url : DC),
    ...(opts.email ? { email: () => opts.email } : {}),
    allowWrite: () => opts.allowWrite === true,
  });
  return { c, t };
}
const page = (id: string, extra: Record<string, unknown> = {}) => ({ id, type: 'page', title: `Page ${id}`, space: { key: 'ABC' }, version: { number: 3, by: { displayName: 'Ann' }, when: '2026-10-01T10:00:00.000Z' }, body: { storage: { value: '<h2>Why</h2><p>Because.</p>' } }, _links: { webui: `/display/ABC/Page+${id}` }, ...extra });
const body = (r: HttpRequest): Record<string, any> => JSON.parse(r.body!) as Record<string, any>;

// ---- address, auth ------------------------------------------------------------------------------------------------------

test('Data Center: <base>/rest/api with the context path kept, Bearer PAT, XSRF opt-out header', async () => {
  const { c, t } = make(() => json(200, { username: 'ann', displayName: 'Ann A', userKey: 'k1' }));
  assert.deepEqual(await c.currentUser(), { name: 'ann', displayName: 'Ann A', key: 'k1' });
  assert.equal(t.sent[0]!.url, `${DC}/rest/api/user/current`);
  assert.equal(t.sent[0]!.headers!.authorization, 'Bearer pat-1');
  assert.equal(t.sent[0]!.headers!['x-atlassian-token'], 'no-check');
  assert.equal(c.flavor(), 'datacenter');
});

test('Cloud: *.atlassian.net goes to /wiki/rest/api with Basic email:token; a pasted /wiki path does not double up', async () => {
  const { c, t } = make(() => json(200, { accountId: 'acc1', displayName: 'Ann', email: 'ann@example.test' }), { url: 'https://acme.atlassian.net/wiki/', email: 'ann@example.test', token: 'tok' });
  assert.equal((await c.currentUser()).name, 'acc1');
  assert.equal(t.sent[0]!.url, 'https://acme.atlassian.net/wiki/rest/api/user/current');
  assert.equal(t.sent[0]!.headers!.authorization, `Basic ${Buffer.from('ann@example.test:tok').toString('base64')}`);
  assert.equal(c.flavor(), 'cloud');
});

test('normalizeConfluenceUrl', () => {
  assert.equal(normalizeConfluenceUrl(`${DC}/`), DC);
  assert.equal(normalizeConfluenceUrl(`${DC}/rest/api/content`), DC);
  assert.equal(normalizeConfluenceUrl('https://a.atlassian.net/wiki'), 'https://a.atlassian.net');
  assert.equal(normalizeConfluenceUrl(undefined), '');
});

test('HTTPS only: plain http to a real host is refused before any request; localhost is allowed', async () => {
  const bad = make(() => json(200, {}), { url: 'http://confluence.example.test' });
  await assert.rejects(() => bad.c.ping(), ConfluenceInsecureUrlError);
  assert.equal(bad.t.sent.length, 0);
  const ok = make(() => json(200, { results: [] }), { url: 'http://127.0.0.1:8123' });
  await ok.c.ping();
  assert.equal(ok.t.sent.length, 1);
});

test('no address, no token', async () => {
  await assert.rejects(() => make(() => json(200, {}), { url: '' }).c.ping(), (e) => e instanceof ConfluenceNotConfigured && e instanceof JiraNotConfigured && /address/.test((e as Error).message));
  await assert.rejects(() => make(() => json(200, {}), { token: undefined }).c.ping(), (e) => e instanceof ConfluenceNotConfigured && /token/.test((e as Error).message));
});

// ---- error mapping ------------------------------------------------------------------------------------------------------

test('errors map into the Jira classes, each with its confluence-cli code', async () => {
  const cases: [HttpResponse, new (...a: any[]) => Error, new (...a: any[]) => Error, string][] = [
    [json(401, {}), ConfluenceAuthError, JiraAuthError, 'AUTH_FAILED'],
    [json(403, { message: 'no view permission' }), ConfluenceForbiddenError, JiraForbiddenError, 'AUTH_FAILED'],
    [json(404, { message: 'No content found' }), ConfluenceNotFoundError, JiraApiError, 'NOT_FOUND'],
    [json(400, { message: 'bad cql' }), ConfluenceValidationError, JiraApiError, 'VALIDATION'],
    [json(500, { message: 'boom' }), JiraApiError, JiraApiError, 'API_ERROR'],
    [html(200), ConfluenceHtmlError, JiraHtmlError, 'API_ERROR'],
    [{ status: 200, text: 'plain words', headers: { 'content-type': 'application/json' } }, ConfluenceNotJsonError, JiraNotJsonError, 'API_ERROR'],
  ];
  for (const [res, mine, jira, code] of cases) {
    const { c } = make(() => res);
    await assert.rejects(
      () => c.ping(),
      (e) => {
        assert.ok(e instanceof mine, `${res.status} -> ${mine.name}, got ${(e as Error).name}`);
        assert.ok(e instanceof jira, `${(e as Error).name} is a ${jira.name}`);
        assert.equal(confluenceErrorCode(e), code);
        return true;
      },
    );
  }
});

test('a dropped connection is NETWORK; the error never carries the token', async () => {
  const t: HttpTransport = { send: async () => { throw new HttpNetworkError('connection refused', 'ECONNREFUSED', false); } };
  const c = new ConfluenceClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials: new CredentialChain([{ name: 'env', get: async () => 'secret-pat' }]), baseUrl: () => DC });
  await assert.rejects(() => c.ping(), (e) => confluenceErrorCode(e) === 'NETWORK' && !/secret-pat/.test((e as Error).message));
  const { c: c2 } = make(() => json(401, {}), { token: 'secret-pat' });
  await assert.rejects(() => c2.ping(), (e) => !/secret-pat/.test((e as Error).message));
});

test('the error body text is shown: Confluence message and nested translation', async () => {
  const { c } = make(() => json(400, { message: 'Could not parse cql', data: { errors: [{ message: { translation: 'Field foo unknown' } }] } }));
  await assert.rejects(() => c.search({ query: 'foo = 1' }), /Could not parse cql; Field foo unknown/);
});

// ---- reads --------------------------------------------------------------------------------------------------------------

test('parsePageRef: id, viewpage, spaces/pages, display', () => {
  assert.deepEqual(parsePageRef('12345'), { id: '12345' });
  assert.deepEqual(parsePageRef('https://c.example.test/confluence/pages/viewpage.action?pageId=777'), { id: '777' });
  assert.deepEqual(parsePageRef('https://x.atlassian.net/wiki/spaces/ABC/pages/555/Some+Title'), { id: '555' });
  assert.deepEqual(parsePageRef('https://c.example.test/confluence/display/ABC/My+Page'), { space: 'ABC', title: 'My Page' });
  assert.throws(() => parsePageRef('nonsense'), ConfluenceValidationError);
});

test('buildCql: words become a text query, CQL is kept, a space narrows both', () => {
  assert.equal(buildCql('release plan'), 'type = page AND text ~ "release plan"');
  assert.equal(buildCql('title ~ "x" order by lastmodified desc', 'ABC'), '(title ~ "x") AND space = "ABC" order by lastmodified desc');
  assert.equal(buildCql('he said "hi"', 'ABC'), '(type = page AND text ~ "he said hi") AND space = "ABC"');
  assert.throws(() => buildCql('x', 'A" OR 1=1'), ConfluenceValidationError);
});

test('view: markdown by default, storage and text on request; the url, version and ancestors come back', async () => {
  const { c, t } = make(() => json(200, page('42', { ancestors: [{ id: '1', title: 'Root' }] })));
  const md = await c.view('42');
  assert.equal(t.sent[0]!.url, `${DC}/rest/api/content/42?expand=body.storage,version,space,ancestors`);
  assert.equal(md.body, '## Why\n\nBecause.\n');
  assert.deepEqual({ id: md.id, title: md.title, version: md.version, spaceKey: md.spaceKey, url: md.url, author: md.author }, { id: '42', title: 'Page 42', version: 3, spaceKey: 'ABC', url: `${DC}/display/ABC/Page+42`, author: 'Ann' });
  assert.deepEqual(md.ancestors, [{ id: '1', title: 'Root' }]);
  assert.equal((await c.view('42', 'storage')).body, '<h2>Why</h2><p>Because.</p>');
  assert.equal((await c.view('42', 'text')).body, 'Why\n\nBecause.\n');
});

test('view by display address looks the title up first', async () => {
  const { c, t } = make((r) => (r.url.includes('/content?spaceKey=') ? json(200, { results: [{ id: '88' }] }) : json(200, page('88'))));
  await c.view(`${DC}/display/ABC/Page+88`);
  assert.match(t.sent[0]!.url, /content\?spaceKey=ABC&title=Page%2088&limit=1/);
  assert.match(t.sent[1]!.url, /content\/88\?expand/);
});

test('search pages by start/limit until the limit and sends the CQL encoded', async () => {
  const { c, t } = make((r) => {
    const start = Number(new URL(r.url).searchParams.get('start'));
    return json(200, { results: Array.from({ length: 100 }, (_v, i) => page(String(start + i + 1))), _links: { next: '/x' } });
  });
  const hits = await c.search({ query: 'plan', space: 'ABC', limit: 150 });
  assert.equal(hits.length, 150);
  assert.equal(t.sent.length, 2);
  assert.equal(new URL(t.sent[0]!.url).searchParams.get('cql'), '(type = page AND text ~ "plan") AND space = "ABC"');
  assert.equal(new URL(t.sent[1]!.url).searchParams.get('limit'), '50');
});

test('children: depth walks down, parentId and depth are set', async () => {
  const { c } = make((r) => {
    const m = /content\/(\d+)\/child\/page/.exec(r.url)!;
    return json(200, { results: m[1] === '1' ? [page('2'), page('3')] : m[1] === '2' ? [page('4')] : [] });
  });
  assert.deepEqual((await c.children('1', 1)).map((p) => p.id), ['2', '3']);
  const deep = await c.children('1', 2);
  assert.deepEqual(deep.map((p) => [p.id, p.parentId, p.depth]), [['2', '1', 1], ['4', '2', 2], ['3', '1', 1]]);
});

test('comments (Markdown, marker detected) and attachments (listed with an absolute download address, never downloaded)', async () => {
  const { c, t } = make((r) =>
    r.url.includes('/child/comment')
      ? json(200, { results: [{ id: 'c1', version: { by: { displayName: 'Bob' }, when: '2026-10-02T00:00:00Z' }, body: { storage: { value: '<p>Hi</p><hr/><p><em>Written by J.O.B.S — run r1</em></p>' } } }] })
      : json(200, { results: [{ id: 'att1', title: 'spec.pdf', extensions: { mediaType: 'application/pdf', fileSize: 2048 }, _links: { download: '/download/attachments/42/spec.pdf' } }] }),
  );
  const cm = await c.comments('42');
  assert.equal(cm[0]!.author, 'Bob');
  assert.equal(cm[0]!.jobsWritten, true);
  assert.match(cm[0]!.body, /^Hi/);
  const at = await c.attachments('42');
  assert.deepEqual(at, [{ id: 'att1', title: 'spec.pdf', mediaType: 'application/pdf', size: 2048, downloadUrl: `${DC}/download/attachments/42/spec.pdf` }]);
  assert.ok(t.sent.every((r) => !r.url.includes('/download/')), 'nothing downloaded');
});

// ---- writes -------------------------------------------------------------------------------------------------------------

test('read-only by default: every write is refused and NOTHING is sent', async () => {
  const { c, t } = make(() => json(200, page('1')));
  await assert.rejects(() => c.create({ title: 'T', spaceKey: 'ABC', markdown: 'x' }, W), ConfluenceWriteRefused);
  await assert.rejects(() => c.update('1', { markdown: 'x' }, W), ConfluenceWriteRefused);
  await assert.rejects(() => c.comment('1', 'x', W), ConfluenceWriteRefused);
  assert.equal(t.sent.length, 0);
  assert.equal(confluenceErrorCode(new ConfluenceWriteRefused()), 'VALIDATION');
});

test('create: POST /content with storage body, ancestors, the HTML marker once, and no retries', async () => {
  const { c, t } = make(() => json(200, page('900', { title: 'New' })), { allowWrite: true });
  const made = await c.create({ title: ' New ', spaceKey: 'ABC', markdown: '# Hi\n\nBody', parentId: '5' }, W);
  assert.equal(made.id, '900');
  const r = t.sent[0]!;
  assert.equal(r.method, 'POST');
  assert.equal(r.url, `${DC}/rest/api/content`);
  const b = body(r);
  assert.deepEqual({ type: b.type, title: b.title, space: b.space, ancestors: b.ancestors }, { type: 'page', title: 'New', space: { key: 'ABC' }, ancestors: [{ id: '5' }] });
  assert.equal(b.body.storage.representation, 'storage');
  assert.match(b.body.storage.value, /^<h1>Hi<\/h1><p>Body<\/p><hr\/><p><em>Written by J\.O\.B\.S — run run-1<\/em><\/p>$/);
});

test('a marker already at the end of the Markdown (a page read and written back) is replaced, not doubled', async () => {
  const { c, t } = make(() => json(200, page('900')), { allowWrite: true });
  await c.create({ title: 'T', spaceKey: 'ABC', markdown: 'Body\n\n---\n_Written by J.O.B.S — run old-1_\n' }, W);
  const v = body(t.sent[0]!).body.storage.value as string;
  assert.equal(v.match(/Written by J\.O\.B\.S/g)!.length, 1);
  assert.match(v, /run run-1/);
});

test('update: reads the version, PUTs version+1 with the marker', async () => {
  const { c, t } = make((r) => (r.method === 'GET' ? json(200, page('42')) : json(200, page('42', { version: { number: 4 } }))), { allowWrite: true });
  const done = await c.update('42', { markdown: 'New body' }, W);
  assert.equal(done.version, 4);
  const put = t.sent[1]!;
  assert.equal(put.method, 'PUT');
  assert.equal(put.url, `${DC}/rest/api/content/42`);
  const b = body(put);
  assert.equal(b.version.number, 4);
  assert.equal(b.title, 'Page 42');
  assert.match(b.body.storage.value, /Written by J\.O\.B\.S — run run-1/);
});

test('update conflicts are VALIDATION: a stale expected version sends nothing; a server 409 says what to do', async () => {
  const a = make(() => json(200, page('42')), { allowWrite: true });
  await assert.rejects(() => a.c.update('42', { markdown: 'x', expectedVersion: 2 }, W), (e) => e instanceof ConfluenceValidationError && /version 3, not 2/.test((e as Error).message) && /view it again/.test((e as Error).message));
  assert.equal(a.t.sent.length, 1, 'only the read');
  const b = make((r) => (r.method === 'GET' ? json(200, page('42')) : json(409, { message: 'Version must be incremented' })), { allowWrite: true });
  await assert.rejects(() => b.c.update('42', { markdown: 'x' }, W), (e) => confluenceErrorCode(e) === 'VALIDATION' && /changed since it was read/.test((e as Error).message));
  assert.equal(b.t.sent.length, 2, 'the failed write is not retried');
});

test('a 502 on a write is not repeated (retries: 0 reaches the transport)', async () => {
  const { c, t } = make(() => json(502, { message: 'bad gateway' }), { allowWrite: true });
  await assert.rejects(() => c.comment('42', 'x', W));
  assert.equal(t.sent.length, 1);
});

test('comment: POST /content type comment with the container and the marker', async () => {
  const { c, t } = make(() => json(200, { id: 'c9' }), { allowWrite: true });
  assert.deepEqual(await c.comment('42', 'Looks **good**', W), { id: 'c9' });
  const b = body(t.sent[0]!);
  assert.deepEqual({ type: b.type, container: b.container }, { type: 'comment', container: { id: '42', type: 'page' } });
  assert.match(b.body.storage.value, /<strong>good<\/strong><\/p><hr\/><p><em>Written by J\.O\.B\.S — run run-1/);
});

test('a write needs a valid run id and valid inputs', async () => {
  const { c, t } = make(() => json(200, page('1')), { allowWrite: true });
  await assert.rejects(() => c.comment('1', 'x', { runId: 'bad id!' }), /run id/);
  await assert.rejects(() => c.create({ title: '', spaceKey: 'ABC', markdown: '' }, W), ConfluenceValidationError);
  await assert.rejects(() => c.create({ title: 'T', spaceKey: 'A B', markdown: '' }, W), ConfluenceValidationError);
  await assert.rejects(() => c.create({ title: 'T', spaceKey: 'ABC', markdown: '', parentId: 'x' }, W), ConfluenceValidationError);
  assert.equal(t.sent.length, 0);
});

test('there is NO delete: no such method, and no request ever uses DELETE', async () => {
  const names = Object.getOwnPropertyNames(ConfluenceClient.prototype).filter((n) => /delet|remov|purge|trash|archiv/i.test(n));
  assert.deepEqual(names, []);
  const { c, t } = make((r) => (r.method === 'GET' ? json(200, { ...page('1'), results: [] }) : json(200, page('1'))), { allowWrite: true });
  await c.view('1');
  await c.children('1');
  await c.comments('1');
  await c.attachments('1');
  await c.update('1', { markdown: 'x' }, W);
  await c.create({ title: 'T', spaceKey: 'ABC', markdown: 'x' }, W);
  await c.comment('1', 'x', W);
  assert.ok(t.sent.every((r) => r.method !== ('DELETE' as string)));
});

// ---- a redirect is a wrong address, said with where it points --------------------------------------------------------------

test('a 301 (the field case: the site root without /confluence) is a ConfluenceRedirectError naming the Location (host and path only) and the context path', async () => {
  const { c, t } = make(() => ({ status: 301, text: '<html><body>Moved</body></html>', headers: { 'content-type': 'text/html', location: 'https://atc.example.test/do-it-yourself?session=abc#x' } }), { url: 'https://atc.example.test' });
  const err = await c.ping().then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof ConfluenceRedirectError, String(err));
  assert.ok(err instanceof ConfluenceHtmlError && err instanceof JiraHtmlError, 'a wrong address, as the wizard sees it');
  assert.ok(wrongAddress(err));
  assert.match(err.message, /HTTP 301, a redirect to atc\.example\.test\/do-it-yourself/);
  assert.doesNotMatch(err.message, /session=abc|#x/, 'no query or fragment');
  assert.match(err.message, /jobs\.confluence\.url to https:\/\/atc\.example\.test\/confluence/);
  assert.equal(t.sent.length, 1, 'the redirect is not followed and not retried');
  // A relative Location is resolved against the request.
  const rel = make(() => ({ status: 302, text: '', headers: { location: '/login.action' } }), { url: 'https://atc.example.test' });
  assert.match(String(await rel.c.ping().catch((e: Error) => e.message)), /redirect to atc\.example\.test\/login\.action/);
});

test('the Confluence token falls back to the key older wizards used, then to the Jira token ("Same token as Jira")', async () => {
  const store = new Map<string, string>();
  const src = confluenceSecretSource({ get: async (k) => store.get(k) });
  assert.equal(await src.get('h'), undefined);
  store.set('jobs.secret.atlassian-token', 'jira-tok');
  assert.equal(await src.get('h'), 'jira-tok');
  store.set('jobs.secret.atlassian-confluence-token', 'old-conf');
  assert.equal(await src.get('h'), 'old-conf');
  store.set('jobs.secret.confluence-token', 'conf-tok');
  assert.equal(await src.get('h'), 'conf-tok');
});

test('A-1: the shared Jira token goes to a Confluence host only when it is the primary Jira host', async () => {
  const store = new Map<string, string>([['jobs.secret.atlassian-token', 'alpha-jira-pat']]);
  const secrets = { get: async (k: string) => store.get(k) };
  const beta = confluenceSecretSource(secrets, () => 'wiki.beta.example.net', () => 'jira.alpha.example.net');
  assert.equal(await beta.get('wiki.beta.example.net'), undefined, 'a Beta primary Confluence never receives the Alpha Jira token');
  const same = confluenceSecretSource(secrets, () => 'jira.alpha.example.net', () => 'JIRA.alpha.example.net');
  assert.equal(await same.get('jira.alpha.example.net'), 'alpha-jira-pat', 'one site serving both keeps "Same token as Jira"');
  const unknown = confluenceSecretSource(secrets, () => 'wiki.beta.example.net', () => undefined);
  assert.equal(await unknown.get('wiki.beta.example.net'), undefined, 'an unknown Jira primary shares nothing');
});

test('with several sites a page is never created on a guessed one', async () => {
  const other = 'https://wiki.other.example.test';
  const map = { confluenceInstances: () => [DC, other], primaryConfluence: () => DC, confluenceOfSpace: (s: string) => (s === 'OPS' ? other : undefined), confluenceOfIssue: () => undefined, confluenceOfHost: () => undefined };
  const t = new Fake(() => json(200, page('9')));
  const c = new ConfluenceClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials: new CredentialChain([{ name: 'env', get: async () => 'pat-1' }]), baseUrl: () => DC, allowWrite: () => true, route: () => map as never });
  await assert.rejects(c.create({ title: 'T', spaceKey: 'NEW', markdown: 'x' }, W), /the space NEW belongs to no project J\.O\.B\.S knows, and there are 2 Confluence sites/);
  assert.equal(t.sent.length, 0);
  await c.create({ title: 'T', spaceKey: 'OPS', markdown: 'x' }, W);
  assert.ok(t.sent[0]!.url.startsWith(other));
});
