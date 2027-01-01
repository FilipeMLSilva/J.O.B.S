// The person's real Copilot budget, in $, from the company developer portal (field spike #12). The portal's $ is the source of truth.
//
// How the portal authenticates (measured in the spike): an OIDC session (authorization code + PKCE, a public client). The page keeps an
// access token (60 minutes) and a refresh token in its sessionStorage; the API takes `Authorization: Bearer`, no cookies. So:
//   - the sign-in (portalLogin.ts) captures the tokens once the person has signed in (in VS Code's integrated browser, else a J.O.B.S-owned
//     browser profile's window);
//   - the tokens live in SecretStorage with the boot stamp (bootStamp.ts: "signed in until the PC shuts down");
//   - a read is a Node `fetch` with the access token; it is refreshed BEFORE it expires (`SKEW_MS`) and once on a 401, with the refresh grant
//     (public client id, no secret, the refresh token is not rotated); a refused refresh means signed out.
//
// Nothing of the company is built in: the portal address, the budget endpoint, the token endpoint and the client id are settings
// (`jobs.budget.portal.*`). A token is never logged, never in a setting, a notification or a snapshot: failures carry a reason and a status
// code only. Failures go to the failure channel (`report`), once per reason until it clears; nothing fails quietly. `vscode`-free.

import { NodeTransport, looksLikeHtml } from '../github/http.js';
import { readStamped, stampValue } from '../servicenow/bootStamp.js';
import type { SecretsRW } from '../servicenow/secretStores.js';

/** Refresh this long before the access token expires. */
export const SKEW_MS = 120_000;

export interface PortalTokens {
  accessToken: string;
  refreshToken?: string;
  /** ms since the epoch. */
  expiresAt: number;
}

export interface PortalTokenStore {
  get(): Promise<PortalTokens | undefined>;
  set(t: PortalTokens): Promise<void>;
  clear(): Promise<void>;
}

export const PORTAL_TOKEN_KEY = 'jobs.secret.devportal-token';

/** SecretStorage, stamped with the boot time like the ServiceNow session: gone after a restart of the PC. */
export function secretPortalStore(secrets: SecretsRW, boot: () => number): PortalTokenStore {
  return {
    async get() {
      const r = readStamped<PortalTokens>(await secrets.get(PORTAL_TOKEN_KEY), boot());
      if (r.stale) await secrets.delete(PORTAL_TOKEN_KEY);
      const v = r.value;
      return v && typeof v.accessToken === 'string' && v.accessToken !== '' && typeof v.expiresAt === 'number' ? v : undefined;
    },
    set: async (t) => void (await secrets.store(PORTAL_TOKEN_KEY, stampValue(t, boot()))),
    clear: async () => void (await secrets.delete(PORTAL_TOKEN_KEY)),
  };
}

/** What the portal is called by: every part is a setting, none has a company value. */
export interface PortalSettings {
  /** The portal's origin, like https://portal.example.test. Empty: not configured. */
  origin: string;
  /** The budget endpoint's path on that origin, like /api/budget (or a whole address, when the page reads its budget from another origin). */
  budgetPath: string;
  /** The token endpoint of the sign-in (for the refresh grant). */
  tokenUrl: string;
  clientId: string;
  /** The page the sign-in opens (its path on the origin). */
  loginPath: string;
}

export interface PortalBudget {
  limit: number;
  consumed: number;
  remaining: number;
  /** The reset date as the portal gives it, when it gives one. */
  resetAt?: string;
  /** When J.O.B.S read it (ms). */
  fetchedAt: number;
}

export type PortalFailure = 'unconfigured' | 'signed-out' | 'refused' | 'unreachable' | 'unreadable';
export type PortalRead = { ok: true; budget: PortalBudget } | { ok: false; reason: PortalFailure; message: string };

/** The part of `fetch` used: a test hands a fake portal (or a loopback server's fetch) in. */
export interface PortalResponse {
  status: number;
  json(): Promise<unknown>;
  /** The answer is a web page (HTML), not data. */
  html?: boolean;
}

/** What a read says when the budget endpoint is a web page: the person gave the page's own address, not the data's. */
export const PORTAL_WEB_PAGE_TEXT =
  'The budget endpoint (jobs.budget.portal.budgetPath) answered with a web page, not the budget data: it is the address of the page you open in a browser. Press Find my budget in the setup wizard with that page\'s link (in the Setup chat: jobsSetupApply key "budgetPage"), and J.O.B.S finds where the page reads your budget.';

/** The budget's whole address: the origin and the path, or the saved address itself when it is a whole one. */
export function budgetUrlOf(s: Pick<PortalSettings, 'origin' | 'budgetPath'>): string {
  const p = s.budgetPath.trim();
  if (/^https?:\/\//i.test(p)) return p;
  return `${s.origin.trim().replace(/\/+$/, '')}/${p.replace(/^\/+/, '')}`;
}
export type PortalTransport = (url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string }) => Promise<PortalResponse>;

export interface PortalClientDeps {
  settings: () => PortalSettings;
  store: PortalTokenStore;
  transport: PortalTransport;
  now?: () => number;
  /** The failure channel (a breakage report, a toast): told once per reason until a read succeeds again. Never carries a token. */
  report?: (reason: PortalFailure, message: string) => void;
  trace?: (line: string) => void;
  /**
   * The re-sign-in, the portal's twin of ServiceNow's renewal: when the session is gone or cannot be renewed it signs in again. the portal page
   * opens in VS Code's integrated browser, where the person signs in (while the SSO cookie holds, nothing is asked). It returns the new tokens, or
   * undefined when it could not (cancelled, timed out, no integrated browser).
   */
  reSignIn?: () => Promise<PortalTokens | undefined>;
  /** After a failed re-sign-in, how long none is tried again. unset (the default), none is tried again until a sign-in works. */
  reSignInCooldownMs?: number;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);
const RESET_FIELDS = ['resetDate', 'nextResetDate', 'resetAt', 'periodEnd', 'nextReset'] as const;

/** The budget from the portal's JSON: limit, consumed, remaining, and a reset date when there is one. Undefined when the numbers are not there. */
export function parseBudget(body: unknown, fetchedAt: number): PortalBudget | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const o = body as Record<string, unknown>;
  const limit = num(o.budgetLimit ?? o.limit);
  const consumed = num(o.consumedAmount ?? o.consumed);
  let remaining = num(o.remainingAmount ?? o.remaining);
  if (limit === undefined) return undefined;
  if (remaining === undefined && consumed !== undefined) remaining = limit - consumed;
  if (remaining === undefined) return undefined;
  const used = consumed ?? limit - remaining;
  const reset = RESET_FIELDS.map((f) => o[f]).find((v) => typeof v === 'string' && v.trim() !== '');
  return { limit, consumed: used, remaining, ...(typeof reset === 'string' ? { resetAt: reset } : {}), fetchedAt };
}

export class PortalClient {
  private told = new Set<PortalFailure>();
  private cooldownUntil = 0;
  /** The unattended sign-in failed; none is tried again until a sign-in works (the person's Sign in to the developer portal). */
  private paused = false;
  private signing: Promise<PortalTokens | undefined> | undefined;

  constructor(private readonly d: PortalClientDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private fail(reason: PortalFailure, message: string): PortalRead {
    if (!this.told.has(reason)) {
      this.told.add(reason);
      try {
        this.d.report?.(reason, message);
      } catch {
        // a report never breaks a read
      }
    }
    this.d.trace?.(`[jobs-budget] the developer portal: ${reason}: ${message}`);
    return { ok: false, reason, message };
  }

  /** The refresh grant. Returns the new tokens, or undefined when the portal refused it (the refresh token is spent or revoked). */
  private async refresh(t: PortalTokens, s: PortalSettings): Promise<PortalTokens | undefined> {
    if (!t.refreshToken || !s.tokenUrl || !s.clientId) return undefined;
    let res: PortalResponse;
    try {
      res = await this.d.transport(s.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({ grant_type: 'refresh_token', client_id: s.clientId, refresh_token: t.refreshToken }).toString(),
      });
    } catch {
      return undefined;
    }
    if (res.status !== 200) return undefined;
    const j = (await res.json().catch(() => undefined)) as { access_token?: unknown; expires_in?: unknown; refresh_token?: unknown } | undefined;
    const expiresIn = num(j?.expires_in);
    if (typeof j?.access_token !== 'string' || j.access_token === '' || expiresIn === undefined) return undefined;
    const next: PortalTokens = { accessToken: j.access_token, expiresAt: this.now() + expiresIn * 1000, ...(typeof j.refresh_token === 'string' && j.refresh_token ? { refreshToken: j.refresh_token } : t.refreshToken ? { refreshToken: t.refreshToken } : {}) };
    await this.d.store.set(next);
    return next;
  }

  /** The silent sign-in, once at a time (calls that arrive together share it) and not again within the cooldown after a failure. Never throws. */
  private async silentSignIn(): Promise<PortalTokens | undefined> {
    if (!this.d.reSignIn) return undefined;
    if (this.signing) return this.signing;
    if (this.paused || this.now() < this.cooldownUntil) return undefined;
    this.signing = (async (): Promise<PortalTokens | undefined> => {
      try {
        const tokens = await this.d.reSignIn!();
        if (tokens) {
          await this.d.store.set(tokens);
          this.d.trace?.('[jobs-budget] the developer portal session was renewed by the stored sign-in');
          return tokens;
        }
      } catch {
        // a failed sign-in is the same as none: signed out, told once
      }
      // Every retry opened another sign-in tab and another "Allow?" a few minutes later; now it waits for the person, who signs in from the cockpit
      if (this.d.reSignInCooldownMs !== undefined) this.cooldownUntil = this.now() + this.d.reSignInCooldownMs;
      else this.paused = true;
      return undefined;
    })().finally(() => {
      this.signing = undefined;
    });
    return this.signing;
  }

  async read(): Promise<PortalRead> {
    const s = this.d.settings();
    if (!s.origin.trim() || !s.budgetPath.trim()) return this.fail('unconfigured', 'The developer portal is not set: jobs.budget.portal.url and jobs.budget.portal.budgetPath.');
    let t = await this.d.store.get();
    if (t) this.paused = false; // a sign-in worked (the person's, or another window's)
    if (!t) t = await this.silentSignIn(); // a restart discards the boot-stamped session: the stored sign-in brings it back
    if (!t) return this.fail('signed-out', 'Not signed in to the developer portal. Run "J.O.B.S: Sign in to the developer portal".');
    if (t.expiresAt - this.now() < SKEW_MS) {
      const next: PortalTokens | undefined = (await this.refresh(t, s)) ?? (await this.silentSignIn());
      if (!next) {
        await this.d.store.clear();
        return this.fail('signed-out', 'The developer portal session ended and could not be renewed. Run "J.O.B.S: Sign in to the developer portal".');
      }
      t = next;
    }
    const url = budgetUrlOf(s);
    let signedIn = false;
    for (let pass = 0; pass < 2; pass++) {
      let res: PortalResponse;
      try {
        res = await this.d.transport(url, { method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${t.accessToken}` } });
      } catch (err) {
        return this.fail('unreachable', `The developer portal could not be reached (${err instanceof Error ? err.name : 'error'}).`);
      }
      if (res.status === 401 && pass === 0) {
        let next: PortalTokens | undefined = await this.refresh(t, s);
        if (!next) signedIn = !!(next = await this.silentSignIn());
        if (!next) {
          await this.d.store.clear();
          return this.fail('signed-out', 'The developer portal refused the session and it could not be renewed. Run "J.O.B.S: Sign in to the developer portal".');
        }
        t = next;
        continue;
      }
      if (res.status === 401 && signedIn) {
        // The sign-in worked and the portal refuses what it gave: another tab at the next read would end the same way, so the person is waited for
        await this.d.store.clear();
        this.paused = true;
        return this.fail('refused', 'The developer portal refused the session of a sign-in that had just worked. Run "J.O.B.S: Sign in to the developer portal".');
      }
      if (res.status !== 200) return this.fail('refused', `The developer portal answered ${res.status} for the budget.`);
      if (res.html) return this.fail('unreadable', PORTAL_WEB_PAGE_TEXT);
      const budget = parseBudget(await res.json().catch(() => undefined), this.now());
      if (!budget) return this.fail('unreadable', 'The developer portal answered, but the budget figures are not in the answer (limit and remaining).');
      this.told.clear(); // it reads again: the next failure is news
      return { ok: true, budget };
    }
    return this.fail('refused', 'The developer portal refused the session.');
  }
}

export interface PortalTransportDeps {
  /** VS Code's `http.proxy` (the same setting every other J.O.B.S transport honours). */
  proxySetting?: () => string | undefined;
  /** VS Code's `http.proxyStrictSSL`; anything but `false` keeps strict checking. */
  strictSsl?: () => boolean | undefined;
}

/** The real transport: the shared HTTP layer (proxy and CA settings honoured, a timeout), never a bare `fetch` (the no-network lint bans it). */
export function makePortalTransport(d: PortalTransportDeps = {}): PortalTransport {
  return async (url, init) => {
    const res = await new NodeTransport({ proxy: { setting: d.proxySetting?.() ?? '', env: process.env }, strictSsl: d.strictSsl?.() !== false }).send({ method: init.method, url, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}), timeoutMs: 20_000 });
    return { status: res.status, json: async () => JSON.parse(res.text) as unknown, ...(looksLikeHtml(res) ? { html: true } : {}) };
  };
}

export const nodeTransport: PortalTransport = makePortalTransport();
