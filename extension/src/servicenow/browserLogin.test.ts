// The J.O.B.S browser login (browserLogin.ts) with a fake browser that speaks the DevTools protocol over in-memory pipes: it waits for the
// sign-in, keeps only the instance's cookies, closes the window, tries a hidden window before a visible one, and renews a refused session
// for the client, never opening a window before you have used the browser login once. with VS Code's integrated browser (a fake
// EmbeddedSignIn that runs the capture code as VS Code does), the renewal and the sign-in go there and no window is started.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { test } from 'node:test';
import { wrapCapture, type EmbeddedSignIn, type SignInOutcome, type SignInTarget } from '../browser/embeddedSignIn.js';
import { BrowserLogin, browserLoginMode, captureSession, findBrowser, SIGNED_IN_PROBE, sessionFromCookieList, snowSignInTarget, type BrowserLauncher, type BrowserPipes } from './browserLogin.js';
import { SnowAuthError } from './errors.js';
import { createSnowClient } from './factory.js';
import { FakeSnow } from './fakeSnow.js';
import { memorySessionStore } from './session.js';

const ORIGIN = 'https://fake.service-now.test';
const G_CK = 'g_ck_fake';

interface FakeBrowserOpts {
  /** Polls until the visible window is signed in (Infinity: never). */
  signInAfter?: number;
  /** A hidden window is signed in at once (the company sign-in still holds), or never. */
  hiddenSignedIn?: boolean;
  cookie?: string;
}

/** One fake browser per launch; records the launches and whether each was closed. */
class FakeBrowsers implements BrowserLauncher {
  readonly launches: { args: string[]; closed: boolean }[] = [];
  /** The expressions evaluated in the page, with awaitPromise. */
  readonly evaluated: { expression: string; awaitPromise: boolean }[] = [];
  constructor(private readonly o: FakeBrowserOpts = {}) {}

  launch(_exe: string, args: string[]): BrowserPipes {
    const rec = { args, closed: false };
    this.launches.push(rec);
    const headless = args.includes('--headless=new');
    let polls = 0;
    const data: ((c: string) => void)[] = [];
    const exit: (() => void)[] = [];
    const signedIn = (): boolean => (headless ? !!this.o.hiddenSignedIn : polls > (this.o.signInAfter ?? 2));
    const reply = (id: number, result: unknown): void => void queueMicrotask(() => data.forEach((l) => l(JSON.stringify({ id, result }) + '\0')));
    const close = (): void => {
      if (rec.closed) return;
      rec.closed = true;
      exit.forEach((l) => l());
    };
    return {
      write: (chunk) => {
        for (const raw of chunk.split('\0').filter(Boolean)) {
          const m = JSON.parse(raw) as { id: number; method: string; params?: { expression?: string; awaitPromise?: boolean } };
          if (m.method === 'Target.getTargets') {
            polls++;
            reply(m.id, { targetInfos: [{ type: 'page', targetId: 't1', url: signedIn() ? `${ORIGIN}/incident_list.do` : 'https://sso.example.test/login' }] });
          } else if (m.method === 'Target.attachToTarget') reply(m.id, { sessionId: 's1' });
          else if (m.method === 'Runtime.evaluate') {
            this.evaluated.push({ expression: m.params?.expression ?? '', awaitPromise: !!m.params?.awaitPromise });
            reply(m.id, { result: { value: signedIn() ? { ck: G_CK, status: 200 } : { ck: '', status: 401 } } });
          } else if (m.method === 'Storage.getCookies')
            reply(m.id, {
              cookies: [
                { name: 'JSESSIONID', value: this.o.cookie ?? 'NEW1', domain: 'fake.service-now.test' },
                { name: 'glide_user_route', value: 'r1', domain: '.service-now.test' },
                { name: 'sso', value: 'nope', domain: 'sso.example.test' },
              ],
            });
          else if (m.method === 'Browser.close') {
            reply(m.id, {});
            queueMicrotask(close);
          } else reply(m.id, {});
        }
      },
      onData: (l) => void data.push(l),
      onExit: (l) => void exit.push(l),
      kill: close,
    };
  }
}

function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => void (t += ms) };
}

const profile = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-snow-browser-')), 'profile');
const exists = (): boolean => true;

test('captureSession waits through the sign-in, keeps only the instance cookies with the token, and closes the window', async () => {
  const b = new FakeBrowsers({ signInAfter: 3 });
  const c = clock();
  const dir = profile();
  const s = await captureSession({ launcher: b, executable: 'chrome', profileDir: dir, origin: ORIGIN, headless: false, waitMs: 60_000, ...c });
  assert.deepEqual({ cookie: s?.cookie, userToken: s?.userToken, host: s?.host }, { cookie: 'JSESSIONID=NEW1; glide_user_route=r1', userToken: G_CK, host: 'fake.service-now.test' });
  const args = b.launches[0]!.args;
  assert.ok(args.includes('--remote-debugging-pipe'), 'a pipe, not a network port');
  assert.ok(args.includes(`--user-data-dir=${dir}`), 'its own profile');
  assert.ok(!args.includes('--headless=new'));
  assert.ok(args.at(-1)!.startsWith(`${ORIGIN}/incident_list.do`));
  assert.equal(b.launches[0]!.closed, true);
  // POSIX permission bits do not exist on Windows (the files are in the person's profile there).
  if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test('signed in means an API read answers 200 in the page, not merely a g_ck (a guest sign-in page has one too)', async () => {
  const b = new FakeBrowsers({ signInAfter: 0 });
  await captureSession({ launcher: b, executable: 'chrome', profileDir: profile(), origin: ORIGIN, headless: false, waitMs: 60_000, ...clock() });
  const e = b.evaluated[0]!;
  assert.equal(e.awaitPromise, true);
  assert.equal(e.expression, SIGNED_IN_PROBE);
  assert.match(SIGNED_IN_PROBE, /fetch\('\/api\/now\/table\/incident[^']*'.*'X-UserToken': ck.*ck: r\.status === 200 \? ck : ''/);
  assert.match(SIGNED_IN_PROBE, /window\.frames/, 'the new UI keeps g_ck in a frame of its wrapper');
});

test('captureSession gives up after its wait and still closes the window', async () => {
  const b = new FakeBrowsers({ signInAfter: Infinity });
  assert.equal(await captureSession({ launcher: b, executable: 'chrome', profileDir: profile(), origin: ORIGIN, headless: false, waitMs: 10_000, ...clock() }), undefined);
  assert.equal(b.launches[0]!.closed, true);
});

test('login with silentFirst: a hidden window that signs in is enough; one that cannot is followed by a visible one', async () => {
  const quick = new FakeBrowsers({ hiddenSignedIn: true });
  const a = new BrowserLogin({ launcher: quick, env: { JOBS_SERVICENOW_BROWSERPROFILE: profile() }, origin: () => ORIGIN, mode: () => undefined, exists, ...clock() });
  assert.ok(await a.login({ silentFirst: true }));
  assert.deepEqual(quick.launches.map((l) => l.args.includes('--headless=new')), [true]);
  const slow = new FakeBrowsers({ hiddenSignedIn: false, signInAfter: 1 });
  const b = new BrowserLogin({ launcher: slow, env: { JOBS_SERVICENOW_BROWSERPROFILE: profile() }, origin: () => ORIGIN, mode: () => undefined, exists, ...clock() });
  assert.ok(await b.login({ silentFirst: true }));
  assert.deepEqual(slow.launches.map((l) => l.args.includes('--headless=new')), [true, false]);
});

test('renew never opens a window before the browser login was used once, nor when it is ask or off', async () => {
  const b = new FakeBrowsers({ hiddenSignedIn: true });
  const never = new BrowserLogin({ launcher: b, env: { JOBS_SERVICENOW_BROWSERPROFILE: path.join(os.tmpdir(), `jobs-never-${process.pid}-x`) }, origin: () => ORIGIN, mode: () => undefined, exists, ...clock() });
  assert.equal(await never.renew(), undefined);
  const dir = profile();
  fs.mkdirSync(dir, { recursive: true });
  for (const mode of ['ask', 'off']) {
    const l = new BrowserLogin({ launcher: b, env: { JOBS_SERVICENOW_BROWSERPROFILE: dir }, origin: () => ORIGIN, mode: () => mode, exists, ...clock() });
    assert.equal(await l.renew(), undefined);
  }
  assert.equal(b.launches.length, 0);
  const window = new BrowserLogin({ launcher: b, env: { JOBS_SERVICENOW_BROWSERPROFILE: dir }, origin: () => ORIGIN, mode: () => 'window', exists, ...clock() });
  assert.ok(await window.renew());
  assert.deepEqual(b.launches.map((l) => l.args.includes('--headless=new')), [false], '"window" goes straight to a visible window');
});

test('the client renews a refused session through the browser (hidden window) and retries the call once', async () => {
  const fake = new FakeSnow({ tables: { incident: [{ sys_id: 'a1'.repeat(16), number: 'INC0012345', active: 'true' }] }, sessionCookie: 'JSESSIONID=OLD; glide_user_route=r1', sessionNeedsToken: true, sessionToken: G_CK });
  const browsers = new FakeBrowsers({ hiddenSignedIn: true, cookie: 'NEW1' });
  const dir = profile();
  fs.mkdirSync(dir, { recursive: true });
  const store = memorySessionStore({ cookie: 'JSESSIONID=OLD; glide_user_route=r1', userToken: G_CK, capturedAt: 1 });
  const c = clock();
  const snow = createSnowClient({ env: { JOBS_SERVICENOW_BROWSERPROFILE: dir, JOBS_SERVICENOW_BROWSER: 'chrome' }, url: () => fake.origin, sessionStore: store, browserLauncher: browsers, transport: fake, sleep: c.sleep, now: c.now });
  assert.equal(await snow.ping(), 1);
  fake.revokeAll();
  fake.sessions.add('JSESSIONID=NEW1; glide_user_route=r1');
  assert.equal(await snow.ping(), 1, 'refused, renewed, retried');
  assert.equal(browsers.launches.length, 1);
  assert.equal(store.value?.cookie, 'JSESSIONID=NEW1; glide_user_route=r1');
});

test('with no session and nothing else to sign in with, the first call renews through the browser; without a past login it says so', async () => {
  const fake = new FakeSnow({ tables: { incident: [{ sys_id: 'a1'.repeat(16), number: 'INC0012345', active: 'true' }] }, sessionCookie: 'JSESSIONID=NEW1; glide_user_route=r1' });
  const dir = profile();
  fs.mkdirSync(dir, { recursive: true });
  const c = clock();
  const ok = createSnowClient({ env: { JOBS_SERVICENOW_BROWSERPROFILE: dir, JOBS_SERVICENOW_BROWSER: 'chrome' }, url: () => fake.origin, sessionStore: memorySessionStore(), browserLauncher: new FakeBrowsers({ hiddenSignedIn: true }), transport: fake, sleep: c.sleep, now: c.now });
  assert.equal(await ok.ping(), 1);
  const fresh = createSnowClient({ env: { JOBS_SERVICENOW_BROWSERPROFILE: path.join(os.tmpdir(), `jobs-never-${process.pid}-y`), JOBS_SERVICENOW_BROWSER: 'chrome' }, url: () => fake.origin, sessionStore: memorySessionStore({ cookie: 'JSESSIONID=DEAD', capturedAt: 1 }), browserLauncher: new FakeBrowsers({ hiddenSignedIn: true }), transport: fake });
  await assert.rejects(fresh.ping(), SnowAuthError);
});

test('findBrowser: JOBS_SERVICENOW_BROWSER first, then the usual places per platform', () => {
  assert.equal(findBrowser({ JOBS_SERVICENOW_BROWSER: '/opt/chrome' }, () => false), '/opt/chrome');
  assert.equal(findBrowser({}, (p) => p.includes('Microsoft Edge'), 'darwin'), '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  assert.equal(findBrowser({}, (p) => p === '/usr/bin/chromium', 'linux'), '/usr/bin/chromium');
  assert.equal(findBrowser({}, () => false, 'darwin'), undefined);
  assert.equal(browserLoginMode(undefined), 'silent-then-window');
  assert.equal(browserLoginMode('WINDOW'), 'window');
});

/** VS Code's Playwright `page` on a signed-in instance (or not): its g_ck, the API probe's answer, and the DevTools cookies. */
function snowPage(o: { signedIn: boolean }) {
  const calls: string[] = [];
  const page = {
    waitForFunction: async () => true,
    waitForTimeout: async () => undefined,
    evaluate: async (expr: string) => {
      calls.push(expr === SIGNED_IN_PROBE ? 'probe' : 'evaluate');
      return o.signedIn ? { ck: G_CK, status: 200 } : { ck: '', status: 401 };
    },
    context: () => ({
      newCDPSession: async () => ({
        send: async (method: string, params: { urls?: string[] }) => {
          calls.push(`${method} ${JSON.stringify(params.urls)}`);
          return {
            cookies: [
              { name: 'JSESSIONID', value: 'NEW1', domain: 'fake.service-now.test', httpOnly: true },
              { name: 'glide_user_route', value: 'r1', domain: '.service-now.test' },
              { name: 'sso', value: 'nope', domain: 'sso.example.test' },
            ],
          };
        },
        detach: async () => void calls.push('detach'),
      }),
    }),
    close: async () => void calls.push('close'),
    fill: () => assert.fail('never types'),
    type: () => assert.fail('never types'),
    keyboard: new Proxy({}, { get: () => assert.fail('never types') }),
  };
  return { page, calls };
}

/** The integrated browser: runs the wrapped capture as VS Code does (a fresh vm context, `page` given), or is unavailable. */
class FakeEmbedded implements EmbeddedSignIn {
  readonly signIns: string[] = [];
  constructor(
    private readonly page: unknown,
    private readonly on = true,
  ) {}
  available(): boolean {
    return this.on;
  }
  unavailableReason(): string {
    return 'no browser tools';
  }
  async signIn<T>(target: SignInTarget<T>): Promise<SignInOutcome<T>> {
    this.signIns.push(target.url);
    const fn = vm.compileFunction(`return (async (page) => { ${wrapCapture(target.captureCode)} })(page)`, ['page'], { parsingContext: vm.createContext() }) as (p: unknown) => Promise<unknown>;
    const value = target.parse(JSON.parse(JSON.stringify(await fn(this.page))));
    await new Promise((r) => setImmediate(r));
    return value === undefined ? { ok: false, reason: 'timeout' } : { ok: true, value };
  }
}

test('The capture in VS Code\'s browser builds the same session: the instance\'s cookies (HttpOnly too, through Network.getCookies) and the proven g_ck; the page itself is not closed (J.O.B.S closes its tab after the answer)', async () => {
  const { page, calls } = snowPage({ signedIn: true });
  const t = snowSignInTarget(ORIGIN, () => 42);
  const fn = vm.compileFunction(`return (async (page) => { ${wrapCapture(t.captureCode)} })(page)`, ['page'], { parsingContext: vm.createContext() }) as (p: unknown) => Promise<unknown>;
  const session = t.parse(JSON.parse(JSON.stringify(await fn(page))));
  assert.deepEqual(session, { cookie: 'JSESSIONID=NEW1; glide_user_route=r1', userToken: G_CK, host: 'fake.service-now.test', capturedAt: 42 });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ['probe', `Network.getCookies ["${ORIGIN}/"]`, 'detach']);
  assert.equal(t.url, `${ORIGIN}/incident_list.do?sysparm_limit=1`);
});

test('Not signed in yet (a guest page: the API read is refused): no session, no cookies read, the tab stays', async () => {
  const { page, calls } = snowPage({ signedIn: false });
  const t = snowSignInTarget(ORIGIN);
  const fn = vm.compileFunction(`return (async (page) => { ${wrapCapture(t.captureCode)} })(page)`, ['page'], { parsingContext: vm.createContext() }) as (p: unknown) => Promise<unknown>;
  assert.equal(t.parse(JSON.parse(JSON.stringify(await fn(page)))), undefined);
  assert.deepEqual(calls, ['probe']);
});

test('The capture is tried only on the instance, never on the company sign-in or the instance\'s own login page', () => {
  const t = snowSignInTarget(ORIGIN);
  assert.equal(t.onTarget(`${ORIGIN}/incident_list.do?sysparm_limit=1`), true);
  assert.equal(t.onTarget(`${ORIGIN}/now/nav/ui/classic/params/target/incident_list.do`), true);
  assert.equal(t.onTarget('https://sso.example.test/login?RelayState=https://fake.service-now.test/'), false);
  assert.equal(t.onTarget(`${ORIGIN}/login.do`), false);
});

test('With VS Code\'s browser, the renewal signs in there (no window is started, even before a first browser login); a failed one is not repeated at once', async () => {
  const b = new FakeBrowsers({ hiddenSignedIn: true });
  const embedded = new FakeEmbedded(snowPage({ signedIn: true }).page);
  const env = { JOBS_SERVICENOW_BROWSERPROFILE: path.join(os.tmpdir(), `jobs-never-${process.pid}-e`) };
  const l = new BrowserLogin({ embedded, launcher: b, env, origin: () => ORIGIN, mode: () => undefined, exists, ...clock() });
  assert.equal((await l.renew())?.cookie, 'JSESSIONID=NEW1; glide_user_route=r1');
  assert.equal(b.launches.length, 0);
  const c = clock();
  const refused = new FakeEmbedded(snowPage({ signedIn: false }).page);
  const r = new BrowserLogin({ embedded: refused, launcher: b, env, origin: () => ORIGIN, mode: () => undefined, exists, ...c });
  assert.equal(await r.renew(), undefined);
  assert.equal(await r.renew(), undefined);
  assert.equal(refused.signIns.length, 1, 'the second one waits');
  await c.sleep(60 * 60_000);
  assert.equal(await r.renew(), undefined);
  assert.equal(refused.signIns.length, 1, 'an hour later still nothing opens by itself: it waits for the person (Sign in to ServiceNow)');
  assert.equal(r.waitingForPerson(), true);
  for (const mode of ['ask', 'off']) assert.equal(await new BrowserLogin({ embedded, launcher: b, env, origin: () => ORIGIN, mode: () => mode, exists, ...clock() }).renew(), undefined);
  assert.equal(embedded.signIns.length, 1, 'ask and off open nothing');
});

test('Without VS Code\'s browser tools, the renewal falls back to J.O.B.S\'s own window, and the sign-in says why it cannot use the tab', async () => {
  const b = new FakeBrowsers({ hiddenSignedIn: true });
  const dir = profile();
  fs.mkdirSync(dir, { recursive: true });
  const embedded = new FakeEmbedded(snowPage({ signedIn: true }).page, false);
  const l = new BrowserLogin({ embedded, launcher: b, env: { JOBS_SERVICENOW_BROWSERPROFILE: dir }, origin: () => ORIGIN, mode: () => undefined, exists, ...clock() });
  assert.ok(await l.renew());
  assert.equal(b.launches.length, 1);
  assert.deepEqual(embedded.signIns, []);
  assert.deepEqual(await l.embeddedLogin(), { ok: false, reason: 'no browser tools' });
});

test('VS Code\'s browser tools cannot read the sign-in tab ("unreadable"): the sign-in is taken in J.O.B.S\'s own window instead', async () => {
  const b = new FakeBrowsers({ hiddenSignedIn: true });
  const embedded = new FakeEmbedded(snowPage({ signedIn: true }).page);
  embedded.signIn = async () => ({ ok: false, reason: 'unreadable' });
  const l = new BrowserLogin({ embedded, launcher: b, env: { JOBS_SERVICENOW_BROWSERPROFILE: profile() }, origin: () => ORIGIN, mode: () => undefined, exists, ...clock() });
  const r = await l.embeddedLogin();
  assert.equal(r.ok && r.session.cookie, 'JSESSIONID=NEW1; glide_user_route=r1');
  assert.equal(b.launches.length, 1);
});

test('The client\'s sign-in through VS Code\'s browser keeps the session, and the next call uses it', async () => {
  const fake = new FakeSnow({ tables: { incident: [{ sys_id: 'a1'.repeat(16), number: 'INC0012345', active: 'true' }] }, sessionCookie: 'JSESSIONID=NEW1; glide_user_route=r1' });
  const store = memorySessionStore();
  const embedded = new FakeEmbedded(snowPage({ signedIn: true }).page);
  const snow = createSnowClient({ env: {}, url: () => fake.origin, sessionStore: store, browserLauncher: new FakeBrowsers({}), embedded, transport: fake, ...clock() });
  assert.equal(snow.canSignInEmbedded(), true);
  assert.deepEqual(await snow.embeddedSignIn(), { ok: true });
  assert.equal(store.value?.cookie, 'JSESSIONID=NEW1; glide_user_route=r1');
  assert.equal(await snow.ping(), 1);
});

test('After a failed renewal, the person\'s own sign-in that works lets the next renewal open by itself again; an explicit cooldown still retries', async () => {
  const b = new FakeBrowsers({ hiddenSignedIn: true });
  const env = { JOBS_SERVICENOW_BROWSERPROFILE: path.join(os.tmpdir(), `jobs-never-${process.pid}-p`) };
  const page = { signedIn: false };
  const flaky: EmbeddedSignIn = {
    available: () => true,
    unavailableReason: () => '',
    signIn: async <T,>(target: SignInTarget<T>) => (page.signedIn ? new FakeEmbedded(snowPage({ signedIn: true }).page).signIn(target) : ({ ok: false, reason: 'closed' } as SignInOutcome<T>)),
  };
  const l = new BrowserLogin({ embedded: flaky, launcher: b, env, origin: () => ORIGIN, mode: () => undefined, exists, ...clock() });
  assert.equal(await l.renew(), undefined);
  assert.equal(l.waitingForPerson(), true);
  page.signedIn = true;
  assert.equal((await l.embeddedLogin()).ok, true, 'Sign in to ServiceNow');
  assert.equal(l.waitingForPerson(), false);
  assert.ok(await l.renew());
  const c = clock();
  page.signedIn = false;
  const timed = new BrowserLogin({ embedded: flaky, launcher: b, env, origin: () => ORIGIN, mode: () => undefined, exists, renewCooldownMs: 1000, ...c });
  assert.equal(await timed.renew(), undefined);
  assert.equal(timed.waitingForPerson(), false, 'a host that sets a cooldown keeps retrying after it');
});

test('an instance on a port gets its cookies: their domain never carries the port', () => {
  const cookies = [{ name: 'JSESSIONID', value: 'x', domain: 'snow.example.test' }, { name: 'other', value: 'y', domain: 'else.example.test' }];
  assert.equal(sessionFromCookieList(cookies, 'snow.example.test:8443', 'ck', 1)?.cookie, 'JSESSIONID=x');
  assert.equal(sessionFromCookieList(cookies, 'snow.example.test', 'ck', 1)?.cookie, 'JSESSIONID=x');
});
