// How J.O.B.S signs in to ServiceNow. A system owns its credentials; in this order:
//   1. `token`  JOBS_SERVICENOW_TOKEN: a bearer token minted elsewhere (headless runs, CI). Used as given; a 401 is final.
//   2. `user`   your own login (`jobs servicenow login`, "J.O.B.S: Log in to ServiceNow"): the OAuth authorization-code grant with PKCE,
//               through the browser and the company sign-in (userLogin.ts). The stored token is refreshed with its refresh token when it
//               expires or is refused once; without one, the login is asked for again.
//   3. `oauth`  the OAuth 2.0 client-credentials grant: client id (`jobs.servicenow.clientId`, else JOBS_SERVICENOW_CLIENTID) and client
//               secret (JOBS_SERVICENOW_CLIENT_SECRET, else SecretStorage `jobs.secret.servicenow-client-secret`) are POSTed to the token
//               address (`jobs.servicenow.tokenUrl`; default `<instance>/oauth_token.do`). The token is kept until shortly before it
//               expires and minted again on a 401 once.
// `jobs.servicenow.tokenAuth: basic` sends the client as HTTP basic instead of in the form (some identity providers want that).
// A secret or a token is never put in a message, a trace line or a report: only the source's name and the token address's host.

import { HttpClient, looksLikeHtml } from '../github/http.js';
import { SnowHtmlError, SnowLoginNeeded, SnowNotConfigured, SnowNotJsonError, SnowTokenError } from './errors.js';
import { mergeSetCookie, type SnowSession, type SnowSessionStore } from './session.js';
import type { SnowTokenSource } from './types.js';
import type { SnowTokenStore, SnowUserToken } from './userLogin.js';

export const SNOW_CLIENT_SECRET_KEY = 'jobs.secret.servicenow-client-secret';

/** A token is minted (or refreshed) again this long before it is said to expire. */
export const EXPIRY_MARGIN_MS = 60_000;
/** ServiceNow's own default token lifetime, used when the answer does not say. */
const DEFAULT_EXPIRES_IN_S = 1800;

export type SnowTokenAuth = 'body' | 'basic';

export interface TokenAnswer {
  accessToken: string;
  idToken?: string;
  refreshToken?: string;
  expiresIn: number;
}

/**
 * One POST to a token address (any grant), with the client authenticated in the form or as HTTP basic. The answer's tokens, or a
 * `SnowTokenError` naming the OAuth error (never the secret). A web page where JSON belongs is named as such.
 */
export async function postToken(http: HttpClient, url: string, grant: Record<string, string>, client: { id: string; secret?: string; auth?: string }): Promise<TokenAnswer> {
  if (!/^https?:\/\//i.test(url)) throw new Error(`The ServiceNow token address must start with https:// (or http://): "${url}". Check jobs.servicenow.tokenUrl.`);
  const host = new URL(url).host;
  const basic = (client.auth ?? '').trim().toLowerCase() === 'basic' && !!client.secret;
  const form = new URLSearchParams(grant);
  if (!basic) {
    form.set('client_id', client.id);
    if (client.secret) form.set('client_secret', client.secret);
  }
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  if (basic) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret!)}`).toString('base64')}`;
  // A code or a refresh token works once: a token request is never sent twice.
  const res = await http.request({ method: 'POST', url, headers, body: form.toString(), retries: 0 });
  if (looksLikeHtml(res)) throw new SnowHtmlError(host, res.status);
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(res.text) as Record<string, unknown>;
  } catch {
    if (res.status >= 200 && res.status < 300) throw new SnowNotJsonError(host, res.status);
    throw new SnowTokenError(host, res.status);
  }
  const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
  if (res.status < 200 || res.status >= 300 || !accessToken) {
    const code = typeof body.error === 'string' ? body.error.slice(0, 60) : undefined;
    const detail = typeof body.error_description === 'string' ? body.error_description.replace(/\s+/g, ' ').slice(0, 200) : undefined;
    throw new SnowTokenError(host, res.status, code, detail);
  }
  const expiresIn = Number(body.expires_in);
  return {
    accessToken,
    ...(typeof body.id_token === 'string' && body.id_token ? { idToken: body.id_token } : {}),
    ...(typeof body.refresh_token === 'string' && body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_S,
  };
}

export interface SnowAuthOptions {
  http: HttpClient;
  /** The instance origin, already normalised; '' when not set. */
  baseUrl: () => string;
  tokenUrl?: () => string | undefined;
  clientId?: () => string | undefined;
  scope?: () => string | undefined;
  tokenAuth?: () => string | undefined;
  /** `jobs.servicenow.userToken`: `access` (default) or `id`, which of your login's tokens ServiceNow is sent. */
  userTokenKind?: () => string | undefined;
  /** JOBS_SERVICENOW_TOKEN. */
  staticToken?: () => Promise<string | undefined>;
  clientSecret?: () => Promise<string | undefined>;
  /** Where your own login's token is kept. */
  userTokens?: SnowTokenStore;
  /** Where your pasted browser session is kept. */
  sessions?: SnowSessionStore;
  /** A fresh session when it is missing or refused (the J.O.B.S browser login), or undefined when none can be had now. */
  renewSession?: () => Promise<SnowSession | undefined>;
  /** The session it gave was refused at once: nothing opens by itself until the person signs in. */
  renewRefused?: () => void;
  now?: () => number;
  trace?: (line: string) => void;
}

export interface SnowBearer {
  token: string;
  source: SnowTokenSource;
  /** When the token is said to expire (ms since the epoch), when known. */
  expiresAt?: number;
}

/** What one authorised call needs: the headers to send, the source it came from, and (for a bearer) the token to match on a 401. */
export interface SnowAuthz {
  headers: Record<string, string>;
  source: SnowTokenSource;
  expiresAt?: number;
  token?: string;
}

/** A session refused this soon after its sign-in was never good. */
const REFUSED_AGAIN_MS = 10 * 60_000;

export class SnowAuth {
  private cached: (SnowBearer & { expiresAt: number }) | undefined;
  private minting: Promise<SnowBearer> | undefined;
  private refreshing: Promise<SnowBearer> | undefined;
  private cookieTurn: Promise<void> = Promise.resolve();
  /** When the browser last gave a session. */
  private renewedAt: number | undefined;

  constructor(private readonly o: SnowAuthOptions) {}

  private now(): number {
    return this.o.now?.() ?? Date.now();
  }

  /** The address the client credentials (and a login's code) go to. */
  tokenEndpoint(): string {
    const configured = this.o.tokenUrl?.()?.trim();
    if (configured) return configured;
    const base = this.o.baseUrl();
    if (!base) throw new SnowNotConfigured('url');
    return `${base}/oauth_token.do`;
  }

  /** The headers for the next call, from the first credential that applies: a ready token, your session, your login, or the client. */
  async authorize(): Promise<SnowAuthz> {
    const fixed = (await this.o.staticToken?.())?.trim();
    if (fixed) return { headers: { authorization: `Bearer ${fixed}` }, source: 'token', token: fixed };
    let session = await this.o.sessions?.get();
    // No session, and nothing else to sign in with: renew it through the browser login (when you have used it before).
    if (!session && this.o.renewSession && !(await this.o.userTokens?.get()) && !this.o.clientId?.()?.trim()) session = await this.renew();
    if (session) {
      const headers: Record<string, string> = { cookie: session.cookie };
      if (session.userToken) headers['x-usertoken'] = session.userToken;
      return { headers, source: 'session' };
    }
    const b = await this.bearer();
    return { headers: { authorization: `Bearer ${b.token}` }, source: b.source, ...(b.expiresAt ? { expiresAt: b.expiresAt } : {}), token: b.token };
  }

  /**
   * A response to a call made with your session renewed some of its cookies (ServiceNow rotates them): the stored session follows, as a
   * browser's would, so the next call does not send the old ones and look signed out.
   */
  absorbCookies(setCookie: string): Promise<void> {
    // One merge at a time: calls that answer together each read the result of the one before, so a later write never puts a cookie
    // another response just renewed back to its old (rotated, now refused) value
    const turn = this.cookieTurn.then(async () => {
      const session = await this.o.sessions?.get();
      if (!session) return;
      const cookie = mergeSetCookie(session.cookie, setCookie, this.now());
      if (cookie) await this.o.sessions!.set({ ...session, cookie });
    });
    this.cookieTurn = turn.catch(() => undefined);
    return turn;
  }

  private async renew(): Promise<SnowSession | undefined> {
    const s = await this.o.renewSession?.();
    if (s) {
      this.renewedAt = this.now();
      await this.o.sessions?.set(s);
      this.o.trace?.('[jobs-servicenow] the session was renewed through the browser login');
    }
    return s;
  }

  /** The bearer token for the next call (a ready token, your login, or the client). Session auth goes through `authorize`. */
  async bearer(): Promise<SnowBearer> {
    const fixed = (await this.o.staticToken?.())?.trim();
    if (fixed) return { token: fixed, source: 'token' };
    const user = await this.o.userTokens?.get();
    if (user) return this.userBearer(user);
    if (this.cached && this.cached.expiresAt - EXPIRY_MARGIN_MS > this.now()) return { token: this.cached.token, source: this.cached.source, expiresAt: this.cached.expiresAt };
    // Calls that arrive together share one token request.
    this.minting ??= this.mint().finally(() => (this.minting = undefined));
    return this.minting;
  }

  private pick(t: SnowUserToken): string {
    const kind = (this.o.userTokenKind?.() ?? '').trim().toLowerCase();
    if (kind === 'id') {
      if (!t.idToken) throw new Error('jobs.servicenow.userToken is "id", but your login returned no ID token (ask for the openid scope).');
      return t.idToken;
    }
    return t.accessToken;
  }

  private async userBearer(t: SnowUserToken): Promise<SnowBearer> {
    if (t.expiresAt - EXPIRY_MARGIN_MS > this.now()) return { token: this.pick(t), source: 'user', expiresAt: t.expiresAt };
    return this.refreshUser(t);
  }

  /** Your login's token with its refresh token; a login is needed again when there is none or it is refused. */
  private refreshUser(t: SnowUserToken): Promise<SnowBearer> {
    this.refreshing ??= (async (): Promise<SnowBearer> => {
      if (!t.refreshToken) throw new SnowLoginNeeded('expired');
      let answer: TokenAnswer;
      try {
        answer = await postToken(this.o.http, t.tokenUrl, { grant_type: 'refresh_token', refresh_token: t.refreshToken }, { id: t.clientId, secret: (await this.o.clientSecret?.())?.trim() || undefined, auth: this.o.tokenAuth?.() });
      } catch (err) {
        if (err instanceof SnowTokenError) {
          await this.o.userTokens?.clear();
          throw new SnowLoginNeeded('refused');
        }
        throw err;
      }
      const next: SnowUserToken = { ...t, accessToken: answer.accessToken, ...(answer.idToken ? { idToken: answer.idToken } : {}), refreshToken: answer.refreshToken ?? t.refreshToken, expiresAt: this.now() + answer.expiresIn * 1000 };
      await this.o.userTokens?.set(next);
      this.o.trace?.(`[jobs-servicenow] your login was refreshed (token for ${Math.round(answer.expiresIn / 60)} min)`);
      return { token: this.pick(next), source: 'user', expiresAt: next.expiresAt };
    })().finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  /**
   * A 401 came back with this credential. The client token is forgotten (minted again next time); your login is refreshed; a dead session is
   * cleared. True when the call may be tried once more.
   */
  async invalidate(failed: SnowAuthz): Promise<boolean> {
    if (failed.source === 'oauth') {
      if (this.cached?.token === failed.token) this.cached = undefined;
      return true;
    }
    if (failed.source === 'user') {
      const t = await this.o.userTokens?.get();
      if (!t?.refreshToken) throw new SnowLoginNeeded('refused');
      await this.refreshUser({ ...t, expiresAt: 0 });
      return true;
    }
    if (failed.source === 'session') {
      // A call sent before the session was renewed comes back refused: the new one stands, and the call is tried with it
      const held = await this.o.sessions?.get();
      if (held && held.cookie !== failed.headers['cookie']) return true;
      await this.o.sessions?.clear();
      // The sign-in worked and ServiceNow refuses what it gave: another tab would end the same way, so the person is waited for
      if (this.renewedAt !== undefined && this.now() - this.renewedAt < REFUSED_AGAIN_MS) {
        this.renewedAt = undefined;
        this.o.renewRefused?.();
        this.o.trace?.('[jobs-servicenow] the session of the last sign-in was refused at once; no tab opens again by itself: sign in from the cockpit (Sign in to ServiceNow)');
        return false;
      }
      // A refused session is renewed once through the browser login (hidden first, then a window, per jobs.servicenow.browserLogin).
      return !!(await this.renew());
    }
    return false;
  }

  /** A setting or the secret changed: start again. */
  reset(): void {
    this.cached = undefined;
  }

  private async mint(): Promise<SnowBearer> {
    const clientId = this.o.clientId?.()?.trim();
    if (!clientId) throw new SnowNotConfigured('client-id');
    const secret = (await this.o.clientSecret?.())?.trim();
    if (!secret) throw new SnowNotConfigured('client-secret');
    const url = this.tokenEndpoint();
    const scope = this.o.scope?.()?.trim();
    const answer = await postToken(this.o.http, url, { grant_type: 'client_credentials', ...(scope ? { scope } : {}) }, { id: clientId, secret, auth: this.o.tokenAuth?.() });
    const expiresAt = this.now() + answer.expiresIn * 1000;
    this.cached = { token: answer.accessToken, source: 'oauth', expiresAt };
    this.o.trace?.(`[jobs-servicenow] signed in with the OAuth client at ${new URL(url).host} (token for ${Math.round(answer.expiresIn / 60)} min)`);
    return { token: answer.accessToken, source: 'oauth', expiresAt };
  }
}
