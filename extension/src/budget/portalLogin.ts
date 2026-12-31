// The developer portal sign-in. the person signs in THEMSELVES; J.O.B.S only watches and takes the portal's session once they are in.
// Nothing is typed for them, and no username, PIN or YubiKey code is asked, read or kept.
//
// In VS Code the portal page opens in a tab of VS Code's integrated browser (browser/embeddedSignIn.ts: `portalSignInTarget`). Only when that
// browser's tools are missing does J.O.B.S open its OWN browser profile (never yours), Chrome over `--remote-debugging-pipe`, in a visible window
// where the person signs in (`portalSignIn`). While the company's SSO cookie holds, either signs in with no input at all.
//
// What is read at the end: the portal is an OIDC single-page app, so its sessionStorage (`access_token`, `refresh_token`, `expires_at`), not
// cookies. The page expression that reads it holds no secret; the answer is held in memory, handed to the token store and never traced. The
// browser process is ours and is always closed. vscode-free; the browser is injected.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { signInFailureText, type EmbeddedSignIn, type SignInFailure, type SignInTarget } from '../browser/embeddedSignIn.js';
import { browserProfileDir, Cdp, findBrowser, type BrowserLauncher } from '../servicenow/browserLogin.js';
import type { PortalTokens } from './portal.js';

/** The window's page for the budget discovery (portalDiscovery.ts): one CDP session that stays attached, and its events. */
export interface PortalPage {
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  onEvent(listener: (method: string, params: Record<string, unknown>) => void): void;
}

export type PortalLoginFailure = 'timeout' | 'no-browser' | 'not-configured' | SignInFailure;
export type PortalLoginOutcome = { ok: true; tokens: PortalTokens } | { ok: false; reason: PortalLoginFailure; detail?: string };

export const PORTAL_SERVICE = 'the developer portal';

export const PORTAL_REASON_TEXT: Record<'timeout' | 'no-browser' | 'not-configured', string> = {
  timeout: 'No signed-in developer portal page appeared in time. Run the sign-in again and sign in in the page J.O.B.S opens.',
  'no-browser': 'No Chrome, Edge or Chromium was found. Set JOBS_SERVICENOW_BROWSER to the browser program to use.',
  'not-configured': 'The developer portal address is not set: jobs.budget.portal.url.',
};

/** A failed sign-in in a sentence. */
export function portalFailureText(out: { reason: PortalLoginFailure; detail?: string }): string {
  if (out.reason === 'no-browser' || out.reason === 'not-configured') return out.detail ?? PORTAL_REASON_TEXT[out.reason];
  return out.reason === 'timeout' && !out.detail ? PORTAL_REASON_TEXT.timeout : signInFailureText(PORTAL_SERVICE, { reason: out.reason, ...(out.detail ? { detail: out.detail } : {}) });
}

/** J.O.B.S's browser profile for the portal: its own folder next to the ServiceNow one (JOBS_DEVPORTAL_BROWSERPROFILE overrides). */
export function portalProfileDir(env: Record<string, string | undefined>): string {
  return env.JOBS_DEVPORTAL_BROWSERPROFILE?.trim() || path.join(path.dirname(browserProfileDir(env)), 'devportal-chrome');
}

/** In the page: the OIDC session the portal's page keeps. Holds no secret; the answer carries the tokens. */
export const TOKEN_PROBE =
  '/*jobs:portal-token*/ (() => { try { const g = (k) => sessionStorage.getItem(k) || localStorage.getItem(k); return { at: g("access_token"), rt: g("refresh_token"), exp: g("expires_at") }; } catch { return {}; } })()';

/** In the page: the portal holds an access token. */
export const TOKEN_READY = '(() => { try { return !!(sessionStorage.getItem("access_token") || localStorage.getItem("access_token")); } catch { return false; } })()';

/** angular-oauth2-oidc stores `expires_at` as epoch milliseconds; a value in seconds is told apart by its size. */
export function expiryMs(raw: unknown, now: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return now + 55 * 60_000; // unknown: assume most of the 60 minutes
  return n < 1e11 ? n * 1000 : n;
}

/** The tokens from TOKEN_PROBE's answer (`at`, `rt`, `exp`), or undefined without an access token. */
export function tokensFrom(v: { at?: unknown; rt?: unknown; exp?: unknown } | undefined, now: number): PortalTokens | undefined {
  const at = typeof v?.at === 'string' ? v.at : '';
  if (!at) return undefined;
  return { accessToken: at, expiresAt: expiryMs(v?.exp, now), ...(typeof v?.rt === 'string' && v.rt ? { refreshToken: v.rt } : {}) };
}

const onOrigin = (url: string, origin: string): boolean => url === origin || url.startsWith(`${origin}/`) || url.startsWith(`${origin}?`) || url.startsWith(`${origin}#`);

const pageUrl = (origin: string, loginPath: string): string => `${origin.replace(/\/+$/, '')}/${loginPath.replace(/^\/+/, '')}`;

/** The portal sign-in in VS Code's integrated browser: the page opens, the person signs in, the capture reads the session's tokens. */
export function portalSignInTarget(origin: string, loginPath: string, now: () => number = Date.now): SignInTarget<PortalTokens> {
  const o = origin.replace(/\/+$/, '');
  return {
    service: PORTAL_SERVICE,
    url: pageUrl(o, loginPath),
    onTarget: (url) => onOrigin(url, o),
    captureCode: [
      `await page.waitForFunction(${JSON.stringify(TOKEN_READY)}, null, { timeout: 15000 }).catch(() => undefined);`,
      `const t = await page.evaluate(${JSON.stringify(TOKEN_PROBE)});`,
      'return t && t.at ? { signedIn: true, at: t.at, rt: t.rt, exp: t.exp } : { signedIn: false };',
    ].join('\n'),
    captureTimeoutMs: 25_000,
    parse: (answer) => {
      const a = (answer ?? {}) as { signedIn?: unknown; at?: unknown; rt?: unknown; exp?: unknown };
      return a.signedIn === true ? tokensFrom(a, now()) : undefined;
    },
  };
}

/** The fallback window's arguments: a visible window of J.O.B.S's own profile, for the person to sign in. */
export function portalWindowArgs(profileDir: string, url: string): string[] {
  return ['--remote-debugging-pipe', `--user-data-dir=${profileDir}`, '--no-first-run', '--no-default-browser-check', '--new-window', url];
}

export interface PortalLoginOptions {
  launcher: BrowserLauncher;
  executable: string;
  profileDir: string;
  /** The portal's origin and the path of the page to open. */
  origin: string;
  loginPath: string;
  /** How long the person has to sign in (default 5 minutes). */
  waitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  /** Told what the window shows, never a value. */
  trace?: (line: string) => void;
  /** Given the window's page once, as soon as it is there (before the sign-in), so its network traffic is seen from the start. */
  watch?: (page: PortalPage) => Promise<void>;
  /** Run once signed in, before the browser closes (the budget discovery waits for the budget answer here). */
  afterSignIn?: (tokens: PortalTokens) => Promise<void>;
}

/** J.O.B.S's own window (the fallback): opens the page, the person signs in, and the session's tokens are read once the portal holds them. */
export async function portalSignIn(o: PortalLoginOptions): Promise<PortalLoginOutcome> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const origin = o.origin.replace(/\/+$/, '');
  fs.mkdirSync(o.profileDir, { recursive: true, mode: 0o700 });
  const pipes = o.launcher.launch(o.executable, portalWindowArgs(o.profileDir, pageUrl(origin, o.loginPath)));
  const cdp = new Cdp(pipes);
  let last = '';
  const seen = (line: string): void => {
    if (line === last) return;
    last = line;
    o.trace?.(`[jobs-budget] portal sign-in: ${line}`);
  };
  let watching = false;
  const watchPage = async (targetId: string): Promise<void> => {
    if (!o.watch || watching) return;
    watching = true;
    try {
      const sid = ((await cdp.send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId: string }).sessionId;
      await o.watch({
        send: (method, params) => cdp.send(method, params ?? {}, sid),
        onEvent: (listener) => void cdp.onEvent((method, params, from) => from === sid && listener(method, params)),
      });
    } catch {
      watching = false; // tried again at the next look
    }
  };
  const pages = async (): Promise<{ type: string; url: string; targetId: string }[]> => {
    try {
      return (((await cdp.send('Target.getTargets')).targetInfos as { type: string; url: string; targetId: string }[]) ?? []).filter((t) => t.type === 'page');
    } catch {
      return [];
    }
  };
  try {
    if (o.watch) {
      const [p] = await pages();
      if (p) await watchPage(p.targetId);
    }
    const deadline = now() + (o.waitMs ?? 5 * 60_000);
    while (now() < deadline && !cdp.isClosed) {
      await sleep(o.pollMs ?? 1000);
      const [page] = await pages();
      if (!page) {
        seen('waiting for the window');
        continue;
      }
      await watchPage(page.targetId);
      if (!onOrigin(page.url, origin)) {
        seen('waiting for you to sign in');
        continue;
      }
      let sessionId: string;
      try {
        sessionId = ((await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true })) as { sessionId: string }).sessionId;
      } catch {
        continue;
      }
      try {
        const r = (await cdp.send('Runtime.evaluate', { expression: TOKEN_PROBE, awaitPromise: true, returnByValue: true }, sessionId)) as { result?: { value?: { at?: unknown; rt?: unknown; exp?: unknown } } };
        const tokens = tokensFrom(r.result?.value, now());
        seen(tokens ? 'signed in' : 'the portal is loading');
        if (tokens) {
          if (o.afterSignIn) await o.afterSignIn(tokens).catch(() => undefined);
          return { ok: true, tokens };
        }
      } catch {
        // the page is still navigating
      } finally {
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => undefined);
      }
    }
    return { ok: false, reason: 'timeout' };
  } finally {
    await cdp.send('Browser.close').catch(() => undefined);
    pipes.kill();
  }
}

/** What the host gives the portal sign-in: the integrated browser, the fallback browser, and the portal settings. */
export interface PortalLoginSettings {
  launcher: BrowserLauncher;
  env: Record<string, string | undefined>;
  origin: () => string;
  loginPath: () => string;
  /** VS Code's integrated browser; used whenever its tools are there. */
  embedded?: EmbeddedSignIn;
  trace?: (line: string) => void;
  exists?: (p: string) => boolean;
}

/** What the budget discovery adds to a sign-in: its two hooks, and (for a test) the clock. */
export type PortalLoginExtras = Partial<Pick<PortalLoginOptions, 'watch' | 'afterSignIn' | 'now' | 'sleep' | 'pollMs' | 'waitMs'>>;

/** The sign-in in VS Code's integrated browser only; undefined when its tools are not there (a background renewal opens no window). */
export async function portalEmbeddedLogin(s: Pick<PortalLoginSettings, 'origin' | 'loginPath' | 'embedded'>, now: () => number = Date.now, opts: { quietOnly?: boolean } = {}): Promise<PortalLoginOutcome | undefined> {
  const origin = s.origin().trim();
  if (!origin) return { ok: false, reason: 'not-configured' };
  if (!s.embedded?.available()) return undefined;
  const r = await s.embedded.signIn(portalSignInTarget(origin, s.loginPath(), now), opts.quietOnly ? { quietOnly: true } : undefined);
  return r.ok ? { ok: true, tokens: r.value } : { ok: false, reason: r.reason, ...(r.detail ? { detail: r.detail } : {}) };
}

/** The sign-in: VS Code's integrated browser when its tools are there (and no traffic is to be watched), else J.O.B.S's own window. */
export async function runPortalLogin(s: PortalLoginSettings, extras: PortalLoginExtras = {}): Promise<PortalLoginOutcome> {
  const origin = s.origin().trim();
  if (!origin) return { ok: false, reason: 'not-configured' };
  if (!extras.watch) {
    const embedded = await portalEmbeddedLogin(s, extras.now);
    if (embedded) return embedded;
  }
  const executable = findBrowser(s.env, s.exists);
  if (!executable) return { ok: false, reason: 'no-browser' };
  return portalSignIn({
    launcher: s.launcher,
    executable,
    profileDir: portalProfileDir(s.env),
    origin,
    loginPath: s.loginPath(),
    ...(s.trace ? { trace: s.trace } : {}),
    ...extras,
  });
}
