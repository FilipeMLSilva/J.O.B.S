// The GitHub client: endpoints, the credential order and its 401 handling, the HTML diagnosis, the REST port contract (ETag / 304 /
// rate limit), and the one GraphQL query per repo with pagination and the mapping to PrFacts.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessDeniedError, RateLimitError } from '../inbox/feedTypes.js';
import { PrSource } from '../viewers/prSource.js';
import { GitHubClient, endpointsFor, feedbackOf, GitHubNotConfigured, isGheCom, mapPrNode, OPEN_PRS_QUERY } from './client.js';
import { buildChain, CredentialChain, envTokenSource, ghTokenSource, patSecretKey, secretTokenSource, vscodeTokenSource, type TokenSource } from './credentials.js';
import { envEndpoints } from './factory.js';
import { EpisodeReporter } from './episodes.js';
import type { ResilienceEvent } from '../resilience/report.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from './http.js';

const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({ status, text: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });

class Fake implements HttpTransport {
  readonly sent: HttpRequest[] = [];
  constructor(private readonly handler: (req: HttpRequest, n: number) => HttpResponse) {}
  async send(req: HttpRequest): Promise<HttpResponse> {
    this.sent.push(req);
    return this.handler(req, this.sent.length);
  }
}

const HOST = 'ghe.example.test';
const source = (name: TokenSource['name'], token: string | undefined, calls?: string[]): TokenSource => ({ name, get: async () => (calls?.push(name), token) });

function make(handler: (req: HttpRequest, n: number) => HttpResponse, sources: TokenSource[] = [source('env', 'tok')]) {
  const t = new Fake(handler);
  const credentials = new CredentialChain(sources);
  const gh = new GitHubClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials });
  return { gh, t, credentials };
}

// ---- endpoints ---------------------------------------------------------------------------------------------------------------

test('endpoints: github.com uses api.github.com; an Enterprise host uses /api/v3 and /api/graphql; JOBS_GITHUB_API_URL overrides every host', () => {
  assert.deepEqual(endpointsFor('github.com'), { rest: 'https://api.github.com', graphql: 'https://api.github.com/graphql' });
  assert.deepEqual(endpointsFor(HOST), { rest: `https://${HOST}/api/v3`, graphql: `https://${HOST}/api/graphql` });
  assert.equal(envEndpoints({}), undefined);
  assert.deepEqual(envEndpoints({ JOBS_GITHUB_API_URL: 'http://127.0.0.1:9/' })?.('any'), { rest: 'http://127.0.0.1:9/api/v3', graphql: 'http://127.0.0.1:9/api/graphql' });
});

test('A GitHub Enterprise Cloud host with data residency (<name>.ghe.com) is called at api.<host>, not /api/v3', () => {
  // An example <name>.ghe.com host, built so the improvement package's sanitiser does not take the fixture for a real host.
  const acme = ['acme', 'ghe', 'com'].join('.');
  assert.deepEqual(endpointsFor(acme), { rest: `https://api.${acme}`, graphql: `https://api.${acme}/graphql` });
  assert.deepEqual(endpointsFor(acme.toUpperCase()), { rest: `https://api.${acme}`, graphql: `https://api.${acme}/graphql` });
  assert.ok(isGheCom(acme));
  for (const h of ['ghe.com', `api.${acme}`, 'ghe.example.test', `${acme}.evil.test`, 'github.com']) assert.equal(isGheCom(h), false, h);
  assert.deepEqual(endpointsFor('ghe.example.test'), { rest: 'https://ghe.example.test/api/v3', graphql: 'https://ghe.example.test/api/graphql' }, 'Enterprise Server is unchanged');
});

// ---- credentials -------------------------------------------------------------------------------------------------------------

test('credential order: env, then VS Code, then the stored token, then gh; the first that answers wins and is remembered', async () => {
  const calls: string[] = [];
  const chain = buildChain({ env: source('env', undefined, calls), vscode: source('vscode', undefined, calls), secret: source('secret', 'pat', calls), gh: source('gh', 'ghtok', calls) });
  assert.deepEqual(await chain.resolve(HOST), { token: 'pat', source: 'secret' });
  assert.deepEqual(calls, ['env', 'vscode', 'secret']);
  await chain.resolve(HOST);
  assert.equal(calls.length, 3, 'remembered: no source is asked again');
});

test('the order really is vscode before secret before gh when all have a token', async () => {
  const chain = buildChain({ env: source('env', undefined), vscode: source('vscode', 'v'), secret: source('secret', 's'), gh: source('gh', 'g') });
  assert.equal((await chain.resolve(HOST))?.source, 'vscode');
  chain.invalidate(HOST);
  assert.equal((await chain.resolve(HOST))?.source, 'secret', 'a refused source is skipped');
  chain.invalidate(HOST);
  assert.equal((await chain.resolve(HOST))?.source, 'gh');
  chain.invalidate(HOST);
  assert.equal(await chain.resolve(HOST), undefined);
  chain.reset(HOST);
  assert.equal((await chain.resolve(HOST))?.source, 'vscode', 'a new sign-in starts from the top again');
});

test('a source that throws or returns blank is a source with nothing; whitespace is trimmed', async () => {
  const boom: TokenSource = { name: 'vscode', get: async () => { throw new Error('no provider'); } };
  const chain = new CredentialChain([boom, source('secret', '   '), source('gh', ' tok \n')]);
  assert.deepEqual(await chain.resolve(HOST), { token: 'tok', source: 'gh' });
});

test('the real sources: env var, SecretStorage key per host, and gh auth token --hostname', async () => {
  assert.equal(await envTokenSource({ JOBS_GITHUB_TOKEN: 'e' }).get(HOST), 'e');
  const store = new Map([[patSecretKey('GHE.Example.Test'), 'pat']]);
  assert.equal(await secretTokenSource({ get: async (k) => store.get(k) }).get(HOST), 'pat');
  const ran: string[][] = [];
  const runner = { run: async (c: string, a: string[]) => (ran.push([c, ...a]), { code: 0, stdout: 'gho_x\nmore', stderr: '' }) };
  assert.equal(await ghTokenSource(runner).get(HOST), 'gho_x');
  assert.deepEqual(ran[0], ['gh', 'auth', 'token', '--hostname', HOST]);
  assert.equal(await ghTokenSource({ run: async () => ({ code: 1, stdout: '', stderr: 'not logged in' }) }).get(HOST), undefined);
  assert.equal(await vscodeTokenSource(async () => 'v').get(HOST), 'v');
});

test('no credential at all is one clear, actionable error naming the three ways in', async () => {
  const { gh } = make(() => json(200, {}), []);
  await assert.rejects(() => gh.whoami(HOST), (e: Error) => e instanceof GitHubNotConfigured && /Sign in/.test(e.message) && /Set GitHub token/.test(e.message) && /gh auth login --hostname ghe\.example\.test/.test(e.message));
});

test('a 401 drops that credential and tries the next source once; the token never appears in an error', async () => {
  const { gh, t } = make((req) => (req.headers?.authorization === 'Bearer good' ? json(200, { login: 'alice-dev' }) : json(401, { message: 'Bad credentials' })), [source('vscode', 'stale-SECRET'), source('gh', 'good')]);
  assert.equal(await gh.whoami(HOST), 'alice-dev');
  assert.equal(t.sent.length, 2);
  assert.equal(gh.sourceOf(HOST), 'gh');

  const bad = make(() => json(401, { message: 'Bad credentials' }), [source('vscode', 'stale-SECRET'), source('gh', 'also-SECRET')]);
  await assert.rejects(
    () => bad.gh.whoami(HOST),
    (e: Error) => /HTTP 401/.test(e.message) && /gh/.test(e.message) && !/SECRET/.test(e.message),
  );
});

// ---- the REST port -----------------------------------------------------------------------------------------------------------

test('REST: the path joins the host API base, the bearer token and conditional headers are sent, a 304 has no body', async () => {
  const { gh, t } = make((req) => (req.headers?.['if-none-match'] === '"v1"' ? json(304, null, { etag: '"v1"' }) : json(200, { a: 1 }, { etag: '"v1"' })));
  const api = gh.rest(HOST);
  const first = await api.get('repos/acme/widget-api/pulls?state=open');
  assert.equal(first.status, 200);
  assert.equal(first.headers.etag, '"v1"');
  assert.equal(t.sent[0]!.url, `https://${HOST}/api/v3/repos/acme/widget-api/pulls?state=open`);
  assert.equal(t.sent[0]!.headers?.authorization, 'Bearer tok');
  const second = await api.get('repos/acme/widget-api/pulls?state=open', { etag: '"v1"' });
  assert.equal(second.status, 304);
  assert.equal(second.body, undefined);
});

test('REST: a plain 403 is a refusal (AccessDeniedError, stage L: no backoff), a rate-limit 403 is a RateLimitError, 404 a plain error with the host message, never the token', async () => {
  const forbidden = make(() => json(403, { message: 'Resource not accessible by personal access token' }), [source('env', 'SECRET-TOK')]);
  await assert.rejects(() => forbidden.gh.rest(HOST).get('user'), (e: Error) => e instanceof AccessDeniedError && !(e instanceof RateLimitError) && e.status === 403 && !/SECRET-TOK/.test(e.message));
  const limited = make(() => json(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' }), [source('env', 'SECRET-TOK')]);
  await assert.rejects(() => limited.gh.rest(HOST).get('user'), (e: Error) => e instanceof RateLimitError && e.status === 403 && !/SECRET-TOK/.test(e.message));
  const missing = make(() => json(404, { message: 'Not Found' }));
  await assert.rejects(() => missing.gh.rest(HOST).get('repos/a/b/pulls/9'), /HTTP 404: Not Found/);
});

test('REST: a web page where JSON was expected is diagnosed as a proxy / login page, on a 200 and on a 302-turned-200', async () => {
  const page: HttpResponse = { status: 200, headers: { 'content-type': 'text/html' }, text: '<html><body>Sign in to continue</body></html>' };
  const { gh } = make(() => page);
  await assert.rejects(() => gh.rest(HOST).get('user'), /web page instead of JSON[\s\S]*proxy/);
  const notJson: HttpResponse = { status: 200, headers: {}, text: 'upstream connect error' };
  const b = make(() => notJson);
  await assert.rejects(() => b.gh.rest(HOST).get('user'), /web page instead of JSON/);
});

test('whoami is asked once per host', async () => {
  const { gh, t } = make(() => json(200, { login: 'alice-dev' }));
  assert.equal(await gh.whoami(HOST), 'alice-dev');
  assert.equal(await gh.whoami(HOST), 'alice-dev');
  assert.equal(t.sent.length, 1);
});

// ---- GraphQL -----------------------------------------------------------------------------------------------------------------

const node = (n: number, over: Record<string, unknown> = {}) => ({
  number: n,
  title: `PR ${n}`,
  url: `https://${HOST}/acme/widget-api/pull/${n}`,
  createdAt: '2026-10-10T08:00:00Z',
  isDraft: false,
  headRefName: `feature/ABC-${n}`,
  headRefOid: `sha${n}`,
  baseRefName: 'main',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'REVIEW_REQUIRED',
  author: { login: 'bob-dev' },
  labels: { nodes: [{ name: 'bug' }] },
  reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'alice-dev' } }, { requestedReviewer: { __typename: 'Team', name: 'core' } }] },
  latestReviews: { nodes: [{ author: { login: 'carol' }, state: 'COMMENTED', submittedAt: '2026-10-11T08:00:00Z' }] },
  latestOpinionatedReviews: { nodes: [{ author: { login: 'dave' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-10-12T08:00:00Z' }] },
  reviews: { nodes: [{ author: { login: 'alice-dev' }, state: 'COMMENTED', submittedAt: '2026-10-13T08:00:00Z' }, { author: { login: 'carol' }, state: 'COMMENTED', submittedAt: '2026-10-11T08:00:00Z' }] },
  comments: { totalCount: 3, nodes: [{ author: { login: 'alice-dev' }, createdAt: '2026-10-14T08:00:00Z' }, { author: { login: 'bob-dev' }, createdAt: '2026-10-14T09:00:00Z' }] },
  reviewThreads: { totalCount: 2 },
  commits: { nodes: [{ commit: { committedDate: '2026-10-15T08:00:00Z', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'build', status: 'IN_PROGRESS', conclusion: null }, { __typename: 'StatusContext', context: 'ci/legacy', state: 'SUCCESS' }, { __typename: 'StatusContext', context: 'ci/queued', state: 'EXPECTED' }] } } } }] },
  ...over,
});

const page = (nodes: unknown[], next?: string) => json(200, { data: { viewer: { login: 'alice-dev' }, repository: { pullRequests: { pageInfo: { hasNextPage: next !== undefined, endCursor: next ?? null }, nodes } } } });

test('the query asks for everything the viewer, the Inbox and the state engine need, in one call per page', () => {
  for (const field of ['isDraft', 'headRefName', 'labels', 'mergeStateStatus', 'reviewDecision', 'latestReviews', 'reviewRequests', 'committedDate', 'statusCheckRollup', 'createdAt', 'submittedAt', 'author']) assert.match(OPEN_PRS_QUERY, new RegExp(field));
  assert.match(OPEN_PRS_QUERY, /\$after:String/);
});

test('GraphQL node mapping: author, labels, merge state, reviews, requests, the last commit and the CI contexts', () => {
  const pr = mapPrNode(node(7) as Record<string, unknown>, 'Alice-Dev');
  assert.equal(pr.number, 7);
  assert.equal(pr.author, 'bob-dev');
  assert.deepEqual(pr.labels, ['bug']);
  assert.equal(pr.mergeable, true);
  assert.equal(pr.mergeState, 'clean');
  assert.equal(pr.reviewDecision, 'REVIEW_REQUIRED');
  assert.deepEqual(pr.requested, ['alice-dev', 'core']);
  assert.deepEqual(pr.latestDecisive, [{ author: 'dave', state: 'CHANGES_REQUESTED', submittedAt: '2026-10-12T08:00:00Z' }]);
  assert.equal(pr.lastCommitAt, '2026-10-15T08:00:00Z');
  assert.equal(pr.checkState, 'FAILURE');
  assert.deepEqual(pr.checks, [{ name: 'lint', conclusion: 'failure' }, { name: 'build', conclusion: null }, { name: 'ci/legacy', conclusion: 'success' }, { name: 'ci/queued', conclusion: null }]);
  assert.deepEqual(pr.viewerReviews.map((r) => r.submittedAt), ['2026-10-13T08:00:00Z'], 'only my reviews, case-insensitive on my login');
  assert.deepEqual(pr.viewerComments, [{ at: '2026-10-14T08:00:00Z' }], 'only my comments');
  assert.equal(pr.commentCount, 5, 'comments plus review threads');
});

test('GraphQL mapping: CONFLICTING is false, UNKNOWN is null, a PR with no CI has no checks, missing fields are empty not a crash', () => {
  assert.equal(mapPrNode(node(1, { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }) as Record<string, unknown>, 'x').mergeable, false);
  assert.equal(mapPrNode(node(1, { mergeable: 'UNKNOWN' }) as Record<string, unknown>, 'x').mergeable, null);
  assert.deepEqual(mapPrNode(node(1, { commits: { nodes: [{ commit: { committedDate: 'd', statusCheckRollup: null } }] } }) as Record<string, unknown>, 'x').checks, []);
  const bare = mapPrNode({ number: 2 }, 'x');
  assert.equal(bare.title, '');
  assert.deepEqual(bare.requested, []);
});

test('listOpenPrs: ONE request for a repo with one page, the query and variables in the body, the viewer from the same call', async () => {
  const { gh, t } = make(() => page([node(1), node(2)]));
  const out = await gh.listOpenPrs({ host: HOST, slug: 'acme/widget-api' });
  assert.equal(t.sent.length, 1);
  assert.equal(t.sent[0]!.method, 'POST');
  assert.equal(t.sent[0]!.url, `https://${HOST}/api/graphql`);
  const body = JSON.parse(t.sent[0]!.body!) as { query: string; variables: Record<string, unknown> };
  assert.equal(body.query, OPEN_PRS_QUERY);
  assert.deepEqual(body.variables, { owner: 'acme', name: 'widget-api', after: null });
  assert.equal(out.viewer, 'alice-dev');
  assert.deepEqual(out.prs.map((p) => p.number), [1, 2]);
});

test('listOpenPrs paginates with the end cursor until there is no next page, and stops at the page cap', async () => {
  const { gh, t } = make((_req, n) => (n === 1 ? page([node(1)], 'c1') : n === 2 ? page([node(2)], 'c2') : page([node(3)])));
  const out = await gh.listOpenPrs({ host: HOST, slug: 'acme/widget-api' });
  assert.deepEqual(out.prs.map((p) => p.number), [1, 2, 3]);
  assert.deepEqual(t.sent.map((r) => (JSON.parse(r.body!) as { variables: { after: string | null } }).variables.after), [null, 'c1', 'c2']);

  const endless = make((_req, n) => page([node(n)], `c${n}`));
  const capped = new GitHubClient({ http: new HttpClient({ transport: endless.t, sleep: async () => undefined }), credentials: endless.credentials, maxPages: 2 });
  assert.equal((await capped.listOpenPrs({ host: HOST, slug: 'a/b' })).prs.length, 2);
  assert.equal(endless.t.sent.length, 2);
});

test('listOpenPrs: a repository the credential cannot see says so with the host message; a GraphQL HTML page is diagnosed; a 5xx is retried', async () => {
  const gone = make(() => json(200, { data: { viewer: { login: 'a' }, repository: null }, errors: [{ message: "Could not resolve to a Repository with the name 'acme/nope'." }] }));
  await assert.rejects(() => gone.gh.listOpenPrs({ host: HOST, slug: 'acme/nope' }), /Could not resolve to a Repository/);
  const html = make(() => ({ status: 200, headers: { 'content-type': 'text/html' }, text: '<html>login</html>' }));
  await assert.rejects(() => html.gh.listOpenPrs({ host: HOST, slug: 'a/b' }), /web page instead of JSON/);
  const flaky = make((_req, n) => (n < 3 ? json(503, { message: 'unavailable' }) : page([node(1)])));
  assert.equal((await flaky.gh.listOpenPrs({ host: HOST, slug: 'a/b' })).prs.length, 1);
  assert.equal(flaky.t.sent.length, 3);
});

// ---- the source over the client ----------------------------------------------------------------------------------------------

test('PrSource with the client: one call per repo, rows with state inputs, repos read together, a failing repo is a group with an error', async () => {
  const { gh, t } = make((req) => {
    const vars = (JSON.parse(req.body!) as { variables: { name: string } }).variables;
    if (vars.name === 'broken') return json(200, { data: { viewer: { login: 'alice-dev' }, repository: null }, errors: [{ message: 'no access' }] });
    return page([node(1), node(2, { author: { login: 'alice-dev' } })]);
  });
  const source = new PrSource({ apiFor: () => { throw new Error('REST must not be used for the listing'); }, github: gh, now: () => Date.parse('2026-10-16T08:00:00Z') });
  const { listing } = await source.list([
    { host: HOST, slug: 'acme/widget-api', repoArg: `${HOST}/acme/widget-api` },
    { host: HOST, slug: 'acme/broken', repoArg: `${HOST}/acme/broken` },
  ]);
  assert.equal(t.sent.length, 2, 'one query per repo');
  assert.equal(listing.me, 'alice-dev');
  assert.equal(listing.groups[0]!.rows.length, 2);
  assert.match(listing.groups[1]!.error ?? '', /no access/);
  const mine = listing.groups[0]!.rows.find((r) => r.number === 2)!;
  assert.equal(mine.mine, true);
  assert.equal(mine.createdAt, '2026-10-10T08:00:00Z');
  assert.deepEqual(mine.labels, ['bug']);
  assert.equal(mine.lastCommitAt, '2026-10-15T08:00:00Z');
  assert.equal(mine.state?.label, 'Pipelines Failed', 'the state engine saw the failing lint check on my PR');
});

test('PrSource falls back to the REST listing only when the host has no such GraphQL schema (an old server), never on a rate limit', async () => {
  const rest = {
    calls: [] as string[],
    async get(path: string) {
      this.calls.push(path);
      if (path === 'user') return { status: 200, headers: {}, body: { login: 'alice-dev' } };
      if (path.startsWith('repos/a/b/pulls?')) return { status: 200, headers: {}, body: [] };
      throw new Error(`HTTP 404: ${path}`);
    },
  };
  const old = { whoami: async () => 'x', listOpenPrs: async () => { throw new Error("HTTP 404: Field 'latestOpinionatedReviews' doesn't exist on type 'PullRequest'"); } };
  const s1 = new PrSource({ apiFor: () => rest, github: old });
  const out = await s1.list([{ host: HOST, slug: 'a/b', repoArg: 'a/b' }]);
  assert.equal(out.listing.groups[0]!.error, undefined);
  assert.ok(rest.calls.includes('repos/a/b/pulls?state=open&per_page=100'));

  const limited = { whoami: async () => 'x', listOpenPrs: async () => { throw new RateLimitError('HTTP 403: rate limit', 30_000, 403); } };
  const s2 = new PrSource({ apiFor: () => rest, github: limited });
  const lim = await s2.list([{ host: HOST, slug: 'a/b', repoArg: 'a/b' }]);
  assert.deepEqual(lim.listing.groups[0]!.rateLimited, { retryAfterMs: 30_000 });
});

// ---- the maintainers reports: ONE per episode of trouble, closed by a clean answer, with no token and no host in it (T4) --------------------

function reported(handler: (req: HttpRequest, n: number) => HttpResponse, sources: TokenSource[] = [source('env', 'tok-SECRET-1')]) {
  const events: ResilienceEvent[] = [];
  const t = new Fake(handler);
  const credentials = new CredentialChain(sources);
  const gh = new GitHubClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials, episodes: new EpisodeReporter('github', { report: (e) => void events.push(e) }) });
  return { gh, t, events };
}
const seen = async (p: Promise<unknown>): Promise<void> => void (await p.catch(() => undefined));
const NO_LEAK = /SECRET|ghe\.example|example\.test|Bearer|https?:/i;

test('report: no credential files ONE github_access report (stage no-credential), however many calls', async () => {
  const { gh, events } = reported(() => json(200, {}), []);
  for (let i = 0; i < 4; i++) await seen(gh.whoami(HOST));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'github_access', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'no-credential' });
});

test('report: a refused 401 with nothing else to try files ONE github_access gave-up, naming the source only', async () => {
  const { gh, events } = reported(() => json(401, { message: 'Bad credentials' }), [source('vscode', 'stale-SECRET')]);
  await seen(gh.whoami(HOST));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'github_access', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'refused', sample: 'HTTP 401', subject: 'vscode' });
});

test('report: a 401 that the next source fixes files ONE github_access recovered via next-source', async () => {
  const { gh, events } = reported((req) => (req.headers?.authorization === 'Bearer good' ? json(200, { login: 'alice-dev' }) : json(401, { message: 'Bad credentials' })), [source('vscode', 'stale-SECRET'), source('gh', 'good')]);
  assert.equal(await gh.whoami(HOST), 'alice-dev');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'github_access', outcome: 'recovered', attempts: 2, via: 'next-source', stage: 'refused', sample: 'HTTP 401', subject: 'vscode' });
});

test('report: a permission 403 files ONE github_access gave-up (stage permission)', async () => {
  const { gh, events } = reported(() => json(403, { message: 'Resource not accessible' }));
  await seen(gh.rest(HOST).get('repos/acme/widget-api'));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'github_access', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'permission', sample: 'HTTP 403', subject: 'env' });
});

test('report: a web page where JSON was expected files ONE github_html report', async () => {
  const { gh, events } = reported(() => ({ status: 200, text: '<!DOCTYPE html><html><body>Sign in</body></html>', headers: { 'content-type': 'text/html' } }));
  await seen(gh.whoami(HOST));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'github_html', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'proxy-or-login', sample: 'HTTP 200' });
});

test('report: a 200 that is not JSON (and not a web page) files ONE github_html report (stage not-json)', async () => {
  const { gh, events } = reported(() => ({ status: 200, text: 'upstream connect error', headers: { 'content-type': 'text/plain' } }));
  await seen(gh.whoami(HOST));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'github_html', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'not-json', sample: 'HTTP 200' });
});

test('report: ten failing calls file one report; a clean 200 ends the episode, so the next failure files a second', async () => {
  let failing = true;
  const { gh, events } = reported(() => (failing ? json(403, { message: 'no' }) : json(200, { login: 'alice-dev' })));
  for (let i = 0; i < 10; i++) await seen(gh.rest(HOST).get('repos/acme/widget-api'));
  assert.equal(events.length, 1);
  failing = false;
  await gh.whoami(HOST);
  assert.equal(events.length, 1, 'a clean answer files nothing');
  failing = true;
  await seen(gh.rest(HOST).get('repos/acme/widget-api'));
  assert.equal(events.length, 2);
});

test('report: no token and no host in any field of any event', async () => {
  const all: ResilienceEvent[] = [];
  for (const run of [
    reported(() => json(200, {}), []),
    reported(() => json(401, { message: 'Bad credentials for tok-SECRET-1 on ghe.example.test' }), [source('vscode', 'stale-SECRET')]),
    reported(() => json(403, { message: 'tok-SECRET-1 lacks access to ghe.example.test' })),
    reported(() => ({ status: 200, text: '<html>ghe.example.test tok-SECRET-1</html>', headers: { 'content-type': 'text/html' } })),
    reported(() => ({ status: 200, text: 'tok-SECRET-1 ghe.example.test', headers: { 'content-type': 'text/plain' } })),
  ]) {
    await seen(run.gh.rest(HOST).get('repos/acme/widget-api'));
    all.push(...run.events);
  }
  assert.ok(all.length >= 5);
  assert.doesNotMatch(JSON.stringify(all), NO_LEAK);
});

// ---- F3: review threads

test('F3: the query asks for the review threads, their resolved flag and a page cursor', () => {
  assert.match(OPEN_PRS_QUERY, /reviewThreads\(first:100\)\{totalCount pageInfo\{hasNextPage endCursor\} nodes\{isResolved\}\}/);
  assert.match(OPEN_PRS_QUERY, /\bid number\b/);
});

test('F3: unresolved threads are counted from the nodes; a node list that is missing counts none (an older fixture or server never blocks)', () => {
  const threads = { totalCount: 4, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ isResolved: true }, { isResolved: false }, { isResolved: false }, { isResolved: true }] };
  const pr = mapPrNode(node(7, { reviewThreads: threads }) as Record<string, unknown>, 'x');
  assert.equal(pr.unresolvedThreads, 2);
  assert.equal(pr.totalThreads, 4);
  const bare = mapPrNode(node(8) as Record<string, unknown>, 'x');
  assert.equal(bare.unresolvedThreads, 0);
  assert.equal(bare.totalThreads, 2);
});

test('F3: more than 100 threads are read page by page, so the count is the whole count; a page that fails stops the paging without failing the listing', async () => {
  const first = { totalCount: 230, pageInfo: { hasNextPage: true, endCursor: 't1' }, nodes: Array.from({ length: 100 }, (_v, i) => ({ isResolved: i % 2 === 0 })) };
  const handler = (req: HttpRequest): HttpResponse => {
    const body = JSON.parse(req.body!) as { query: string; variables: { id?: string; after?: string | null } };
    if (!body.query.includes('node(id:$id)')) return page([{ ...node(7, { reviewThreads: first }), id: 'PR_7' }]);
    if (body.variables.after === 't1') return json(200, { data: { node: { reviewThreads: { pageInfo: { hasNextPage: true, endCursor: 't2' }, nodes: Array.from({ length: 100 }, () => ({ isResolved: false })) } } } });
    return json(200, { data: { node: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: Array.from({ length: 30 }, (_v, i) => ({ isResolved: i < 10 })) } } } });
  };
  const { gh, t } = make(handler);
  const out = await gh.listOpenPrs({ host: HOST, slug: 'acme/widget-api' });
  assert.equal(out.prs[0]!.unresolvedThreads, 50 + 100 + 20, '50 open on page 1, 100 on page 2, 20 on page 3');
  const asked = t.sent.map((r) => JSON.parse(r.body!) as { variables: { id?: string; after?: string | null } }).filter((b) => b.variables.id);
  assert.deepEqual(asked.map((b) => [b.variables.id, b.variables.after]), [['PR_7', 't1'], ['PR_7', 't2']]);
  const broken = make((req) => (JSON.parse(req.body!) as { query: string }).query.includes('node(id:$id)') ? json(200, { errors: [{ message: 'boom' }], data: null }) : page([{ ...node(7, { reviewThreads: first }), id: 'PR_7' }]));
  assert.equal((await broken.gh.listOpenPrs({ host: HOST, slug: 'acme/widget-api' })).prs[0]!.unresolvedThreads, 50, 'the first page still counts');
});

test('F3: the count reaches the row and its state through PrSource (approved + an open thread = Comments to address)', async () => {
  const approved = { latestOpinionatedReviews: { nodes: [{ author: { login: 'carol' }, state: 'APPROVED', submittedAt: '2026-10-12T08:00:00Z' }] }, author: { login: 'alice-dev' }, commits: { nodes: [{ commit: { committedDate: '2026-10-15T08:00:00Z', statusCheckRollup: null } }] } };
  const threads = (open: number) => ({ totalCount: open, pageInfo: { hasNextPage: false, endCursor: null }, nodes: Array.from({ length: open }, () => ({ isResolved: false })) });
  for (const [open, want] of [[0, 'ready-to-merge'], [2, 'comments-to-address']] as const) {
    const { gh } = make(() => page([node(1, { ...approved, reviewThreads: threads(open) })]));
    const src = new PrSource({ apiFor: () => { throw new Error('no REST'); }, github: gh, now: () => Date.parse('2026-10-16T12:00:00Z') });
    const { listing } = await src.list([{ host: HOST, slug: 'acme/widget-api', repoArg: `${HOST}/acme/widget-api` }]);
    assert.equal(listing.groups[0]!.rows[0]!.state?.id, want, `${open} open threads`);
  }
});

// An inbox poll failed with `HTTP 999`, which is a proxy / gateway block, not a server fault.
test('report: HTTP 999 is a proxy block: one github_html report, no retry as a 5xx, and the proxy advice', async () => {
  let calls = 0;
  const { gh, events } = reported(() => (calls++, { status: 999, text: 'Request denied', headers: { 'content-type': 'text/plain' } }));
  const err = await gh.whoami(HOST).then(() => undefined, (e: unknown) => e as Error);
  assert.equal(calls, 1, 'a proxy block is not retried like a server error');
  assert.match(err?.message ?? '', /proxy/i);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { kind: 'github_html', outcome: 'gave-up', attempts: 1, via: 'none', stage: 'proxy-or-login', sample: 'HTTP 999' });
});

test('Feedback is the newest commenting review or comment from someone other than the author, never a bot or an approval; the author\'s newest comment or review is the reply', () => {
  const r = (login: string, state: string, at: string, bot = false) => ({ author: { __typename: bot ? 'Bot' : 'User', login }, state, submittedAt: at });
  const c = (login: string, at: string, bot = false) => ({ author: { __typename: bot ? 'Bot' : 'User', login }, createdAt: at });
  const out = feedbackOf('Alice-Dev', [r('carol', 'COMMENTED', '2026-11-19T11:00:00Z'), r('dave', 'APPROVED', '2026-11-19T12:00:00Z'), r('alice-dev', 'COMMENTED', '2026-11-19T09:00:00Z')], [c('wiz-scanner', '2026-11-19T13:00:00Z', true), c('ci-helper[bot]', '2026-11-19T13:30:00Z'), c('alice-dev', '2026-11-19T10:00:00Z')]);
  assert.deepEqual(out, { feedbackAt: '2026-11-19T11:00:00Z', feedbackBy: 'carol', authorAt: '2026-11-19T10:00:00Z' });
  const pr = mapPrNode(node(7) as Record<string, unknown>, 'Alice-Dev');
  assert.deepEqual([pr.feedbackAt, pr.feedbackBy], ['2026-10-14T08:00:00Z', 'alice-dev'], 'the fixture PR is bob-dev\'s');
  assert.equal(pr.authorRepliedAt, '2026-10-14T09:00:00Z', 'his later comment is the reply');
  assert.match(OPEN_PRS_QUERY, /reviews\(last:50\)\{nodes\{author\{__typename login\}/);
});

test('F2b S4: a merge commit counts as merge-from-base only when its second parent is reachable from the base head; the query asks for the parents (B4: no longer the base history)', { timeout: 10_000 }, () => {
  assert.match(OPEN_PRS_QUERY, /parents\(first:2\)\{[^}]*oid/);
  assert.doesNotMatch(OPEN_PRS_QUERY, /history\(/, 'B4: the base\'s last 100 commits are not fetched any more');
  const base = { target: { history: { nodes: [{ oid: 'b2' }, { oid: 'b1' }] } } };
  const merge = (second: string) => ({ commit: { committedDate: '2026-10-20T08:00:00Z', parents: { totalCount: 2, nodes: [{ oid: 'a1' }, { oid: second }] } } });
  const first = { commit: { committedDate: '2026-10-15T08:00:00Z', parents: { totalCount: 1, nodes: [{ oid: 'a0' }] } } };
  const head = { nodes: [{ commit: { committedDate: '2026-10-20T08:00:00Z', statusCheckRollup: null } }] };
  const fromBase = node(7, { commits: head, baseRef: base, recentCommits: { nodes: [first, merge('b2')] } });
  assert.equal(mapPrNode(fromBase as Record<string, unknown>, 'alice-dev').lastCommitAt, '2026-10-15T08:00:00Z', 'merge of the base head: not a push');
  const other = node(7, { commits: head, baseRef: base, recentCommits: { nodes: [first, merge('feature-x')] } });
  assert.equal(mapPrNode(other as Record<string, unknown>, 'alice-dev').lastCommitAt, '2026-10-15T08:00:00Z', 'S4 ruling 2026-11-20: a second parent not found in the base history is unknown, and unknown does not clear Comments to address');
  const real = node(7, {
    commits: { nodes: [{ commit: { committedDate: '2026-10-21T08:00:00Z', statusCheckRollup: null } }] }, baseRef: base,
    recentCommits: { nodes: [first, { commit: { committedDate: '2026-10-21T08:00:00Z', parents: { totalCount: 1, nodes: [{ oid: 'a1' }] } } }] },
  });
  assert.equal(mapPrNode(real as Record<string, unknown>, 'alice-dev').lastCommitAt, '2026-10-21T08:00:00Z', 'a real push still answers feedback');
  const onlyMerges = node(7, { baseRef: base, recentCommits: { nodes: [merge('b1')] } });
  assert.equal(mapPrNode(onlyMerges as Record<string, unknown>, 'alice-dev').lastCommitAt, '2026-10-15T08:00:00Z', 'falls back to the head commit when every recent one is a merge from the base');
  const noHistory = node(7, { commits: head, recentCommits: { nodes: [first, merge('b2')] } });
  assert.equal(mapPrNode(noHistory as Record<string, unknown>, 'alice-dev').lastCommitAt, '2026-10-15T08:00:00Z', 'no base history to prove it: unknown, so it does not count as a push (S4 ruling)');
});

test('checksSince is when the oldest check still running started (each check\'s newest run); none running, none', () => {
  const node = (contexts: unknown[]) => ({ number: 1, commits: { nodes: [{ commit: { committedDate: '2026-12-03T13:00:00Z', statusCheckRollup: { state: 'PENDING', contexts: { nodes: contexts } } } }] } });
  const pr = mapPrNode(node([
    { __typename: 'CheckRun', name: 'Mocked E2E', status: 'IN_PROGRESS', startedAt: '2026-12-03T16:05:00Z' },
    { __typename: 'CheckRun', name: 'check', status: 'IN_PROGRESS', startedAt: '2026-12-03T16:02:00Z' },
    { __typename: 'CheckRun', name: 'check', status: 'COMPLETED', conclusion: 'FAILURE', startedAt: '2026-12-03T13:05:00Z' },
    { __typename: 'CheckRun', name: 'notify', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-03T16:00:00Z' },
  ]) as never, 'me');
  assert.equal(pr.checksSince, '2026-12-03T16:02:00Z');
  assert.equal(mapPrNode(node([{ __typename: 'CheckRun', name: 'x', status: 'COMPLETED', conclusion: 'SUCCESS', startedAt: '2026-12-03T16:00:00Z' }]) as never, 'me').checksSince, undefined);
});
