// The developer portal sign-in. the person signs in themselves; J.O.B.S never types. In VS Code's integrated browser when its tools are
// there (a fake EmbeddedSignIn here), else in J.O.B.S's own VISIBLE window (an in-memory browser that plays the company sign-in, then the
// portal). The tokens come from the page's session storage and reach no trace; the browser is always closed.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { test } from 'node:test';
import type { EmbeddedSignIn, SignInOutcome, SignInTarget } from '../browser/embeddedSignIn.js';
import type { BrowserLauncher, BrowserPipes } from '../servicenow/browserLogin.js';
import { expiryMs, portalEmbeddedLogin, portalProfileDir, portalSignIn, portalSignInTarget, runPortalLogin, type PortalLoginOptions } from './portalLogin.js';

const ORIGIN = 'https://portal.example.test';
const NOW0 = 1_800_000_000_000;

/** The company sign-in shows until the person has signed in (`signedInAfter` looks at the page), then the portal. */
class FakeBrowser implements BrowserLauncher {
  readonly launches: { args: string[]; closed: boolean }[] = [];
  readonly methods: string[] = [];
  constructor(readonly setup: { signedInAfter?: number; noTokenYet?: number; never?: boolean }) {}

  launch(_exe: string, args: string[]): BrowserPipes {
    const rec = { args, closed: false };
    this.launches.push(rec);
    let looks = 0;
    let tokenMisses = this.setup.noTokenYet ?? 0;
    const data: ((c: string) => void)[] = [];
    const exit: (() => void)[] = [];
    const reply = (id: number, result: unknown): void => void queueMicrotask(() => data.forEach((l) => l(JSON.stringify({ id, result }) + '\0')));
    const close = (): void => {
      if (rec.closed) return;
      rec.closed = true;
      exit.forEach((l) => l());
    };
    return {
      write: (chunk) => {
        for (const raw of chunk.split('\0').filter(Boolean)) {
          const m = JSON.parse(raw) as { id: number; method: string };
          this.methods.push(m.method);
          if (m.method === 'Target.getTargets') {
            const inPortal = !this.setup.never && ++looks > (this.setup.signedInAfter ?? 0);
            reply(m.id, { targetInfos: [{ type: 'page', targetId: 't1', url: inPortal ? `${ORIGIN}/copilot?tab=budget` : 'https://sso.example.test/login' }] });
          } else if (m.method === 'Target.attachToTarget') reply(m.id, { sessionId: 's1' });
          else if (m.method === 'Runtime.evaluate') reply(m.id, { result: { value: tokenMisses-- > 0 ? {} : { at: 'ACCESS-TOKEN-xyz', rt: 'REFRESH-TOKEN-abc', exp: String(NOW0 + 3_600_000) } } });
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

function opts(b: FakeBrowser, over: Partial<PortalLoginOptions> = {}): PortalLoginOptions & { traces: string[] } {
  let t = NOW0;
  const traces: string[] = [];
  return {
    launcher: b,
    executable: 'chrome',
    profileDir: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-portal-')), 'profile'),
    origin: ORIGIN,
    loginPath: '/copilot?tab=budget',
    now: () => t,
    sleep: async (ms) => void (t += ms),
    trace: (l) => traces.push(l),
    traces,
    ...over,
  };
}

/** An integrated browser that answers with what the capture would bring back. */
class FakeEmbedded implements EmbeddedSignIn {
  readonly targets: SignInTarget<unknown>[] = [];
  constructor(
    private readonly on: boolean,
    private readonly answer: unknown = { signedIn: true, at: 'ACCESS-TOKEN-xyz', rt: 'REFRESH-TOKEN-abc', exp: String(NOW0 + 3_600_000) },
  ) {}
  available(): boolean {
    return this.on;
  }
  unavailableReason(): string {
    return 'no tools';
  }
  async signIn<T>(target: SignInTarget<T>): Promise<SignInOutcome<T>> {
    this.targets.push(target as SignInTarget<unknown>);
    const value = target.parse(this.answer);
    return value === undefined ? { ok: false, reason: 'timeout' } : { ok: true, value };
  }
}

test('the fallback window is a visible one of J.O.B.S\'s own profile: the person signs in, nothing is typed, the tokens come back and the browser is closed', async () => {
  const b = new FakeBrowser({ signedInAfter: 4 });
  const r = await portalSignIn(opts(b));
  assert.deepEqual(r.ok && r.tokens, { accessToken: 'ACCESS-TOKEN-xyz', refreshToken: 'REFRESH-TOKEN-abc', expiresAt: NOW0 + 3_600_000 });
  const args = b.launches[0]!.args;
  assert.ok(!args.some((a) => a.startsWith('--window-position') || a.startsWith('--headless')), 'a window the person can see and use');
  assert.ok(args.includes('--remote-debugging-pipe'));
  assert.ok(args[args.length - 1]!.endsWith('/copilot?tab=budget'));
  assert.ok(!b.methods.includes('Input.insertText'), 'nothing is typed');
  assert.ok(b.launches[0]!.closed, 'the browser is always closed');
});

test('the portal is still loading (no token yet): it waits, then takes the token', async () => {
  const r = await portalSignIn(opts(new FakeBrowser({ noTokenYet: 3 })));
  assert.equal(r.ok, true);
});

test('nobody signs in: "timeout" after the wait, and the browser is closed', async () => {
  const b = new FakeBrowser({ never: true });
  const r = await portalSignIn(opts(b, { waitMs: 30_000 }));
  assert.deepEqual(r, { ok: false, reason: 'timeout' });
  assert.ok(b.launches[0]!.closed);
});

test('no token reaches a trace', async () => {
  const o = opts(new FakeBrowser({ signedInAfter: 2 }));
  await portalSignIn(o);
  for (const secret of ['ACCESS-TOKEN-xyz', 'REFRESH-TOKEN-abc']) assert.ok(!JSON.stringify(o.traces).includes(secret), `leaked ${secret}`);
});

test('expires_at in milliseconds or seconds, or missing', () => {
  assert.equal(expiryMs('1800000000000', 5), 1_800_000_000_000);
  assert.equal(expiryMs('1800000000', 5), 1_800_000_000_000);
  assert.equal(expiryMs(undefined, 1000), 1000 + 55 * 60_000);
});

test('the profile is the portal\'s own folder next to the ServiceNow one, never the everyday browser', () => {
  assert.match(portalProfileDir({ XDG_CACHE_HOME: '/c' }).replace(/\\/g, '/'), /\/c\/jobs\/devportal-chrome$/);
  assert.equal(portalProfileDir({ JOBS_DEVPORTAL_BROWSERPROFILE: '/x/p' }), '/x/p');
});

test('runPortalLogin: VS Code\'s browser when its tools are there (no window is started); else the window; not configured or no browser say why', async () => {
  const b = new FakeBrowser({});
  const base = { launcher: b, env: {}, loginPath: () => '/copilot?tab=budget', exists: () => true };
  const embedded = new FakeEmbedded(true);
  const r = await runPortalLogin({ ...base, origin: () => ORIGIN, embedded });
  assert.equal(r.ok && r.tokens.accessToken, 'ACCESS-TOKEN-xyz');
  assert.equal(embedded.targets[0]!.url, `${ORIGIN}/copilot?tab=budget`);
  assert.equal(b.launches.length, 0, 'no J.O.B.S window');
  assert.deepEqual(await runPortalLogin({ ...base, origin: () => '', embedded }), { ok: false, reason: 'not-configured' });
  assert.deepEqual(await runPortalLogin({ ...base, origin: () => ORIGIN, embedded: new FakeEmbedded(false), exists: () => false }), { ok: false, reason: 'no-browser' });
  assert.equal(b.launches.length, 0);
});

test('the background re-sign-in uses VS Code\'s browser only: without its tools it opens nothing', async () => {
  const s = { origin: () => ORIGIN, loginPath: () => '/' };
  assert.equal(await portalEmbeddedLogin({ ...s, embedded: new FakeEmbedded(false) }), undefined);
  assert.equal(await portalEmbeddedLogin(s), undefined);
  assert.equal((await portalEmbeddedLogin({ ...s, embedded: new FakeEmbedded(true) }))?.ok, true);
});

test('the integrated browser\'s capture: only on the portal; its code reads the session storage (run as VS Code runs it) and never types', async () => {
  const t = portalSignInTarget(ORIGIN, '/copilot?tab=budget', () => NOW0);
  assert.equal(t.onTarget(`${ORIGIN}/copilot?tab=budget`), true);
  assert.equal(t.onTarget('https://sso.example.test/login?next=https://portal.example.test/'), false);
  assert.doesNotMatch(t.captureCode, /\.fill\(|\.type\(|keyboard|insertText/);
  const page = {
    waitForFunction: async () => true,
    evaluate: async (expr: string) => (/portal-token/.test(expr) ? { at: 'ACCESS-TOKEN-xyz', rt: 'REFRESH-TOKEN-abc', exp: String(NOW0 + 3_600_000) } : undefined),
  };
  const fn = vm.compileFunction(`return (async (page) => { ${t.captureCode} })(page)`, ['page'], { parsingContext: vm.createContext() }) as (p: unknown) => Promise<unknown>;
  const answer = await fn(page);
  assert.deepEqual(t.parse(JSON.parse(JSON.stringify(answer))), { accessToken: 'ACCESS-TOKEN-xyz', refreshToken: 'REFRESH-TOKEN-abc', expiresAt: NOW0 + 3_600_000 });
  assert.equal(t.parse({ signedIn: false }), undefined);
});
