// The developer portal's budget, read against a FAKE portal (an in-process transport, and a loopback HTTP server for the real fetch).
// The token store is boot-stamped; a refresh happens BEFORE expiry and once on a 401; a refused refresh is signed out (never a window); every
// failure reaches the failure channel once; no token reaches a report, a trace or a setting; nothing of a company is built in.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { SecretsRW } from '../servicenow/secretStores.js';
import { PortalClient, SKEW_MS, makePortalTransport, nodeTransport, parseBudget, secretPortalStore, type PortalSettings, type PortalTokens, type PortalTokenStore, type PortalTransport } from './portal.js';

const NOW = 1_800_000_000_000;
const SETTINGS: PortalSettings = { origin: 'https://portal.example.test', budgetPath: '/api/budget', tokenUrl: 'https://sso.example.test/token', clientId: 'cid', loginPath: '/' };
const BODY = { budgetLimit: 150, consumedAmount: 108.8, remainingAmount: 41.2, resetDate: '2026-12-01' };

function memStore(t?: PortalTokens): PortalTokenStore & { cleared: number; value?: PortalTokens } {
  const s = {
    value: t,
    cleared: 0,
    get: async () => s.value,
    set: async (v: PortalTokens) => void (s.value = v),
    clear: async () => void ((s.value = undefined), s.cleared++),
  };
  return s;
}

/** A fake portal: the budget API takes the one access token it knows; the token endpoint answers a refresh. */
function fakePortal(o: { accepts?: string; refreshOk?: boolean; body?: unknown; budgetStatus?: number } = {}) {
  const calls: { url: string; auth?: string; body?: string }[] = [];
  let accepts = o.accepts ?? 'AT1';
  const transport: PortalTransport = async (url, init) => {
    calls.push({ url, ...(init.headers.authorization ? { auth: init.headers.authorization } : {}), ...(init.body ? { body: init.body } : {}) });
    if (url === SETTINGS.tokenUrl) {
      if (o.refreshOk === false) return { status: 400, json: async () => ({ error: 'invalid_grant' }) };
      accepts = 'AT-REFRESHED';
      return { status: 200, json: async () => ({ access_token: 'AT-REFRESHED', expires_in: 3599 }) };
    }
    if (o.budgetStatus && o.budgetStatus !== 200) return { status: o.budgetStatus, json: async () => ({}) };
    if (init.headers.authorization !== `Bearer ${accepts}`) return { status: 401, json: async () => ({}) };
    return { status: 200, json: async () => o.body ?? BODY };
  };
  return { transport, calls };
}

function client(store: PortalTokenStore, transport: PortalTransport, over: Partial<PortalSettings> = {}) {
  const reports: string[] = [];
  const traces: string[] = [];
  const c = new PortalClient({ settings: () => ({ ...SETTINGS, ...over }), store, transport, now: () => NOW, report: (r, m) => reports.push(`${r}: ${m}`), trace: (l) => traces.push(l) });
  return { c, reports, traces };
}

test('a read returns limit, consumed, remaining and the reset date in $, with the access token as a bearer', async () => {
  const p = fakePortal();
  const { c } = client(memStore({ accessToken: 'AT1', refreshToken: 'RT1', expiresAt: NOW + 3_600_000 }), p.transport);
  const r = await c.read();
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.budget, { limit: 150, consumed: 108.8, remaining: 41.2, resetAt: '2026-12-01', fetchedAt: NOW });
  assert.equal(p.calls[0]!.url, 'https://portal.example.test/api/budget');
  assert.equal(p.calls[0]!.auth, 'Bearer AT1');
});

test('a token inside the skew window is refreshed BEFORE the read (the refresh grant, public client, no secret)', async () => {
  const p = fakePortal({ accepts: 'AT-REFRESHED' });
  const store = memStore({ accessToken: 'AT1', refreshToken: 'RT1', expiresAt: NOW + SKEW_MS - 1000 });
  const { c } = client(store, p.transport);
  assert.equal((await c.read()).ok, true);
  assert.equal(p.calls[0]!.url, SETTINGS.tokenUrl, 'the refresh came first');
  assert.match(p.calls[0]!.body ?? '', /grant_type=refresh_token/);
  assert.match(p.calls[0]!.body ?? '', /client_id=cid/);
  assert.ok(!(p.calls[0]!.body ?? '').includes('secret'));
  assert.equal(p.calls[1]!.auth, 'Bearer AT-REFRESHED');
  assert.equal(store.value?.accessToken, 'AT-REFRESHED');
  assert.equal(store.value?.refreshToken, 'RT1', 'the refresh token is kept (not rotated)');
});

test('a token still outside the skew window is NOT refreshed', async () => {
  const p = fakePortal();
  const { c } = client(memStore({ accessToken: 'AT1', refreshToken: 'RT1', expiresAt: NOW + SKEW_MS + 60_000 }), p.transport);
  await c.read();
  assert.equal(p.calls.filter((x) => x.url === SETTINGS.tokenUrl).length, 0);
});

test('a 401 refreshes once and retries', async () => {
  const p = fakePortal({ accepts: 'OTHER' });
  const { c } = client(memStore({ accessToken: 'AT1', refreshToken: 'RT1', expiresAt: NOW + 3_600_000 }), p.transport);
  const r = await c.read();
  assert.equal(r.ok, true);
  assert.deepEqual(p.calls.map((x) => (x.url === SETTINGS.tokenUrl ? 'refresh' : 'budget')), ['budget', 'refresh', 'budget']);
});

test('a refused refresh is signed out: the store is cleared, the failure is reported once, and no window is involved', async () => {
  const p = fakePortal({ accepts: 'OTHER', refreshOk: false });
  const store = memStore({ accessToken: 'AT1', refreshToken: 'RT1', expiresAt: NOW + 3_600_000 });
  const { c, reports } = client(store, p.transport);
  const r = await c.read();
  assert.deepEqual(r.ok ? 'ok' : r.reason, 'signed-out');
  assert.equal(store.cleared, 1);
  await c.read(); // nothing stored now
  assert.equal(reports.length, 1, 'told once per reason, not on every poll');
  assert.match(reports[0]!, /^signed-out:/);
});

test('a refresh refused BEFORE the read (the token is about to expire) is signed out too: the store is cleared and nothing is read', async () => {
  const p = fakePortal({ refreshOk: false });
  const store = memStore({ accessToken: 'AT1', refreshToken: 'RT1', expiresAt: NOW + 1000 });
  const { c, reports } = client(store, p.transport);
  const r = await c.read();
  assert.deepEqual(r.ok ? 'ok' : r.reason, 'signed-out');
  assert.equal(store.cleared, 1);
  assert.equal(p.calls.filter((x) => x.url !== SETTINGS.tokenUrl).length, 0, 'the budget was never asked with a dead token');
  assert.equal(reports.length, 1);
});

test('failures are never quiet: unconfigured, unreachable, refused, unreadable each reach the failure channel', async () => {
  const tok = { accessToken: 'AT1', refreshToken: 'RT1', expiresAt: NOW + 3_600_000 };
  const a = client(memStore(tok), fakePortal().transport, { origin: '' });
  assert.equal((await a.c.read()).ok, false);
  assert.match(a.reports[0]!, /^unconfigured:.*jobs\.budget\.portal\.url/);
  const b = client(memStore(tok), async () => {
    throw new TypeError('fetch failed');
  });
  const rb = await b.c.read();
  assert.equal(!rb.ok && rb.reason, 'unreachable');
  assert.equal(b.reports.length, 1);
  const c2 = client(memStore(tok), fakePortal({ budgetStatus: 503 }).transport);
  await c2.c.read();
  assert.ok(c2.reports[0]!.startsWith('refused:'));
  const d = client(memStore(tok), fakePortal({ body: { hello: 1 } }).transport);
  const rd = await d.c.read();
  assert.equal(!rd.ok && rd.reason, 'unreadable');
  assert.equal(d.reports.length, 1);
});

test('no token reaches a report, a trace or a message', async () => {
  const tok = { accessToken: 'SECRET-ACCESS-9f3', refreshToken: 'SECRET-REFRESH-7a1', expiresAt: NOW + 3_600_000 };
  const boom: PortalTransport = async () => {
    throw new Error('boom SECRET-ACCESS-9f3');
  };
  for (const t of [fakePortal({ accepts: 'x', refreshOk: false }).transport, fakePortal({ budgetStatus: 500 }).transport, boom]) {
    const { c, reports, traces } = client(memStore({ ...tok }), t);
    const r = await c.read();
    const all = JSON.stringify([reports, traces, r]);
    assert.ok(!all.includes('SECRET-ACCESS') && !all.includes('SECRET-REFRESH'), all);
  }
});

test('parseBudget: remaining is derived when the portal omits it; numbers as strings are read; no figures is undefined', () => {
  assert.equal(parseBudget({ budgetLimit: '100', consumedAmount: 30 }, 1)?.remaining, 70);
  assert.equal(parseBudget({ budgetLimit: 100, remainingAmount: 25 }, 1)?.consumed, 75);
  assert.equal(parseBudget({ nope: 1 }, 1), undefined);
  assert.equal(parseBudget('x', 1), undefined);
  assert.equal(parseBudget({ budgetLimit: 100, remainingAmount: 25, nextResetDate: '2026-12-01' }, 1)?.resetAt, '2026-12-01');
});

test('the boot-stamped store: kept in SecretStorage, a token from another boot is discarded AND deleted', async () => {
  const kv = new Map<string, string>();
  const secrets: SecretsRW = { get: async (k) => kv.get(k), store: async (k, v) => void kv.set(k, v), delete: async (k) => void kv.delete(k) };
  const tok = { accessToken: 'AT', refreshToken: 'RT', expiresAt: NOW };
  const day1 = secretPortalStore(secrets, () => 1_000_000);
  await day1.set(tok);
  assert.deepEqual(await day1.get(), tok);
  const sameBoot = secretPortalStore(secrets, () => 1_000_000 + 60_000);
  assert.deepEqual(await sameBoot.get(), tok);
  const restarted = secretPortalStore(secrets, () => 1_000_000 + 3_600_000);
  assert.equal(await restarted.get(), undefined);
  assert.equal(kv.size, 0, 'deleted');
});

test('the company portal is built in: every portal setting defaults to it; the budget endpoint is the data, not the page', () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { default?: string }> } } };
  const props = pkg.contributes.configuration.properties;
  // The address and the token endpoint default to empty (not configured); the rest stay built in.
  assert.equal(props['jobs.budget.portal.url']?.default, '');
  assert.equal(props['jobs.budget.portal.tokenUrl']?.default, '');
  for (const k of ['budgetPath', 'clientId', 'loginPath']) assert.ok((props[`jobs.budget.portal.${k}`]?.default ?? '').length > 0, k);
  const d = (k: string) => props[`jobs.budget.portal.${k}`]!.default!;
  assert.notEqual(d('budgetPath').split('?')[0], d('loginPath').split('?')[0], 'the data endpoint is not the page');
  assert.match(d('budgetPath'), /\/api\//);
});

test('the real transport against a loopback server: a bearer GET, and the refresh POST', async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d: Buffer) => (body += d.toString()));
    req.on('end', () => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''} ${body}`);
      res.setHeader('content-type', 'application/json');
      if (req.url === '/token') res.end(JSON.stringify({ access_token: 'NEW', expires_in: 3599 }));
      else if (req.headers.authorization === 'Bearer NEW') res.end(JSON.stringify(BODY));
      else res.writeHead(401).end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const store = memStore({ accessToken: 'OLD', refreshToken: 'RT', expiresAt: NOW + 3_600_000 });
    const c = new PortalClient({ settings: () => ({ ...SETTINGS, origin, tokenUrl: `${origin}/token` }), store, transport: nodeTransport, now: () => NOW });
    const r = await c.read();
    assert.equal(r.ok && r.budget.remaining, 41.2);
    assert.match(seen[0]!, /^GET \/api\/budget Bearer OLD/);
    assert.match(seen[1]!, /^POST \/token .*grant_type=refresh_token/);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ---- the silent re-sign-in (the portal's twin of ServiceNow's renewal) ------------------------------------------------

function clientWith(store: PortalTokenStore, transport: PortalTransport, reSignIn: () => Promise<PortalTokens | undefined>, clock: { t: number } = { t: NOW }) {
  const reports: string[] = [];
  const c = new PortalClient({ settings: () => SETTINGS, store, transport, now: () => clock.t, report: (r, m) => reports.push(`${r}: ${m}`), reSignIn });
  return { c, reports, clock };
}

test('M5d: a session that cannot be renewed is replaced by the stored sign-in: the read succeeds, the new tokens are stored, nothing is cleared, no failure is reported', async () => {
  const p = fakePortal({ refreshOk: false, accepts: 'AT-NEW' });
  const store = memStore({ accessToken: 'OLD', refreshToken: 'RT', expiresAt: NOW - 1 });
  let calls = 0;
  const { c, reports } = clientWith(store, p.transport, async () => (calls++, { accessToken: 'AT-NEW', refreshToken: 'RT2', expiresAt: NOW + 3_600_000 }));
  const r = await c.read();
  assert.equal(r.ok, true);
  assert.equal(calls, 1);
  assert.equal(store.value!.accessToken, 'AT-NEW');
  assert.equal(store.cleared, 0);
  assert.deepEqual(reports, []);
});

test('M5d: with no session at all (a restart discarded it) the stored sign-in brings it back; without a stored sign-in it is signed out exactly as before', async () => {
  const p = fakePortal({ accepts: 'AT-NEW' });
  const empty = memStore();
  const { c } = clientWith(empty, p.transport, async () => ({ accessToken: 'AT-NEW', expiresAt: NOW + 3_600_000 }));
  assert.equal((await c.read()).ok, true);
  const none = memStore();
  const bare = clientWith(none, p.transport, async () => undefined);
  const out = await bare.c.read();
  assert.equal(out.ok, false);
  assert.equal(!out.ok && out.reason, 'signed-out');
  const noDep = new PortalClient({ settings: () => SETTINGS, store: memStore(), transport: p.transport, now: () => NOW });
  assert.equal((await noDep.read()).ok, false, 'a host without the sign-in behaves as it did');
});

test('M5d: a good session never triggers the sign-in; 2.5.5: a failed one is not retried by itself (it waits for the person), and a working sign-in ends the wait', async () => {
  const p = fakePortal();
  let calls = 0;
  const good = clientWith(memStore({ accessToken: 'AT1', refreshToken: 'RT1', expiresAt: NOW + 3_600_000 }), p.transport, async () => (calls++, undefined));
  await good.c.read();
  assert.equal(calls, 0);
  const gone = clientWith(memStore(), p.transport, async () => (calls++, undefined));
  await gone.c.read();
  await gone.c.read();
  assert.equal(calls, 1, 'one attempt');
  gone.clock.t += 60 * 60_000;
  await gone.c.read();
  assert.equal(calls, 1, 'an hour later still none: every retry opened another tab and another "Allow?"');
  const store = memStore();
  const back = clientWith(store, p.transport, async () => (calls++, undefined));
  await back.c.read();
  await store.set({ accessToken: 'AT1', refreshToken: 'RT1', expiresAt: NOW + 3_600_000 });
  await back.c.read();
  await store.clear();
  await back.c.read();
  assert.equal(calls, 3, 'the person signed in meanwhile: the next time the session is gone, the sign-in is tried by itself again');
  const timed = new PortalClient({ settings: () => SETTINGS, store: memStore(), transport: p.transport, now: () => gone.clock.t, reSignIn: async () => (calls++, undefined), reSignInCooldownMs: 1000 });
  await timed.read();
  gone.clock.t += 1001;
  await timed.read();
  assert.equal(calls, 5, 'a host that sets a cooldown keeps retrying after it');
});

test('M5d: reads that arrive together share ONE sign-in (the key is asked for once), and a sign-in that throws is a failed one, never an exception', async () => {
  const p = fakePortal({ accepts: 'AT-NEW' });
  let calls = 0;
  let release!: (t: PortalTokens) => void;
  const gate = new Promise<PortalTokens>((r) => (release = r));
  const together = clientWith(memStore(), p.transport, async () => (calls++, gate));
  const both = Promise.all([together.c.read(), together.c.read()]);
  release({ accessToken: 'AT-NEW', expiresAt: NOW + 3_600_000 });
  const [a, b] = await both;
  assert.equal(calls, 1);
  assert.ok(a.ok && b.ok);
  const throwing = clientWith(memStore(), p.transport, async () => {
    throw new Error('the browser could not start');
  });
  const out = await throwing.c.read();
  assert.equal(out.ok, false);
});

// ---- the portal transport honours VS Code's http.proxy like every other J.O.B.S transport --------------------------------------

test('The portal transport sends plain HTTP through the http.proxy setting (absolute URI on the request line)', async () => {
  const seen: string[] = [];
  const proxy = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(BODY));
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const port = (proxy.address() as AddressInfo).port;
  try {
    const t = makePortalTransport({ proxySetting: () => `http://127.0.0.1:${port}` });
    const res = await t('http://portal.invalid/api/budget', { method: 'GET', headers: {} });
    assert.equal(res.status, 200);
    assert.deepEqual(seen, ['GET http://portal.invalid/api/budget']);
  } finally {
    await new Promise<void>((r) => proxy.close(() => r()));
  }
});

test('With no http.proxy setting the portal transport goes direct (the proxy is not used)', async () => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(String(req.url));
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const saved = { h: process.env.HTTP_PROXY, l: process.env.http_proxy, n: process.env.NO_PROXY };
  delete process.env.HTTP_PROXY;
  delete process.env.http_proxy;
  delete process.env.NO_PROXY;
  try {
    await makePortalTransport({ proxySetting: () => undefined })(`http://127.0.0.1:${port}/direct`, { method: 'GET', headers: {} });
    assert.deepEqual(seen, ['/direct']);
  } finally {
    if (saved.h !== undefined) process.env.HTTP_PROXY = saved.h;
    if (saved.l !== undefined) process.env.http_proxy = saved.l;
    if (saved.n !== undefined) process.env.NO_PROXY = saved.n;
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('A sign-in that worked and is refused again waits for the person: one sign-in, not one at every read', async () => {
  const p = fakePortal({ refreshOk: false, accepts: 'NEVER' });
  const store = memStore({ accessToken: 'OLD', refreshToken: 'RT', expiresAt: NOW + 3_600_000 });
  let calls = 0;
  const { c } = clientWith(store, p.transport, async () => (calls++, { accessToken: 'AT-NEW', refreshToken: 'RT2', expiresAt: NOW + 3_600_000 }));
  const r = await c.read();
  assert.equal(r.ok ? '' : r.reason, 'refused');
  for (let i = 0; i < 3; i++) await c.read();
  assert.equal(calls, 1);
  await store.set({ accessToken: 'MINE', refreshToken: 'RT3', expiresAt: NOW + 3_600_000 }); // the person signed in
  await c.read();
  assert.equal(calls, 2, 'after that it renews by itself again');
});
