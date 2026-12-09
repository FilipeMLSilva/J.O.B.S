// Your own ServiceNow login (userLogin.ts) against the in-memory sign-in of fakeSnow.ts, through the real HTTP layer: the PKCE address,
// the pasted-back address (state, error, age), the code exchange, the token store, the refresh (on expiry and on a 401), and that your
// login is preferred to the OAuth client once it exists.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { SnowAuthError, SnowLoginNeeded, SnowTokenError } from './errors.js';
import { createSnowClient } from './factory.js';
import { FakeSnow, type FakeSnowSetup } from './fakeSnow.js';
import { authorizeUrlFor, codeFromRedirect, fileTokenStore, memoryTokenStore, pendingLoginFile, startLogin, type SnowTokenStore } from './userLogin.js';

const INC = 'a1'.repeat(16);
const REDIRECT = 'https://localhost/callback';

function make(setup: FakeSnowSetup = {}, opts: { store?: SnowTokenStore; redirect?: string; secretEnv?: string; tokenUrl?: string; userTokenKind?: string } = {}) {
  const fake = new FakeSnow({ tables: { incident: [{ sys_id: INC, number: 'INC0012345', short_description: 'Printer on fire', active: 'true' }] }, ...setup });
  let clock = 5_000_000;
  const store = opts.store ?? memoryTokenStore();
  const snow = createSnowClient({
    env: opts.secretEnv ? { JOBS_SERVICENOW_CLIENT_SECRET: opts.secretEnv } : {},
    url: () => fake.origin,
    clientId: () => 'client-1',
    redirectUri: () => ('redirect' in opts ? opts.redirect : REDIRECT),
    ...(opts.tokenUrl ? { tokenUrl: () => opts.tokenUrl } : {}),
    ...(opts.userTokenKind ? { userTokenKind: () => opts.userTokenKind } : {}),
    tokenStore: store,
    transport: fake,
    sleep: async () => undefined,
    now: () => clock,
  });
  const login = async (deny = false) => {
    const { url, pending } = snow.login.start();
    return snow.login.finish(pending, fake.authorize(url, { deny }));
  };
  return { fake, snow, store, login, tick: (ms: number) => (clock += ms) };
}

test('the sign-in address comes from the token address: company-SSO-style access_token -> authorize, ServiceNow oauth_token.do -> oauth_auth.do', () => {
  assert.equal(authorizeUrlFor('https://sso.example.test/auth/oauth2/realms/root/realms/alpha/access_token'), 'https://sso.example.test/auth/oauth2/realms/root/realms/alpha/authorize');
  assert.equal(authorizeUrlFor('https://x.service-now.test/oauth_token.do'), 'https://x.service-now.test/oauth_auth.do');
  assert.equal(authorizeUrlFor('https://elsewhere.test/token'), undefined);
});

test('start: a PKCE S256 code request with state, the client, the redirect and openid by default; the verifier stays local', () => {
  const { url, pending } = startLogin({ clientId: 'client-1', tokenUrl: 'https://x.service-now.test/oauth_token.do', redirectUri: REDIRECT }, 1);
  const u = new URL(url);
  assert.equal(`${u.origin}${u.pathname}`, 'https://x.service-now.test/oauth_auth.do');
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('scope'), 'openid');
  assert.equal(u.searchParams.get('state'), pending.state);
  assert.ok(!url.includes(pending.verifier), 'the verifier never leaves');
  const noRedirect = startLogin({ clientId: 'client-1', tokenUrl: 'https://x.service-now.test/oauth_token.do' }, 1);
  assert.equal(new URL(noRedirect.url).searchParams.get('redirect_uri'), null, 'no redirect address: the registered one is used');
  assert.equal(noRedirect.pending.redirectUri, '');
  assert.throws(() => startLogin({ tokenUrl: 'https://x.service-now.test/oauth_token.do', redirectUri: REDIRECT }, 1), /client id/);
});

test('the pasted address: a wrong state, an error from the sign-in, a missing code or an old login are refused', () => {
  const { pending } = startLogin({ clientId: 'c', tokenUrl: 'https://x.service-now.test/oauth_token.do', redirectUri: REDIRECT }, 1000);
  assert.equal(codeFromRedirect(`${REDIRECT}?code=abc&state=${pending.state}`, pending, 2000), 'abc');
  assert.throws(() => codeFromRedirect(`${REDIRECT}?code=abc&state=other`, pending, 2000), /state differs/);
  assert.throws(() => codeFromRedirect(`${REDIRECT}?error=access_denied&state=${pending.state}`, pending, 2000), /refused the login: access_denied/);
  assert.throws(() => codeFromRedirect(`${REDIRECT}?state=${pending.state}`, pending, 2000), /no code/);
  assert.throws(() => codeFromRedirect('not an address', pending, 2000), /whole address/);
  assert.throws(() => codeFromRedirect(`${REDIRECT}?code=abc&state=${pending.state}`, pending, 1000 + 11 * 60_000), /10 minutes/);
});

test('login: the code and the verifier buy the tokens; API calls then carry your token, not the client\'s', async () => {
  const { fake, snow, store, login } = make();
  const status = await login();
  assert.deepEqual({ loggedIn: status.loggedIn, who: status.who, refreshable: status.refreshable }, { loggedIn: true, who: 'alice.example', refreshable: true });
  assert.equal((await store.get())?.accessToken, 'user-token-2');
  assert.equal((await snow.find('INC0012345')).record.number?.value, 'INC0012345');
  assert.equal(fake.mints, 0, 'no client-credentials token was asked for');
  assert.match(await snow.signIn(), /^your own login \(valid until \d\d:\d\d UTC\)$/);
  const exchange = fake.requests.find((r) => (r.body as Record<string, string> | undefined)?.grant_type === 'authorization_code')!;
  assert.equal((exchange.body as Record<string, string>).client_secret, undefined, 'a public client sends no secret');
});

test('login: a confidential client sends its secret with the code; a denied sign-in stores nothing', async () => {
  const conf = make({ publicClient: false }, { secretEnv: 'secret-1' });
  await conf.login();
  assert.ok(await conf.store.get());
  const denied = make();
  await assert.rejects(denied.login(true), /access_denied/);
  assert.equal(await denied.store.get(), undefined);
});

test('a code works once, and a wrong verifier is refused by the server', async () => {
  const { fake, snow } = make();
  const a = snow.login.start();
  const back = fake.authorize(a.url);
  await snow.login.finish(a.pending, back);
  await assert.rejects(snow.login.finish(a.pending, back), (e: unknown) => e instanceof SnowTokenError && /invalid_grant/.test(e.message));
  const b = snow.login.start();
  const backB = fake.authorize(b.url);
  await assert.rejects(snow.login.finish({ ...b.pending, verifier: 'x'.repeat(43) }, backB), /PKCE verification failed/);
});

test('refresh: an expired login is refreshed with its refresh token and stored; a 401 refreshes once', async () => {
  const { fake, snow, store, login, tick } = make({ expiresIn: 600 });
  await login();
  tick(560_000);
  await snow.ping();
  assert.equal((await store.get())?.accessToken, 'user-token-3');
  fake.revokeAll();
  await snow.ping();
  assert.equal((await store.get())?.accessToken, 'user-token-4');
});

test('no refresh token: an expired login asks for a new login; a refused refresh clears the stored login', async () => {
  const none = make({ refreshTokens: false, expiresIn: 600 });
  await none.login();
  none.tick(600_000);
  await assert.rejects(none.snow.ping(), (e: unknown) => e instanceof SnowLoginNeeded && e.why === 'expired');
  const refused = make({ expiresIn: 600 });
  await refused.login();
  const t = await refused.store.get();
  await refused.store.set({ ...t!, refreshToken: 'not-a-refresh-token', expiresAt: 0 });
  await assert.rejects(refused.snow.ping(), (e: unknown) => e instanceof SnowLoginNeeded && e.why === 'refused');
  assert.equal(await refused.store.get(), undefined);
});

test('userToken id sends the ID token instead of the access token', async () => {
  const { fake, login, snow } = make({}, { userTokenKind: 'id' });
  await login();
  // The fake only accepts access tokens: the ID token is refused even after a refresh, which proves it was the one sent.
  await assert.rejects(snow.ping(), (e: unknown) => e instanceof SnowAuthError && e.source === 'user' && /may not accept tokens from this sign-in/.test(e.message));
  const sent = fake.requests.filter((r) => r.path === '/api/now/table/incident');
  assert.equal(sent.length, 2, 'one try, one after the refresh');
});

test('login without a redirect address: the sign-in uses the registered one and the exchange names none', async () => {
  const { fake, login } = make({}, { redirect: undefined });
  await login();
  const exchange = fake.requests.find((r) => (r.body as Record<string, string> | undefined)?.grant_type === 'authorization_code')!;
  assert.equal((exchange.body as Record<string, string>).redirect_uri, undefined);
});

test('logout clears the login, and the client credentials are used again', async () => {
  const { fake, snow, login } = make({}, { secretEnv: 'secret-1' });
  await login();
  assert.equal(await snow.login.logout(), true);
  assert.deepEqual(await snow.login.status(), { loggedIn: false });
  await snow.ping();
  assert.equal(fake.mints, 1);
});

test('the terminal store: a private file (0600 in a 0700 folder), the pending login beside it', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-store-')), 'cache');
  const file = path.join(dir, 'servicenow-token.json');
  const store = fileTokenStore(file);
  assert.equal(await store.get(), undefined);
  await store.set({ accessToken: 'a', expiresAt: 1, tokenUrl: 'https://t.example.test', clientId: 'c' });
  // POSIX permission bits do not exist on Windows (the files are in the person's profile there).
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // POSIX permission bits do not exist on Windows (the files are in the person's profile there).
  if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal((await store.get())?.accessToken, 'a');
  await store.clear();
  assert.equal(await store.get(), undefined);
  const pf = path.join(dir, 'servicenow-login.json');
  pendingLoginFile.write(pf, { state: 's', verifier: 'v', redirectUri: REDIRECT, tokenUrl: 'https://t.example.test', clientId: 'c', createdAt: 1 });
  assert.equal(pendingLoginFile.read(pf)?.state, 's');
  // POSIX permission bits do not exist on Windows (the files are in the person's profile there).
  if (process.platform !== 'win32') assert.equal(fs.statSync(pf).mode & 0o777, 0o600);
});
