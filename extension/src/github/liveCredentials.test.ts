// A new credential is used by the next call; a 401 re-resolves the credential once and retries once; GitHub's 403 is split
// into a rate limit (a backoff) and a refusal (a plain message, NO backoff).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClock, FakeTimers, ScriptedSidecar } from '../inbox/fakePorts.js';
import { FakeBoard, FakeFocus, MemoryFeedStore, SETTINGS } from '../inbox/feedFakes.js';
import { FeedEngine } from '../inbox/feedEngine.js';
import { AccessDeniedError, RateLimitError, type DiffAnswer, type PrFeedPort } from '../inbox/feedTypes.js';
import { GhCliApi } from '../inbox/ghApi.js';
import { FixedRepoResolver } from '../live/fakePorts.js';
import { PrSource } from '../viewers/prSource.js';
import { refreshPrs, RefreshController } from '../viewers/refresh.js';
import { GitHubClient } from './client.js';
import { CredentialChain, type TokenSource } from './credentials.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from './http.js';

const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({ status, text: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
const HOST = 'ghe.example.test';

class Fake implements HttpTransport {
  readonly sent: HttpRequest[] = [];
  constructor(private readonly handler: (req: HttpRequest, n: number) => HttpResponse) {}
  async send(req: HttpRequest): Promise<HttpResponse> {
    this.sent.push(req);
    return this.handler(req, this.sent.length);
  }
}

/** A credential source whose token a test can change, as a re-login would. */
function movable(name: TokenSource['name'], token: string | undefined): TokenSource & { token: string | undefined; asked: number } {
  const s = {
    name,
    token,
    asked: 0,
    async get(): Promise<string | undefined> {
      s.asked++;
      return s.token;
    },
  };
  return s;
}

function make(handler: (req: HttpRequest, n: number) => HttpResponse, sources: TokenSource[]) {
  const t = new Fake(handler);
  const credentials = new CredentialChain(sources);
  const gh = new GitHubClient({ http: new HttpClient({ transport: t, sleep: async () => undefined }), credentials });
  return { gh, t, credentials };
}

const accepts = (...tokens: string[]) => (req: HttpRequest): HttpResponse => (tokens.some((t) => req.headers?.authorization === `Bearer ${t}`) ? json(200, { login: 'alice-dev' }) : json(401, { message: 'Bad credentials' }));

// ---- credentials ------------------------------------------------------------------------------------------------------------

test('a 401 re-resolves the SAME source once: a token renewed behind the cache (a re-login) is used on the retry', async () => {
  const gh0 = movable('gh', 'old-token');
  const { gh, t } = make(accepts('new-token'), [gh0]);
  assert.equal(await gh.whoami(HOST).catch(() => 'failed'), 'failed', 'the old token is refused, and nothing else can answer');
  gh0.token = 'new-token'; // the person ran `gh auth login` again; nothing told J.O.B.S
  const before = t.sent.length;
  assert.equal(await gh.whoami(HOST), 'alice-dev');
  assert.equal(t.sent.length - before, 1, 'a failed source is asked again at the next call');
  // And inside ONE call: cached 'old', then renewed.
  const src = movable('vscode', 'tok-1');
  const b = make(accepts('tok-2'), [src]);
  b.credentials.reset(HOST);
  await b.credentials.resolve(HOST); // cached tok-1
  src.token = 'tok-2';
  assert.equal(await b.gh.whoami(HOST), 'alice-dev', 'the 401 made the client ask the source again, got tok-2, retried once');
  assert.equal(b.t.sent.length, 2, 'one request refused, one retried');
  assert.equal(b.t.sent[1]!.headers?.authorization, 'Bearer tok-2');
});

test('a 401 whose source still gives the same token falls to the next source, once; a second refusal is reported, with no third try', async () => {
  const vs = movable('vscode', 'same');
  const ghs = movable('gh', 'good');
  const { gh, t } = make(accepts('good'), [vs, ghs]);
  assert.equal(await gh.whoami(HOST), 'alice-dev');
  assert.equal(t.sent.length, 2, 'refused once, retried once');
  assert.equal(gh.sourceOf(HOST), 'gh');

  const all = movable('vscode', 'x');
  const bad = make(() => json(401, { message: 'Bad credentials' }), [all]);
  await assert.rejects(() => bad.gh.whoami(HOST), /HTTP 401/);
  assert.equal(bad.t.sent.length, 1, 'the same token is not sent twice');
  const two = movable('vscode', 'a');
  let n = 0;
  const renewing = make(() => json(401, { message: 'Bad credentials' }), [two]);
  two.get = async () => `tok-${++n}`;
  await assert.rejects(() => renewing.gh.whoami(HOST), /HTTP 401/);
  assert.equal(renewing.t.sent.length, 2, 'one retry with the renewed token, then it is reported');
});

test('resetCredentials drops the remembered login as well (a new account is not called by the old name)', async () => {
  const src = movable('env', 'a');
  let login = 'alice-dev';
  const { gh } = make(() => json(200, { login }), [src]);
  assert.equal(await gh.whoami(HOST), 'alice-dev');
  login = 'bob-dev';
  assert.equal(await gh.whoami(HOST), 'alice-dev', 'remembered');
  gh.resetCredentials(HOST);
  assert.equal(await gh.whoami(HOST), 'bob-dev');
  login = 'carol-dev';
  gh.resetCredentials();
  assert.equal(await gh.whoami(HOST), 'carol-dev', 'a reset of every host works too');
});

test('a 401 forgets the login of that host', async () => {
  const src = movable('gh', 'one');
  let login = 'alice-dev';
  let refuse = false;
  const { gh } = make(() => (refuse ? json(401, { message: 'Bad credentials' }) : json(200, { login })), [src]);
  assert.equal(await gh.whoami(HOST), 'alice-dev');
  refuse = true;
  await gh.rest(HOST).get('user').catch(() => undefined);
  refuse = false;
  login = 'bob-dev';
  src.token = 'two';
  assert.equal(await gh.whoami(HOST), 'bob-dev');
});

// ---- the 403 split ----------------------------------------------------------------------------------------------------------

const FORBIDDEN = { message: 'Resource not accessible by personal access token' };

test('403 with x-ratelimit-remaining: 0 / retry-after / a secondary-limit message is a RateLimitError (a backoff)', async () => {
  for (const [headers, body] of [
    [{ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 3600) }, { message: 'API rate limit exceeded for user ID 1.' }],
    [{ 'retry-after': '3600' }, FORBIDDEN],
    [{}, { message: 'You have exceeded a secondary rate limit. Please wait a few minutes.' }],
  ] as [Record<string, string>, object][]) {
    const { gh } = make(() => json(403, body, headers), [movable('env', 't')]);
    await assert.rejects(
      () => gh.rest(HOST).get('repos/acme/widget-api/pulls'),
      (e: Error) => e instanceof RateLimitError && e.status === 403,
      JSON.stringify(headers),
    );
  }
});

test('any other 403 is a permission refusal: a plain message naming the repo, not a RateLimitError, no token in it', async () => {
  const { gh } = make(() => json(403, FORBIDDEN), [movable('env', 'SECRET-TOK')]);
  await assert.rejects(
    () => gh.rest(HOST).get('repos/acme/widget-api/pulls?state=open'),
    (e: Error) => e instanceof AccessDeniedError && !(e instanceof RateLimitError) && e.status === 403 && /^No access to acme\/widget-api with this account: check the token's scopes or SSO/.test(e.message) && !/SECRET-TOK/.test(e.message),
  );
  // Not a repo path: it names the host.
  await assert.rejects(() => gh.rest(HOST).get('user'), (e: Error) => e instanceof AccessDeniedError && new RegExp(`^No access to ${HOST} with this account`).test(e.message));
});

test('an SSO refusal says where to authorise the token', async () => {
  const { gh } = make(() => json(403, { message: 'Resource protected by organization SAML enforcement.' }, { 'x-github-sso': 'required; url=https://ghe.example.test/orgs/acme/sso?authorization_request=abc' }), [movable('env', 't')]);
  await assert.rejects(
    () => gh.rest(HOST).get('repos/acme/widget-api/pulls'),
    (e: Error) => e instanceof AccessDeniedError && /SSO/.test(e.message) && /https:\/\/ghe\.example\.test\/orgs\/acme\/sso/.test(e.message),
  );
});

test('GraphQL: a 403 for a repo is the same plain refusal; a FORBIDDEN error is too; a RATE_LIMITED error is a backoff', async () => {
  const forbidden = make(() => json(403, FORBIDDEN), [movable('env', 't')]);
  await assert.rejects(() => forbidden.gh.listOpenPrs({ host: HOST, slug: 'acme/widget-api' }), (e: Error) => e instanceof AccessDeniedError && /^No access to acme\/widget-api with this account/.test(e.message));
  const sso = make(() => json(200, { data: { viewer: { login: 'a' }, repository: null }, errors: [{ type: 'FORBIDDEN', message: 'Resource protected by organization SAML enforcement.' }] }), [movable('env', 't')]);
  await assert.rejects(() => sso.gh.listOpenPrs({ host: HOST, slug: 'acme/widget-api' }), (e: Error) => e instanceof AccessDeniedError);
  const limited = make(() => json(200, { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }), [movable('env', 't')]);
  await assert.rejects(() => limited.gh.listOpenPrs({ host: HOST, slug: 'acme/widget-api' }), (e: Error) => e instanceof RateLimitError);
  const missing = make(() => json(200, { data: { viewer: { login: 'a' }, repository: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }] }), [movable('env', 't')]);
  await assert.rejects(() => missing.gh.listOpenPrs({ host: HOST, slug: 'acme/widget-api' }), (e: Error) => !(e instanceof AccessDeniedError) && /Could not resolve/.test(e.message));
});

test('the gh-CLI REST port splits the 403 the same way', async () => {
  const run = (stdout: string) => ({ run: async () => ({ code: 1, stdout, stderr: '' }) });
  const limited = new GhCliApi(run('HTTP/2.0 403 Forbidden\r\nX-RateLimit-Remaining: 0\r\n\r\n{"message":"API rate limit exceeded"}'), HOST, undefined);
  await assert.rejects(() => limited.get('user'), (e: Error) => e instanceof RateLimitError);
  const refused = new GhCliApi(run('HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}'), HOST, undefined);
  await assert.rejects(() => refused.get('repos/acme/widget-api/pulls'), (e: Error) => e instanceof AccessDeniedError && !(e instanceof RateLimitError));
});

test('a permission 403 re-probes the credentials once: a token re-authorised behind the cache (SSO, new scopes) is used on the retry; the same token is not demoted', async () => {
  const src = movable('gh', 'old-token');
  const { gh, t } = make((req) => (req.headers?.authorization === 'Bearer new-token' ? json(200, { login: 'alice-dev' }) : json(403, FORBIDDEN)), [src]);
  await assert.rejects(() => gh.whoami(HOST), (e: Error) => e instanceof AccessDeniedError);
  assert.equal(t.sent.length, 1, 'the same token comes back from the re-probe: not sent twice');
  assert.equal(gh.sourceOf(HOST), 'gh', 'and its source is NOT rejected (a good token that lacks one repo stays in use)');
  src.token = 'new-token';
  assert.equal(await gh.whoami(HOST), 'alice-dev');
  // Inside ONE call: cached 'old', renewed behind it.
  const b = movable('vscode', 'tok-1');
  const two = make((req) => (req.headers?.authorization === 'Bearer tok-2' ? json(200, { login: 'bob-dev' }) : json(403, FORBIDDEN)), [b]);
  await two.credentials.resolve(HOST);
  b.token = 'tok-2';
  assert.equal(await two.gh.whoami(HOST), 'bob-dev');
  assert.equal(two.t.sent.length, 2, 'one refusal, one retry');
});

// ---- no backoff for a refusal, a backoff for a limit ------------------------------------------------------------------------

const NO_EVENTS: DiffAnswer = { events: [], compareNeeded: [], baseline: { prs: false, tickets: false } };

test('the Inbox feed: a permission refusal shows a plain line and starts NO backoff; a rate limit does', async () => {
  const w: { err: Error | undefined } = { err: undefined };
  const store = new MemoryFeedStore();
  const clock = new FakeClock(1_000_000_000);
  const feed = new FeedEngine({
    sidecar: new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': NO_EVENTS }),
    degraded: () => undefined,
    repos: new FixedRepoResolver(`${HOST}/acme/widget-api`),
    prFeed: () => ({ poll: async () => { throw w.err; } }) as unknown as PrFeedPort,
    board: new FakeBoard(true, { tickets: [] }),
    store,
    clock,
    timers: new FakeTimers(),
    focus: new FakeFocus(true),
    settings: () => SETTINGS,
  });
  w.err = new AccessDeniedError(403, HOST, 'acme/widget-api', false, 'x');
  const refused = await feed.refresh({ manual: true });
  assert.match(refused.errors.prs ?? '', /No access to acme\/widget-api with this account: check the token's scopes or SSO/);
  assert.doesNotMatch(refused.errors.prs ?? '', /slow down|Next try in/);
  assert.deepEqual(store.saved!.backoff, { attempts: 0, until: 0 }, 'NO backoff for a refusal');
  assert.equal(refused.backoffUntil, undefined);

  w.err = new RateLimitError('HTTP 403: API rate limit exceeded', undefined, 403);
  const limited = await feed.refresh({ manual: true });
  assert.match(limited.errors.prs ?? '', /slow down/);
  assert.ok(store.saved!.backoff.until > clock.now(), 'a rate limit DOES back off');
});

test('the PRs Viewer: a refused repo is a failure line with the plain message and NO waitUntil; a rate limit sets one', async () => {
  const clock = { t: 5_000_000 };
  const mode: { err: Error } = { err: new AccessDeniedError(403, HOST, 'acme/widget-api', false, '') };
  const source = new PrSource({
    apiFor: () => ({ get: async () => { throw mode.err; } }),
    github: { whoami: async () => 'a', listOpenPrs: async () => { throw mode.err; } },
  });
  const c = new RefreshController({
    name: 'prs',
    now: () => clock.t,
    load: () => refreshPrs({ list: async () => (await source.list([{ host: HOST, slug: 'acme/widget-api', repoArg: `${HOST}/acme/widget-api` }])).listing }),
  });
  await c.trigger('manual');
  assert.match(c.state.failed ?? '', /No access to acme\/widget-api with this account: check the token's scopes or SSO/);
  assert.equal(c.state.waitUntil, undefined, 'no backoff');
  await c.trigger('manual');
  assert.equal(c.state.waitUntil, undefined, 'and a click right after goes out again (it is not held back)');

  mode.err = new RateLimitError('HTTP 403: rate limit', 600_000, 403);
  await c.trigger('manual');
  assert.ok((c.state.waitUntil ?? 0) > clock.t, 'a rate limit holds the next refresh');
});
