// The shared HTTP layer: proxy resolution, retries and backoff, rate-limit handling, the HTML diagnosis, and the real transport over loopback.

import assert from 'node:assert/strict';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { RateLimitError } from '../inbox/feedTypes.js';
import type { HttpEpisode } from './episodes.js';
import { background, Pace } from '../pace/pace.js';
import { askOf, bypassesProxy, HtmlInsteadOfJsonError, HttpClient, HttpNetworkError, isRateLimited, looksLikeHtml, NodeTransport, resolveProxy, seenIn, waitFromHeaders, waitOutRateLimit, type HttpRequest, type HttpResponse, type HttpTransport } from './http.js';

const res = (status: number, text = '{}', headers: Record<string, string> = {}): HttpResponse => ({ status, text, headers: { 'content-type': 'application/json', ...headers } });

class Script implements HttpTransport {
  readonly sent: HttpRequest[] = [];
  constructor(private readonly answers: (HttpResponse | Error)[]) {}
  async send(req: HttpRequest): Promise<HttpResponse> {
    this.sent.push(req);
    const a = this.answers.shift() ?? res(200);
    if (a instanceof Error) throw a;
    return a;
  }
}

function client(answers: (HttpResponse | Error)[], extra: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}) {
  const sleeps: number[] = [];
  const t = new Script(answers);
  const c = new HttpClient({ transport: t, sleep: async (ms) => void sleeps.push(ms), now: () => 1_000_000, ...extra });
  return { c, t, sleeps };
}

const GET = { method: 'GET' as const, url: 'https://ghe.example.test/api/v3/user' };

// ---- proxy -----------------------------------------------------------------------------------------------------------------

test('proxy: the VS Code setting wins, then HTTPS_PROXY / HTTP_PROXY by scheme; NO_PROXY bypasses; junk is no proxy', () => {
  assert.equal(resolveProxy('https://a.test/x', { setting: 'proxy.corp:8080', env: { HTTPS_PROXY: 'http://other:1' } })?.host, 'proxy.corp:8080');
  assert.equal(resolveProxy('https://a.test/x', { setting: '', env: { HTTPS_PROXY: 'http://p:3128' } })?.host, 'p:3128');
  assert.equal(resolveProxy('https://a.test/x', { env: { https_proxy: 'http://lower:1' } })?.host, 'lower:1');
  assert.equal(resolveProxy('http://a.test/x', { env: { HTTPS_PROXY: 'http://p:3128' } }), undefined, 'HTTPS_PROXY does not serve a plain http URL');
  assert.equal(resolveProxy('http://a.test/x', { env: { HTTP_PROXY: 'http://p:3128' } })?.host, 'p:3128');
  assert.equal(resolveProxy('https://a.test/x', { env: {} }), undefined);
  assert.equal(resolveProxy('not a url', { setting: 'p:1' }), undefined);
  assert.equal(resolveProxy('https://ghe.corp.test/x', { setting: 'p:1', env: { NO_PROXY: 'localhost,.corp.test' } }), undefined);
});

test('NO_PROXY: exact host, suffix domain, leading dot, port ignored, star', () => {
  assert.equal(bypassesProxy('ghe.corp.test', 'ghe.corp.test'), true);
  assert.equal(bypassesProxy('ghe.corp.test:8443', '.corp.test'), true);
  assert.equal(bypassesProxy('ghe.corp.test', 'corp.test'), true);
  assert.equal(bypassesProxy('notcorp.test', 'corp.test'), false);
  assert.equal(bypassesProxy('x.test', '*'), true);
  assert.equal(bypassesProxy('x.test', undefined), false);
});

test('plain http through a proxy: absolute URI on the request line, and the proxy credentials become a Proxy-Authorization header', async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const paths: string[] = [];
  const proxy = http.createServer((req, out) => {
    seen.push(req.headers);
    paths.push(req.url ?? '');
    out.writeHead(200, { 'content-type': 'application/json' });
    out.end('{"ok":true}');
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const port = (proxy.address() as AddressInfo).port;
  try {
    const t = new NodeTransport({ proxy: { setting: `http://u%40x:p%3Aw@127.0.0.1:${port}`, env: {} } });
    const got = await t.send({ method: 'GET', url: 'http://upstream.test/api/v3/user' });
    assert.equal(got.status, 200);
    assert.equal(paths[0], 'http://upstream.test/api/v3/user');
    assert.equal(seen[0]!['proxy-authorization'], `Basic ${Buffer.from('u@x:p:w').toString('base64')}`);
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
});

test('an https target through a proxy that refuses CONNECT says the proxy refused, naming the host and not leaking the credentials', async () => {
  const proxy = http.createServer();
  proxy.on('connect', (_req, socket) => {
    socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const port = (proxy.address() as AddressInfo).port;
  try {
    const t = new NodeTransport({ proxy: { setting: `http://user:secret@127.0.0.1:${port}`, env: {} } });
    await assert.rejects(
      () => t.send({ method: 'GET', url: 'https://ghe.example.test/api/v3/user', timeoutMs: 5000 }),
      (err: Error) => err instanceof HttpNetworkError && /proxy 127\.0\.0\.1:\d+ refused the tunnel to ghe\.example\.test \(HTTP 407\)/.test(err.message) && !/secret/.test(err.message),
    );
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
});

// ---- the real transport over loopback ---------------------------------------------------------------------------------------

test('NodeTransport: POST over loopback sends the body and headers; answers come back lower-cased; a hung server times out', async () => {
  const server = http.createServer((req, out) => {
    if (req.url === '/hang') return; // never answers
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      out.writeHead(201, { 'Content-Type': 'application/json', ETag: '"abc"' });
      out.end(JSON.stringify({ method: req.method, body: Buffer.concat(chunks).toString(), auth: req.headers.authorization }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const t = new NodeTransport({ proxy: { env: {} } });
    const got = await t.send({ method: 'POST', url: `${base}/api/graphql`, headers: { authorization: 'Bearer t0k' }, body: '{"q":1}' });
    assert.equal(got.status, 201);
    assert.equal(got.headers.etag, '"abc"');
    assert.deepEqual(JSON.parse(got.text), { method: 'POST', body: '{"q":1}', auth: 'Bearer t0k' });
    await assert.rejects(() => t.send({ method: 'GET', url: `${base}/hang`, timeoutMs: 150 }), (e: Error) => e instanceof HttpNetworkError && /no answer within/.test(e.message));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('NodeTransport: a refused connection is a retryable network error naming the host', async () => {
  const t = new NodeTransport({ proxy: { env: {} } });
  await assert.rejects(
    () => t.send({ method: 'GET', url: 'http://127.0.0.1:1/x', timeoutMs: 2000 }),
    (e: Error) => e instanceof HttpNetworkError && e.retryable && /127\.0\.0\.1:1/.test(e.message),
  );
});

// ---- retries ---------------------------------------------------------------------------------------------------------------

test('a 503 is retried with doubling backoff and then the good answer is returned', async () => {
  const { c, t, sleeps } = client([res(503), res(502), res(200, '{"login":"a"}')]);
  const out = await c.request(GET);
  assert.equal(out.status, 200);
  assert.equal(t.sent.length, 3);
  assert.deepEqual(sleeps, [400, 800]);
});

test('retries are bounded: after the last attempt the 5xx itself is returned (the caller words the error)', async () => {
  const { c, t } = client([res(503), res(503), res(503), res(503), res(200)], { retries: 3 });
  assert.equal((await c.request(GET)).status, 503);
  assert.equal(t.sent.length, 4);
});

test('a 501 and a 4xx are never retried', async () => {
  const a = client([res(501), res(200)]);
  assert.equal((await a.c.request(GET)).status, 501);
  assert.equal(a.t.sent.length, 1);
  const b = client([res(404, '{"message":"Not Found"}'), res(200)]);
  assert.equal((await b.c.request(GET)).status, 404);
  assert.equal(b.t.sent.length, 1);
});

test('a dropped connection is retried; a refused certificate is not', async () => {
  const drop = new HttpNetworkError('x', 'ECONNRESET', true);
  const a = client([drop, res(200)]);
  assert.equal((await a.c.request(GET)).status, 200);
  const tls = new HttpNetworkError('cert', 'SELF_SIGNED_CERT_IN_CHAIN', false);
  const b = client([tls, res(200)]);
  await assert.rejects(() => b.c.request(GET), (e: Error) => e === tls);
  assert.equal(b.t.sent.length, 1);
});

test('a short secondary rate limit is waited out and retried; a long one is thrown with its wait', async () => {
  const short = client([res(429, '{"message":"secondary rate limit"}', { 'retry-after': '2' }), res(200)]);
  assert.equal((await short.c.request(GET)).status, 200);
  assert.deepEqual(short.sleeps, [2000]);

  const long = client([res(403, '{"message":"You have exceeded a secondary rate limit"}', { 'retry-after': '60' })]);
  await assert.rejects(
    () => long.c.request(GET),
    (e: Error) => e instanceof RateLimitError && e.retryAfterMs === 60_000 && e.status === 403,
  );
  assert.equal(long.t.sent.length, 1, 'no second request while the host said wait');
});

test('maxInlineWaitMs 0 on a request means the caller owns the wait: thrown at once even for 1 second', async () => {
  const { c, t } = client([res(429, '{"message":"slow down"}', { 'retry-after': '1' }), res(200)]);
  await assert.rejects(() => c.request({ ...GET, maxInlineWaitMs: 0 }), (e: Error) => e instanceof RateLimitError && e.retryAfterMs === 1000);
  assert.equal(t.sent.length, 1);
});

test('a plain 403 (a refusal) is returned, not treated as a rate limit', async () => {
  const { c } = client([res(403, '{"message":"Resource not accessible"}')]);
  assert.equal((await c.request(GET)).status, 403);
});

test('rate-limit wait from X-RateLimit-Reset is the epoch second minus now', () => {
  assert.equal(waitFromHeaders({ 'x-ratelimit-reset': '1000' }, 998_000), 2000);
  assert.equal(waitFromHeaders({}, 0), undefined);
  assert.equal(isRateLimited({ status: 403, headers: { 'x-ratelimit-remaining': '0' }, text: '' }), true);
  assert.equal(isRateLimited({ status: 200, headers: {}, text: '' }), false);
});

test('the retry callback gets the reason and the wait, and never a header', async () => {
  const seen: unknown[] = [];
  const { c } = client([res(502), res(200)], { onRetry: (i) => seen.push(i) });
  await c.request({ ...GET, headers: { authorization: 'Bearer SECRET' } });
  assert.equal(seen.length, 1);
  assert.doesNotMatch(JSON.stringify(seen), /SECRET/);
});

// ---- HTML diagnosis ---------------------------------------------------------------------------------------------------------

test('an HTML page where JSON was expected is recognised from the content type and from the first bytes', () => {
  assert.equal(looksLikeHtml({ headers: { 'content-type': 'text/html; charset=utf-8' }, text: '' }), true);
  assert.equal(looksLikeHtml({ headers: {}, text: '  <!DOCTYPE html><html>' }), true);
  assert.equal(looksLikeHtml({ headers: { 'content-type': 'application/json' }, text: '<not really html>' }), false);
  assert.equal(looksLikeHtml({ headers: {}, text: '{"a":1}' }), false);
  const e = new HtmlInsteadOfJsonError('ghe.example.test', 200);
  assert.match(e.message, /web page instead of JSON/);
  assert.match(e.message, /proxy/);
  assert.match(e.message, /single-sign-on/);
});

test('a 5xx that is an HTML error page is not retried as if the server were flaky (a proxy page will not fix itself)', async () => {
  const { c, t } = client([res(502, '<html>Bad gateway</html>', { 'content-type': 'text/html' }), res(200)]);
  assert.equal((await c.request(GET)).status, 502);
  assert.equal(t.sent.length, 1);
});

// ---- the maintainers episodes (onEpisode) -----------------------------------------------------------------------------------------------

function watched(answers: (HttpResponse | Error)[], extra: Partial<ConstructorParameters<typeof HttpClient>[0]> = {}) {
  const episodes: HttpEpisode[] = [];
  const r = client(answers, { onEpisode: (e) => void episodes.push(e), ...extra });
  return { ...r, episodes };
}

test('episode: a 502 then a 200 reports ONE recovered, attempts 2, sample "HTTP 502"', async () => {
  const { c, episodes } = watched([res(502, 'bad gateway'), res(200)]);
  assert.equal((await c.request(GET)).status, 200);
  assert.deepEqual(episodes, [{ topic: 'transient', outcome: 'recovered', attempts: 2, sample: 'HTTP 502' }]);
});

test('episode: two 502s then a 200 is still ONE report (not one per retry)', async () => {
  const { c, episodes } = watched([res(502), res(503), res(200)]);
  await c.request(GET);
  assert.equal(episodes.length, 1);
  assert.equal(episodes[0]!.attempts, 3);
  assert.equal(episodes[0]!.sample, 'HTTP 503');
});

test('episode: 5xx on every try gives gave-up (http-5xx) after the retries are used', async () => {
  const { c, episodes } = watched([res(500), res(500), res(500), res(500)]);
  const out = await c.request(GET);
  assert.equal(out.status, 500);
  assert.deepEqual(episodes, [{ topic: 'transient', outcome: 'gave-up', attempts: 4, sample: 'HTTP 500', stage: 'http-5xx' }]);
});

test('episode: a retryable network error on every try gives gave-up with the error code and stage "network"', async () => {
  const boom = () => new HttpNetworkError('host: reset', 'ECONNRESET', true);
  const { c, episodes } = watched([boom(), boom(), boom(), boom()]);
  await assert.rejects(c.request(GET), HttpNetworkError);
  assert.deepEqual(episodes, [{ topic: 'transient', outcome: 'gave-up', attempts: 4, sample: 'ECONNRESET', stage: 'network' }]);
});

test('episode: a retryable network error that recovers reports recovered with the code', async () => {
  const { c, episodes } = watched([new HttpNetworkError('x', 'ETIMEDOUT', true), res(200)]);
  await c.request(GET);
  assert.deepEqual(episodes, [{ topic: 'transient', outcome: 'recovered', attempts: 2, sample: 'ETIMEDOUT' }]);
});

test('episode: a non-retryable TLS error gives gave-up at the first attempt, stage "network-fatal"', async () => {
  const { c, episodes, t } = watched([new HttpNetworkError('cert', 'CERT_HAS_EXPIRED', false)]);
  await assert.rejects(c.request(GET), HttpNetworkError);
  assert.equal(t.sent.length, 1);
  assert.deepEqual(episodes, [{ topic: 'transient', outcome: 'gave-up', attempts: 1, sample: 'CERT_HAS_EXPIRED', stage: 'network-fatal' }]);
});

test('episode: a long rate limit is thrown and reported as rate_limit gave-up', async () => {
  const { c, episodes } = watched([res(429, '{"message":"slow down"}', { 'retry-after': '120' })]);
  await assert.rejects(c.request(GET), RateLimitError);
  assert.deepEqual(episodes, [{ topic: 'rate_limit', outcome: 'gave-up', attempts: 1, sample: 'HTTP 429', stage: 'rate-limit' }]);
});

test('episode: a short rate limit waited out and then answered reports rate_limit recovered', async () => {
  const { c, episodes } = watched([res(429, '{}', { 'retry-after': '1' }), res(200)]);
  await c.request(GET);
  assert.deepEqual(episodes, [{ topic: 'rate_limit', outcome: 'recovered', attempts: 2, sample: 'HTTP 429' }]);
});

test('episode: a clean first-try 200 reports nothing, and so does a plain 404', async () => {
  const a = watched([res(200)]);
  await a.c.request(GET);
  assert.deepEqual(a.episodes, []);
  const b = watched([res(404, '{"message":"Not Found"}')]);
  await b.c.request(GET);
  assert.deepEqual(b.episodes, []);
});

test('episode: a throwing onEpisode does not change the result, the thrown error or the status', async () => {
  const boom = (): never => {
    throw new Error('reporter broke');
  };
  const ok = client([res(502), res(200)], { onEpisode: boom });
  assert.equal((await ok.c.request(GET)).status, 200);
  const gone = client([new HttpNetworkError('cert', 'CERT_HAS_EXPIRED', false)], { onEpisode: boom });
  await assert.rejects(gone.c.request(GET), HttpNetworkError);
  const limited = client([res(429, '{}', { 'retry-after': '120' })], { onEpisode: boom });
  await assert.rejects(limited.c.request(GET), RateLimitError);
});

test('episode: the sample is a status or error-code word, never the response text, the url or the host', async () => {
  const { c, episodes } = watched([res(502, 'secret-body ghe.example.test ghp_ABCDEF1234567890'), res(200)]);
  await c.request({ ...GET, headers: { authorization: 'Bearer ghp_TOPSECRET123456' } });
  assert.doesNotMatch(JSON.stringify(episodes), /secret|ghe\.example|ghp_|Bearer/i);
});

const paced = (answers: (r: HttpRequest, n: number) => HttpResponse | Promise<HttpResponse>) => {
  let t = 1_000_000;
  const waits: { at: number; fn: () => void }[] = [];
  const p = new Pace({ rules: () => ({ atOnce: 2, perMinute: 1_000, writeGapMs: 0 }), now: () => t, random: () => 0, after: (ms, fn) => { const x = { at: t + ms, fn }; waits.push(x); return () => void (waits.includes(x) && waits.splice(waits.indexOf(x), 1)); } });
  const sent: string[] = [];
  const transport: HttpTransport = { send: async (r) => (sent.push(r.url), answers(r, sent.length)) };
  const make = (): HttpClient => new HttpClient({ transport, pace: { pace: p, service: 'jira' }, now: () => t, sleep: async () => undefined });
  const pass = async (ms: number): Promise<void> => {
    await new Promise((r) => setImmediate(r));
    t += ms;
    for (const x of waits.splice(0).filter((y) => y.at <= t || (waits.push(y), false))) x.fn();
    await new Promise((r) => setImmediate(r));
  };
  return { make, sent, pass, p };
};
const LIMITED = (after = '60'): HttpResponse => ({ status: 429, headers: { 'retry-after': after }, text: '' });

test('A 429 holds every client of the service; nothing is sent until it passes; another host is not held', async () => {
  const w = paced((r, n) => (n === 1 ? LIMITED() : res(200)));
  const [a, b] = [w.make(), w.make()];
  const at = (u: string): HttpRequest => ({ method: 'GET', url: `https://${u}` });
  await assert.rejects(a.request(at('jira.example.test/a')), RateLimitError);
  await assert.rejects(b.request(at('jira.example.test/b')), /asked J\.O\.B\.S to slow down\. It can be asked again at/);
  assert.equal(w.sent.length, 1);
  assert.equal((await b.request(at('other.example.test/x'))).status, 200);
  await w.pass(61_000);
  assert.equal((await b.request(at('jira.example.test/c'))).status, 200);
});

test('In the background a limit is waited out, as often as it comes, by a write too; it is no failure', async () => {
  const w = paced((_r, n) => (n <= 5 ? LIMITED('3600') : res(200)));
  const got = background({ what: 'ABC-1' }, () => w.make().request({ method: 'POST', url: 'https://jira.example.test/comment', body: '{}', retries: 0 }));
  for (let i = 0; i < 5; i++) await w.pass(3_601_000);
  assert.equal((await got).status, 200);
  assert.equal(w.sent.length, 6);
});

test('The same question asked twice at once is sent once; a write never is shared', async () => {
  const w = paced(async () => (await new Promise((r) => setTimeout(r, 2)), res(200)));
  const c = w.make();
  await Promise.all([c.request({ method: 'GET', url: 'https://j.test/a' }), c.request({ method: 'GET', url: 'https://j.test/a' }), c.request({ method: 'GET', url: 'https://j.test/b' })]);
  assert.equal(w.sent.length, 2);
  await Promise.all([1, 2].map(() => c.request({ method: 'POST', url: 'https://j.test/a', body: '{}' })));
  assert.equal(w.sent.length, 4);
  await c.request({ method: 'GET', url: 'https://j.test/a' });
  assert.equal(w.sent.length, 5, 'asked later, it is asked again');
});

test('What each service says about its allowance is read, and a question sent by POST is a read', () => {
  const at = (headers: Record<string, string>, status = 200) => seenIn({ status, headers, text: '' }, 1_000);
  assert.deepEqual(at({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '40', 'x-ratelimit-reset': '90' }), { limit: 5000, remaining: 40, resetAt: 90_000 });
  assert.deepEqual(at({ 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '7', 'x-ratelimit-interval-seconds': '2', 'x-ratelimit-fillrate': '10' }), { limit: 100, remaining: 7, refillPerMs: 0.005 });
  assert.deepEqual(at({ 'x-ratelimit-limit': '100', 'x-ratelimit-remaining': '7', 'x-ratelimit-reset': '1970-01-01T00:01:00Z' }), { limit: 100, remaining: 7, resetAt: 60_000 });
  assert.deepEqual(at({}), {});
  assert.deepEqual(at({ 'retry-after': 'Thu, 01 Jan 1970 00:00:31 GMT' }, 503), { limited: true, waitMs: 30_000 });
  const post = (url: string, body = '{}') => askOf('github', { method: 'POST', url, body });
  assert.deepEqual(post('https://api.github.com/graphql', '{"query":"query { x }"}'), { service: 'github', host: 'github.com', resource: 'graphql' });
  assert.equal(post('https://api.github.com/graphql', '{"query":"mutation M { x }"}').write, true);
  assert.equal(askOf('jira', { method: 'POST', url: 'https://j.test/rest/api/2/search', body: '{}' }).write, undefined);
  assert.equal(askOf('jira', { method: 'PUT', url: 'https://j.test/rest/api/2/issue/A-1', body: '{}' }).write, true);
});

test('A background read waits out a rate limit and asks again; another failure, or one past the budget, is thrown', async () => {
  let t = 0;
  const slept: number[] = [];
  const opts = { maxMs: 120_000, now: () => t, sleep: async (ms: number) => void (slept.push(ms), (t += ms)) };
  let calls = 0;
  const ok = await waitOutRateLimit(async () => (++calls < 3 ? Promise.reject(new RateLimitError('HTTP 429: Rate limit exceeded', undefined, 429)) : 'ticket'), opts);
  assert.equal(ok, 'ticket');
  assert.deepEqual(slept, [30_000, 30_000]);
  await assert.rejects(waitOutRateLimit(async () => Promise.reject(new Error('HTTP 404')), opts), /404/);
  t = 0;
  await assert.rejects(waitOutRateLimit(async () => Promise.reject(new Error('Could not read: HTTP 429')), { ...opts, maxMs: 40_000 }), /429/, 'past the budget');
});
