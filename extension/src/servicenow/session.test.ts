// Your browser session (session.ts) as a ServiceNow credential, against the in-memory instance of fakeSnow.ts through the real HTTP layer:
// parsing a DevTools "Copy as cURL", the cookie cleaning, the file store, that the session's Cookie and X-UserToken go on every call, the
// precedence (a session is preferred to the client credentials), and that an expired session is cleared and asks you to capture a fresh one.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { SnowAuthError } from './errors.js';
import { createSnowClient } from './factory.js';
import { FakeSnow } from './fakeSnow.js';
import { cleanCookie, fileSessionStore, memorySessionStore, mergeSetCookie, parseCurlSession, type SnowSession } from './session.js';

const INC = 'a1'.repeat(16);
const COOKIE = 'JSESSIONID=ABC123; glide_user_route=glide.de1; BIGipServerpool=42.1.0000';
const G_CK = 'f6b7c8d9e0a1b2c3d4e5';

function make(session: SnowSession | undefined, opts: { needsToken?: boolean; secretEnv?: string } = {}) {
  const fake = new FakeSnow({
    tables: { incident: [{ sys_id: INC, number: 'INC0012345', short_description: 'Printer on fire', active: 'true' }] },
    sessionCookie: COOKIE,
    sessionToken: G_CK,
    ...(opts.needsToken ? { sessionNeedsToken: true } : {}),
  });
  const store = memorySessionStore(session);
  const snow = createSnowClient({
    env: opts.secretEnv ? { JOBS_SERVICENOW_CLIENT_SECRET: opts.secretEnv } : {},
    url: () => fake.origin,
    clientId: () => 'client-1',
    sessionStore: store,
    transport: fake,
    sleep: async () => undefined,
  });
  return { fake, snow, store };
}

test('parseCurlSession reads the Cookie and X-UserToken from a DevTools bash cURL, and the instance URL', () => {
  const curl = [
    `curl 'https://acme.service-now.test/api/now/table/incident?sysparm_limit=1' \\`,
    `  -H 'accept: application/json' \\`,
    `  -H 'X-UserToken: ${G_CK}' \\`,
    `  -H 'Cookie: ${COOKIE}'`,
  ].join('\n');
  const p = parseCurlSession(curl);
  assert.equal(p.cookie, COOKIE);
  assert.equal(p.userToken, G_CK);
  assert.equal(p.url, 'https://acme.service-now.test/api/now/table/incident?sysparm_limit=1');
});

test('parseCurlSession also reads `-b` cookies and a Windows (^) cURL, and refuses a paste with no cookie', () => {
  assert.equal(parseCurlSession(`curl https://x.service-now.test -b "${COOKIE}"`).cookie, COOKIE);
  assert.equal(parseCurlSession(`curl ^\n "https://x.example.test" ^\n -H "Cookie: ${COOKIE}" ^\n -H "X-UserToken: ${G_CK}"`).userToken, G_CK);
  assert.throws(() => parseCurlSession('curl https://x.example.test -H "accept: application/json"'), /No Cookie/);
});

test("parseCurlSession reads Chrome's $'...' quoting, and a page-load cURL without cookies is refused", () => {
  const dollar = `curl --url $'https://x.service-now.test/now/nav/ui/classic/params/target/incident_list.do%3Fa\\u0021' \\\n  -H $'X-UserToken: ${G_CK}' \\\n  -b $'${COOKIE}'`;
  const p = parseCurlSession(dollar);
  assert.equal(p.cookie, COOKIE);
  assert.equal(p.userToken, G_CK);
  const pageLoad = `curl --url $'https://x.service-now.test/now/nav/ui/classic/params/target/incident_list.do' \\\n  -H 'Upgrade-Insecure-Requests: 1' \\\n  -H 'sec-ch-ua-mobile: ?0'`;
  assert.throws(() => parseCurlSession(pageLoad), /No Cookie/);
});

test('cleanCookie keeps real name=value pairs and drops noise', () => {
  assert.equal(cleanCookie('JSESSIONID=abc; ; nonsense; glide_user_route=x'), 'JSESSIONID=abc; glide_user_route=x');
});

test('a session is sent as its Cookie and X-UserToken on every call, and is preferred to the client credentials', async () => {
  const { fake, snow } = make({ cookie: COOKIE, userToken: G_CK, capturedAt: 1 }, { needsToken: true, secretEnv: 'secret-1' });
  assert.equal((await snow.find('INC0012345')).record.number?.value, 'INC0012345');
  assert.equal(fake.mints, 0, 'the client credentials were not used');
  const call = fake.requests.find((r) => r.path === '/api/now/table/incident')!;
  assert.equal(call.auth, 'session');
  assert.equal(call.userToken, G_CK);
  assert.match(await snow.signIn(), /your browser session/);
});

test('a session without the X-UserToken still reads when the instance does not insist on it', async () => {
  const { snow } = make({ cookie: COOKIE, capturedAt: 1 }, { needsToken: false });
  assert.equal(await snow.ping(), 1);
});

test('a session the instance refuses (expired, or no token where one is needed) is cleared and asks for a fresh one', async () => {
  const { snow, store } = make({ cookie: COOKIE, capturedAt: 1 }, { needsToken: true });
  await assert.rejects(snow.ping(), (e: unknown) => e instanceof SnowAuthError && e.source === 'session' && /capture a fresh session/.test(e.message));
  assert.equal(await store.get(), undefined, 'the dead session was cleared');
});

test('an expired session is cleared: later an OAuth client takes over', async () => {
  const { fake, snow, store } = make({ cookie: COOKIE, userToken: G_CK, capturedAt: 1 }, { needsToken: true, secretEnv: 'secret-1' });
  fake.revokeAll();
  // The session is dead; the client credentials are not tried in the same call (a session 401 is final), so this first call fails...
  await assert.rejects(snow.ping(), SnowAuthError);
  assert.equal(await store.get(), undefined);
  // ...and the next call, with no session left, signs in as the client.
  assert.equal(await snow.ping(), 1);
  assert.equal(fake.mints, 1);
});

test('the terminal session file is private (0600 in a 0700 folder)', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-sess-')), 'cache');
  const file = path.join(dir, 'servicenow-session.json');
  const store = fileSessionStore(file);
  assert.equal(await store.get(), undefined);
  await store.set({ cookie: COOKIE, userToken: G_CK, host: 'x.service-now.test', capturedAt: 1 });
  // POSIX permission bits do not exist on Windows (the files are in the person's profile there).
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // POSIX permission bits do not exist on Windows (the files are in the person's profile there).
  if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal((await store.get())?.userToken, G_CK);
  await store.clear();
  assert.equal(await store.get(), undefined);
});

test('Set-Cookie lines update the session as a browser would: renewed, added and expired cookies; nothing changed is undefined', () => {
  const now = Date.parse('2026-12-02T09:00:00Z');
  const next = mergeSetCookie(COOKIE, ['JSESSIONID=NEW9; Path=/; HttpOnly; Secure', 'glide_session_store=S1; Expires=Thu, 31 Dec 2099 23:59:59 GMT; Path=/', 'BIGipServerpool=; Max-Age=0'].join('\n'), now);
  assert.equal(next, 'JSESSIONID=NEW9; glide_user_route=glide.de1; glide_session_store=S1');
  assert.equal(mergeSetCookie(COOKIE, 'glide_user_route=glide.de1; Path=/', now), undefined, 'the same value: nothing to store');
  assert.equal(mergeSetCookie(COOKIE, 'glide_user_route=x; Expires=Thu, 01 Jan 2020 00:00:00 GMT', now), 'JSESSIONID=ABC123; BIGipServerpool=42.1.0000', 'expired in the past: dropped');
  assert.equal(mergeSetCookie(COOKIE, 'not a cookie\n=x', now), undefined);
});

test('A good answer that renews session cookies is kept for the next call; a refused or HTML answer is never absorbed', async () => {
  const fake = new FakeSnow({ tables: { incident: [{ sys_id: INC, number: 'INC0012345', active: 'true' }] }, sessionCookie: COOKIE, sessionToken: G_CK });
  const store = memorySessionStore({ cookie: COOKIE, userToken: G_CK, capturedAt: 1 });
  let setCookie = 'BIGipServerpool=42.2.0000; Path=/; Secure';
  const transport = { send: async (req: Parameters<FakeSnow['send']>[0]) => {
    const res = await fake.send(req);
    return { ...res, headers: { ...res.headers, 'set-cookie': setCookie } };
  } };
  const snow = createSnowClient({ env: {}, url: () => fake.origin, sessionStore: store, transport, sleep: async () => undefined });
  assert.equal(await snow.ping(), 1);
  assert.equal((await store.get())?.cookie, 'JSESSIONID=ABC123; glide_user_route=glide.de1; BIGipServerpool=42.2.0000');
  fake.revokeAll();
  setCookie = 'JSESSIONID=ANON; Path=/';
  await assert.rejects(snow.ping());
  assert.notEqual((await store.get())?.cookie, 'JSESSIONID=ANON; glide_user_route=glide.de1; BIGipServerpool=42.2.0000', 'a refused answer\'s cookies are not taken');
});

test('Responses that renew different cookies together are merged one after the other: no renewed cookie is put back to its old value', async () => {
  const { SnowAuth } = await import('./auth.js');
  let value: SnowSession = { cookie: 'A=1; B=1', host: 'x.service-now.test', capturedAt: 1 };
  // a slow store: a read-modify-write with no turn would lose one of the two renewals
  const sessions = {
    get: async () => (await new Promise((r) => setTimeout(r, 5)), value),
    set: async (v: SnowSession) => (await new Promise((r) => setTimeout(r, 5)), void (value = v)),
    clear: async () => undefined,
  };
  const auth = new SnowAuth({ http: {} as never, baseUrl: () => 'https://x.service-now.test', sessions, now: () => Date.parse('2026-12-02T09:00:00Z') });
  await Promise.all([auth.absorbCookies('A=2; Path=/'), auth.absorbCookies('B=2; Path=/'), auth.absorbCookies('C=9; Path=/')]);
  assert.deepEqual(value.cookie.split('; ').sort(), ['A=2', 'B=2', 'C=9']);
});

test('A session refused right after its sign-in opens nothing again by itself; a late refusal of the old one leaves the new one alone', async () => {
  const { SnowAuth } = await import('./auth.js');
  let now = Date.parse('2026-12-02T09:00:00Z');
  let stored: { cookie: string; capturedAt: number } | undefined = { cookie: 'OLD', capturedAt: 1 };
  const did: string[] = [];
  const auth = new SnowAuth({
    http: {} as never, baseUrl: () => 'https://x.service-now.test', now: () => now,
    sessions: { get: async () => stored, set: async (s: { cookie: string; capturedAt: number }) => void (stored = s), clear: async () => void (stored = undefined) } as never,
    renewSession: async () => (did.push('tab'), { cookie: `NEW${did.length}`, capturedAt: now }) as never,
    renewRefused: () => void did.push('wait'),
  });
  const old = await auth.authorize();
  const alsoOld = await auth.authorize();
  assert.equal(await auth.invalidate(old), true);
  assert.equal(await auth.invalidate(alsoOld), true, 'sent before the renewal: tried again with the new session');
  assert.equal(stored?.cookie, 'NEW1');
  assert.deepEqual(did, ['tab']);
  assert.equal(await auth.invalidate(await auth.authorize()), false);
  assert.deepEqual(did, ['tab', 'wait']);
  stored = { cookie: 'NEW1', capturedAt: now };
  now += 8 * 3_600_000;
  assert.equal(await auth.invalidate(await auth.authorize()), true, 'a session that held for hours and ended is renewed');
  assert.deepEqual(did, ['tab', 'wait', 'tab']);
});
