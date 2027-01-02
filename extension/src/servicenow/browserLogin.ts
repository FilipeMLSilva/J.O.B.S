// Log in to ServiceNow in a browser window J.O.B.S owns, then hand the session to the client for background requests (session.ts).
//
// J.O.B.S starts Chrome (or Edge, or Chromium) with its OWN profile (`~/.cache/jobs/servicenow-chrome`), never your everyday one, and talks
// to it over `--remote-debugging-pipe`: two pipes to the child process, no network port. You sign in there through the company sign-in as
// usual; once a page of the instance has its `g_ck`, J.O.B.S reads that token and the instance's cookies, and closes the window. Nothing
// is typed or stored by J.O.B.S but the session itself; the profile keeps your sign-in, so the next login may need no typing at all.
//
// `renew` is what the client calls when the session is missing or refused. in VS Code it opens the instance in a tab of VS Code's
// integrated browser (browser/embeddedSignIn.ts) where you sign in yourself, and takes the session once you are in. Without that browser's
// tools it falls back to J.O.B.S's own window: a hidden (headless) one first, which works while your company sign-in is still valid, then a
// visible one for you to sign in (`jobs.servicenow.browserLogin`). The process is injected (`BrowserLauncher`), so a test never starts a
// browser. vscode-free.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { signInFailureText, type EmbeddedSignIn, type SignInTarget } from '../browser/embeddedSignIn.js';
import type { SnowSession } from './session.js';

/** The two pipes of a started browser, and how to stop it. */
export interface BrowserPipes {
  write(chunk: string): void;
  onData(listener: (chunk: string) => void): void;
  onExit(listener: () => void): void;
  kill(): void;
}

export interface BrowserLauncher {
  launch(executable: string, args: string[]): BrowserPipes;
}

export type BrowserLoginMode = 'off' | 'silent-then-window' | 'window' | 'ask';

export function browserLoginMode(raw: string | undefined): BrowserLoginMode {
  const v = (raw ?? '').trim().toLowerCase();
  return v === 'off' || v === 'window' || v === 'ask' ? v : 'silent-then-window';
}

/** Where J.O.B.S's own browser profile lives: JOBS_SERVICENOW_BROWSERPROFILE, else `~/.cache/jobs/servicenow-chrome`. */
export function browserProfileDir(env: Record<string, string | undefined>): string {
  return env.JOBS_SERVICENOW_BROWSERPROFILE?.trim() || path.join(env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), '.cache'), 'jobs', 'servicenow-chrome');
}

/** A Chromium-based browser to drive: JOBS_SERVICENOW_BROWSER, else Chrome, Edge or Chromium where they usually are. */
export function findBrowser(env: Record<string, string | undefined>, exists: (p: string) => boolean = fs.existsSync, platform: string = process.platform): string | undefined {
  const set = env.JOBS_SERVICENOW_BROWSER?.trim();
  if (set) return set;
  const win = path.win32;
  const pf = env.PROGRAMFILES ?? win.join(env.SystemDrive ?? 'C:', 'Program Files');
  const pf86 = env['PROGRAMFILES(X86)'] ?? `${pf} (x86)`;
  const candidates =
    platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium']
      : platform === 'win32'
        ? [win.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), win.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), win.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe')]
        : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find((p) => exists(p));
}

/** A minimal Chrome DevTools Protocol client over the pipe: NUL-delimited JSON messages. */
export class Cdp {
  private seq = 0;
  private buf = '';
  private readonly waiting = new Map<number, { ok: (v: Record<string, unknown>) => void; ko: (e: Error) => void }>();
  private readonly listeners = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
  private closed = false;

  constructor(private readonly pipes: BrowserPipes) {
    pipes.onData((chunk) => {
      this.buf += chunk;
      let i: number;
      while ((i = this.buf.indexOf('\0')) >= 0) {
        const raw = this.buf.slice(0, i);
        this.buf = this.buf.slice(i + 1);
        let msg: { id?: number; result?: Record<string, unknown>; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
        try {
          msg = JSON.parse(raw) as typeof msg;
        } catch {
          continue;
        }
        if (msg.id === undefined && typeof msg.method === 'string') {
          for (const l of this.listeners) {
            try {
              l(msg.method, msg.params ?? {}, msg.sessionId);
            } catch {
              // a listener never breaks the pipe
            }
          }
          continue;
        }
        const w = msg.id !== undefined ? this.waiting.get(msg.id) : undefined;
        if (!w) continue;
        this.waiting.delete(msg.id!);
        if (msg.error) w.ko(new Error(msg.error.message ?? 'CDP error'));
        else w.ok(msg.result ?? {});
      }
    });
    pipes.onExit(() => {
      this.closed = true;
      for (const w of this.waiting.values()) w.ko(new Error('the browser closed'));
      this.waiting.clear();
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** The browser's events (a message without an id), with the session they came from. Returns the unsubscribe. */
  onEvent(listener: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error('the browser closed'));
    return new Promise((ok, ko) => {
      const id = ++this.seq;
      this.waiting.set(id, { ok, ko });
      this.pipes.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
    });
  }
}

/**
 * In the page: the g_ck (from the page or, in the new UI's wrapper, one of its frames) and the status of an API read made with it.
 * Signed in means 200: a guest sign-in page has a g_ck too, and its read is refused.
 */
export const SIGNED_IN_PROBE =
  "(async () => { const ckOf = (w) => { try { return typeof w.g_ck === 'string' ? w.g_ck : ''; } catch { return ''; } }; let ck = ckOf(window); for (let i = 0; !ck && i < window.frames.length; i++) ck = ckOf(window.frames[i]); if (!ck) return { ck: '', status: 0 }; try { const r = await fetch('/api/now/table/incident?sysparm_limit=1&sysparm_fields=sys_id', { headers: { accept: 'application/json', 'X-UserToken': ck } }); return { ck: r.status === 200 ? ck : '', status: r.status }; } catch { return { ck: '', status: -1 }; } })()";

export interface BrowserCookie {
  name: string;
  value: string;
  domain: string;
}

/** The instance's cookies, with the token found in a signed-in page: the session. Undefined when none is the instance's. */
export function sessionFromCookieList(cookies: readonly BrowserCookie[], host: string, token: string, capturedAt: number): SnowSession | undefined {
  const forHost = cookies.filter((c) => {
    const d = c.domain.replace(/^\./, '');
    const name = host.replace(/:\d+$/, ''); // a cookie's domain never carries the port
    return name === d || name.endsWith(`.${d}`);
  });
  if (forHost.length === 0) return undefined;
  return { cookie: forHost.map((c) => `${c.name}=${c.value}`).join('; '), userToken: token, host, capturedAt };
}

/** The instance's cookies from the browser, with the token found in a signed-in page: the session. Undefined when the browser holds none. */
export async function sessionFromCookies(cdp: Cdp, host: string, token: string, capturedAt: number): Promise<SnowSession | undefined> {
  const { cookies } = (await cdp.send('Storage.getCookies')) as { cookies: BrowserCookie[] };
  return sessionFromCookieList(cookies ?? [], host, token, capturedAt);
}

/** In the page: a `g_ck` is there (the page itself or one of its frames). */
const CK_READY =
  "(() => { const ok = (w) => { try { return typeof w.g_ck === 'string' && w.g_ck !== ''; } catch { return false; } }; if (ok(window)) return true; for (let i = 0; i < window.frames.length; i++) if (ok(window.frames[i])) return true; return false; })()";

/** The instance's own sign-in pages (a guest page has a g_ck too): not worth a capture. */
const SNOW_SIGN_IN_PATH = /^\/(login|logout|saml|sso|auth|external_logout|multi_factor)/i;

/**
 * The ServiceNow sign-in in VS Code's integrated browser. The tab opens the classic list page (it defines `g_ck` as a page global);
 * once it is on the instance, the capture waits for the `g_ck`, proves it with one API read (SIGNED_IN_PROBE), and takes the instance's
 * cookies (HttpOnly ones too) through the DevTools `Network.getCookies`: the same session as J.O.B.S's own window takes.
 */
export function snowSignInTarget(origin: string, now: () => number = Date.now): SignInTarget<SnowSession> {
  const host = new URL(origin).host;
  return {
    service: 'ServiceNow',
    url: `${origin}/incident_list.do?sysparm_limit=1`,
    onTarget: (url) => {
      try {
        const u = new URL(url);
        return u.host === host && !SNOW_SIGN_IN_PATH.test(u.pathname);
      } catch {
        return false;
      }
    },
    captureCode: [
      `await page.waitForFunction(${JSON.stringify(CK_READY)}, null, { timeout: 15000 }).catch(() => undefined);`,
      `const probe = await page.evaluate(${JSON.stringify(SIGNED_IN_PROBE)});`,
      'if (!probe || !probe.ck) return { signedIn: false, status: probe ? probe.status : 0 };',
      'const cdp = await page.context().newCDPSession(page);',
      'let cookies = [];',
      'try {',
      `  const r = await cdp.send('Network.getCookies', { urls: [${JSON.stringify(`${origin}/`)}] });`,
      '  cookies = (r.cookies || []).map((c) => ({ name: c.name, value: c.value, domain: c.domain }));',
      '} finally {',
      '  await cdp.detach().catch(() => undefined);',
      '}',
      'return { signedIn: cookies.length > 0, ck: probe.ck, cookies };',
    ].join('\n'),
    captureTimeoutMs: 30_000,
    parse: (answer) => {
      const a = (answer ?? {}) as { signedIn?: unknown; ck?: unknown; cookies?: unknown };
      if (a.signedIn !== true || typeof a.ck !== 'string' || !a.ck || !Array.isArray(a.cookies)) return undefined;
      const cookies = a.cookies.filter((c): c is BrowserCookie => !!c && typeof c === 'object' && typeof (c as BrowserCookie).name === 'string' && typeof (c as BrowserCookie).value === 'string' && typeof (c as BrowserCookie).domain === 'string');
      return sessionFromCookieList(cookies, host, a.ck, now());
    },
  };
}

export interface CaptureOptions {
  launcher: BrowserLauncher;
  executable: string;
  profileDir: string;
  /** The instance origin, like https://instance.example.test. */
  origin: string;
  /** A hidden window: only works while the company sign-in still holds. */
  headless: boolean;
  /** How long to wait for a signed-in page. */
  waitMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  /** Told when what the window shows changes: the page path, whether a token was found, the API status. Never a value. */
  trace?: (line: string) => void;
}

/** Opens the browser on the instance and waits for a signed-in page; the session it then holds, or undefined when none came in time. */
export async function captureSession(o: CaptureOptions): Promise<SnowSession | undefined> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const host = new URL(o.origin).host;
  fs.mkdirSync(o.profileDir, { recursive: true, mode: 0o700 });
  // The classic list page defines `g_ck` as a page global; the workspace pages do not.
  const args = ['--remote-debugging-pipe', `--user-data-dir=${o.profileDir}`, '--no-first-run', '--no-default-browser-check', ...(o.headless ? ['--headless=new'] : ['--new-window']), `${o.origin}/incident_list.do?sysparm_limit=1`];
  const pipes = o.launcher.launch(o.executable, args);
  const cdp = new Cdp(pipes);
  try {
    const deadline = now() + o.waitMs;
    let token = '';
    let last = '';
    const seen = (line: string): void => {
      if (line === last) return;
      last = line;
      o.trace?.(`[jobs-servicenow] browser: ${line}`);
    };
    while (!token && now() < deadline && !cdp.isClosed) {
      await sleep(o.pollMs ?? 1500);
      let targets: { type: string; url: string; targetId: string }[];
      try {
        targets = ((await cdp.send('Target.getTargets')).targetInfos as typeof targets) ?? [];
      } catch {
        continue;
      }
      const page = targets.find((t) => t.type === 'page' && t.url.startsWith(`${o.origin}/`));
      if (!page) {
        const other = targets.find((t) => t.type === 'page');
        seen(other ? `waiting for the sign-in (on ${new URL(other.url).host})` : 'waiting for the window');
        continue;
      }
      try {
        const { sessionId } = (await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })) as { sessionId: string };
        // Any page of the instance has a g_ck, even its sign-in redirect (a guest session): only a 200 from the API proves you are in.
        const r = (await cdp.send('Runtime.evaluate', { expression: SIGNED_IN_PROBE, awaitPromise: true, returnByValue: true }, sessionId)) as { result?: { value?: { ck?: unknown; status?: unknown } } };
        const v = r.result?.value ?? {};
        token = typeof v.ck === 'string' ? v.ck : '';
        seen(`${new URL(page.url).pathname} token: ${token || v.status !== 0 ? 'yes' : 'no'}, API: ${typeof v.status === 'number' && v.status > 0 ? v.status : 'not tried'}`);
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
      } catch {
        // the page is still navigating
      }
    }
    if (!token) return undefined;
    return await sessionFromCookies(cdp, host, token, now());
  } finally {
    await cdp.send('Browser.close').catch(() => undefined);
    pipes.kill();
  }
}

export interface BrowserLoginSettings {
  /** The sign-in in VS Code's integrated browser (you sign in, J.O.B.S watches); when its tools are there, a renewal uses it instead of a window. */
  embedded?: EmbeddedSignIn;
  /**
   * After a failed unattended renewal, how long none is tried again. by default none is tried again at all until a sign-in works (the person's
   * Sign in to ServiceNow, which the cockpit offers): every retry opened another tab and another "Allow?", every few minutes.
   */
  renewCooldownMs?: number;
  launcher: BrowserLauncher;
  env: Record<string, string | undefined>;
  origin: () => string;
  mode: () => string | undefined;
  /** How long a visible window waits for you (default 5 minutes); a hidden one gives up after 30 seconds. */
  windowWaitMs?: number;
  hiddenWaitMs?: number;
  trace?: (line: string) => void;
  exists?: (p: string) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
}

export class BrowserLogin {
  private running: Promise<SnowSession | undefined> | undefined;
  private embeddedRun: Promise<{ ok: true; session: SnowSession } | { ok: false; reason: string }> | undefined;
  private cooldownUntil = 0;
  /** An unattended renewal failed; none is tried again until a sign-in works. */
  private paused = false;

  constructor(private readonly s: BrowserLoginSettings) {}

  /** The unattended renewal is waiting for the person to sign in (it failed once and opens nothing by itself). */
  waitingForPerson(): boolean {
    return this.paused;
  }

  /** A sign-in worked and its session was refused: nothing opens by itself until the person signs in. */
  holdForPerson(): void {
    this.paused = true;
  }

  /** The sign-in in VS Code's integrated browser: the session, or why not in a sentence. Calls that arrive together share one tab. */
  embeddedLogin(opts: { quietOnly?: boolean } = {}): Promise<{ ok: true; session: SnowSession } | { ok: false; reason: string }> {
    const e = this.s.embedded;
    if (!e) throw new Error("This host offers no sign-in in VS Code's browser.");
    if (!e.available()) return Promise.resolve({ ok: false, reason: e.unavailableReason() });
    const origin = this.s.origin();
    if (!origin) throw new Error('The ServiceNow address is not set: jobs.servicenow.url (or JOBS_SERVICENOW_URL).');
    // A quiet-only try (another service just signed in with the same SSO) runs on its own and never opens J.O.B.S's window
    if (opts.quietOnly) {
      return e.signIn(snowSignInTarget(origin, this.s.now ?? Date.now), { quietOnly: true }).then((r) => {
        if (!r.ok) return { ok: false, reason: signInFailureText('ServiceNow', r) };
        this.paused = false;
        this.cooldownUntil = 0;
        return { ok: true, session: r.value };
      });
    }
    this.embeddedRun ??= e
      .signIn(snowSignInTarget(origin, this.s.now ?? Date.now))
      .then(async (r): Promise<{ ok: true; session: SnowSession } | { ok: false; reason: string }> => {
        if (!r.ok && r.reason === 'unreadable' && this.available()) {
          // The tab is there but VS Code's tools cannot read it: J.O.B.S's own window takes the session instead
          this.s.trace?.("[jobs-servicenow] VS Code's browser tools could not read the sign-in tab; signing in in J.O.B.S's own browser window instead");
          const s = await this.login({ silentFirst: true });
          if (!s) return { ok: false, reason: `${signInFailureText('ServiceNow', r)} J.O.B.S's own browser window was tried instead, but no signed-in ServiceNow page appeared in time.` };
          this.paused = false;
          this.cooldownUntil = 0;
          return { ok: true, session: s };
        }
        if (!r.ok) return { ok: false, reason: signInFailureText('ServiceNow', r) };
        this.paused = false;
        this.cooldownUntil = 0;
        return { ok: true, session: r.value };
      })
      .finally(() => (this.embeddedRun = undefined));
    return this.embeddedRun;
  }

  /** VS Code's integrated browser can be used for the sign-in here. */
  hasEmbedded(): boolean {
    return this.s.embedded?.available() === true;
  }

  private base(headless: boolean, waitMs: number): CaptureOptions | undefined {
    const executable = findBrowser(this.s.env, this.s.exists);
    if (!executable) return undefined;
    return {
      launcher: this.s.launcher,
      executable,
      profileDir: browserProfileDir(this.s.env),
      origin: this.s.origin(),
      headless,
      waitMs,
      ...(this.s.trace ? { trace: this.s.trace } : {}),
      ...(this.s.now ? { now: this.s.now } : {}),
      ...(this.s.sleep ? { sleep: this.s.sleep } : {}),
      ...(this.s.pollMs ? { pollMs: this.s.pollMs } : {}),
    };
  }

  /** A browser to drive was found. */
  available(): boolean {
    return findBrowser(this.s.env, this.s.exists) !== undefined;
  }

  /** You have logged in through J.O.B.S's browser before (its profile exists): only then does a refused session renew by itself. */
  everUsed(): boolean {
    return fs.existsSync(browserProfileDir(this.s.env));
  }

  /** A visible window for you to sign in (`jobs servicenow login --browser`); `silentFirst` tries a hidden one before; `hiddenOnly` never shows one. */
  async login(opts: { silentFirst?: boolean; hiddenOnly?: boolean } = {}): Promise<SnowSession | undefined> {
    if (!this.s.origin()) throw new Error('The ServiceNow address is not set: jobs.servicenow.url (or JOBS_SERVICENOW_URL).');
    const executable = findBrowser(this.s.env, this.s.exists);
    if (!executable) throw new Error('No Chrome, Edge or Chromium was found. Set JOBS_SERVICENOW_BROWSER to the browser program to use.');
    if (opts.silentFirst || opts.hiddenOnly) {
      const hidden = await captureSession(this.base(true, this.s.hiddenWaitMs ?? 30_000)!);
      if (hidden) this.paused = false;
      if (hidden || opts.hiddenOnly) return hidden;
    }
    const shown = await captureSession(this.base(false, this.s.windowWaitMs ?? 5 * 60_000)!);
    if (shown) this.paused = false;
    return shown;
  }

  /**
   * What the client calls when the session is missing or refused: per `jobs.servicenow.browserLogin`, a hidden window, then a visible one;
   * only a visible one; or nothing (`ask`, `off`). Only after a first browser login (else a background call would open windows unasked).
   * Calls that arrive together share one renewal.
   */
  renew(): Promise<SnowSession | undefined> {
    const mode = browserLoginMode(this.s.mode());
    if (mode === 'off' || mode === 'ask' || !this.s.origin()) return Promise.resolve(undefined);
    this.running ??= (async () => {
      // With VS Code's integrated browser, the renewal opens the instance in a tab there: you sign in yourself (while the company sign-in
      // still holds, nothing is asked and the tab closes by itself). A failed or cancelled one is not repeated for a while.
      if (this.hasEmbedded()) {
        if (this.paused || (this.s.now ?? Date.now)() < this.cooldownUntil) return undefined;
        this.s.trace?.("[jobs-servicenow] the session is gone; opening ServiceNow in VS Code's browser for you to sign in");
        const r = await this.embeddedLogin();
        if (r.ok) return r.session;
        if (this.s.renewCooldownMs !== undefined) this.cooldownUntil = (this.s.now ?? Date.now)() + this.s.renewCooldownMs;
        else this.paused = true;
        this.s.trace?.(`[jobs-servicenow] the sign-in in VS Code's browser did not complete: ${r.reason}. No tab opens again by itself: sign in from the cockpit (Sign in to ServiceNow).`);
        return undefined;
      }
      if (this.paused || !this.everUsed() || !this.available()) return undefined;
      this.s.trace?.(`[jobs-servicenow] the session is gone; ${mode === 'window' ? 'opening the login window' : 'renewing it in a hidden window'}`);
      return this.login({ silentFirst: mode === 'silent-then-window' });
    })().finally(() => (this.running = undefined));
    return this.running;
  }
}
