// Your own ServiceNow login: the OAuth 2.0 authorization-code grant with PKCE (RFC 7636), through the browser and the company sign-in, the
// way `aws sso login` signs in through it. vscode-free.
//
//   1. `startLogin` makes the address to open: the authorize address (`jobs.servicenow.authorizeUrl`; else from the token address,
//      `.../access_token` -> `.../authorize`, `.../oauth_token.do` -> `.../oauth_auth.do`) with the client id, the redirect address registered
//      for that client (`jobs.servicenow.redirectUri`), a PKCE challenge and a state. The verifier and the state stay here (`PendingLogin`).
//   2. The person signs in; the browser ends on the redirect address with `?code=...&state=...`. That page need not load: its address is
//      pasted back. `codeFromRedirect` checks the state and reads the code (or the error the sign-in gave).
//   3. `finishLogin` exchanges the code with the verifier for the tokens, which a `SnowTokenStore` keeps: SecretStorage in the editor, a file
//      only you can read in a terminal (`fileTokenStore`, like the AWS CLI's own cache). A pasted code is useless without the verifier.

import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HttpClient } from '../github/http.js';
import { postToken } from './auth.js';

/** How long a started login may wait for the pasted address. */
export const LOGIN_WAIT_MS = 10 * 60_000;

export interface SnowUserToken {
  accessToken: string;
  idToken?: string;
  refreshToken?: string;
  /** ms since the epoch. */
  expiresAt: number;
  /** Where it was minted, and by which client: a refresh goes back there. */
  tokenUrl: string;
  clientId: string;
}

export interface SnowTokenStore {
  get(): Promise<SnowUserToken | undefined>;
  set(t: SnowUserToken): Promise<void>;
  clear(): Promise<void>;
}

export interface PendingLogin {
  state: string;
  verifier: string;
  redirectUri: string;
  tokenUrl: string;
  clientId: string;
  createdAt: number;
}

export interface LoginSettings {
  clientId?: string;
  tokenUrl: string;
  authorizeUrl?: string;
  redirectUri?: string;
  scope?: string;
}

const b64url = (b: Buffer): string => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The authorize address for a token address, when the pair is one of the two known shapes. */
export function authorizeUrlFor(tokenUrl: string): string | undefined {
  if (/\/access_token$/.test(tokenUrl)) return tokenUrl.replace(/\/access_token$/, '/authorize');
  if (/\/oauth_token\.do$/.test(tokenUrl)) return tokenUrl.replace(/\/oauth_token\.do$/, '/oauth_auth.do');
  return undefined;
}

export function startLogin(s: LoginSettings, now: number, random: (n: number) => Buffer = crypto.randomBytes): { url: string; pending: PendingLogin } {
  const clientId = s.clientId?.trim();
  if (!clientId) throw new Error('Logging in needs the OAuth client id: set jobs.servicenow.clientId (or JOBS_SERVICENOW_CLIENTID).');
  // Without a redirect address the sign-in uses the one registered for the client (RFC 6749 4.1.1), and the code exchange then names none.
  const redirectUri = s.redirectUri?.trim() ?? '';
  const authorize = s.authorizeUrl?.trim() || authorizeUrlFor(s.tokenUrl);
  if (!authorize) throw new Error(`The sign-in address cannot be told from the token address ${s.tokenUrl}: set jobs.servicenow.authorizeUrl.`);
  if (!/^https:\/\//i.test(authorize)) throw new Error(`The sign-in address must start with https://: "${authorize}".`);
  const verifier = b64url(random(32));
  const state = b64url(random(16));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const u = new URL(authorize);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', clientId);
  if (redirectUri) u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('scope', s.scope?.trim() || 'openid');
  u.searchParams.set('state', state);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  return { url: u.toString(), pending: { state, verifier, redirectUri, tokenUrl: s.tokenUrl, clientId, createdAt: now } };
}

/** The code in the address the browser ended on. The state must be the one this login sent (else it is someone else's code). */
export function codeFromRedirect(pasted: string, pending: PendingLogin, now: number): string {
  if (now - pending.createdAt > LOGIN_WAIT_MS) throw new Error('This login was started more than 10 minutes ago. Start it again.');
  let u: URL;
  try {
    u = new URL(pasted.trim());
  } catch {
    throw new Error('Paste the whole address from the browser\'s address bar, starting with http or https.');
  }
  const p = u.search ? u.searchParams : new URLSearchParams(u.hash.replace(/^#/, ''));
  const error = p.get('error');
  if (error) throw new Error(`The sign-in refused the login: ${error.slice(0, 60)}${p.get('error_description') ? ` (${p.get('error_description')!.replace(/\s+/g, ' ').slice(0, 200)})` : ''}.`);
  if (p.get('state') !== pending.state) throw new Error('The address is not the answer to this login (its state differs). Start the login again and paste the address it ends on.');
  const code = p.get('code');
  if (!code) throw new Error('The address has no code in it. Paste the address the browser ended on after signing in.');
  return code;
}

export async function finishLogin(http: HttpClient, pending: PendingLogin, code: string, client: { secret?: string; auth?: string }, now: number): Promise<SnowUserToken> {
  const answer = await postToken(http, pending.tokenUrl, { grant_type: 'authorization_code', code, ...(pending.redirectUri ? { redirect_uri: pending.redirectUri } : {}), code_verifier: pending.verifier }, { id: pending.clientId, ...client });
  return {
    accessToken: answer.accessToken,
    ...(answer.idToken ? { idToken: answer.idToken } : {}),
    ...(answer.refreshToken ? { refreshToken: answer.refreshToken } : {}),
    expiresAt: now + answer.expiresIn * 1000,
    tokenUrl: pending.tokenUrl,
    clientId: pending.clientId,
  };
}

/** Who the token says you are, read from a JWT's payload without checking it (for display only). */
export function tokenSubject(t: SnowUserToken): string | undefined {
  for (const jwt of [t.idToken, t.accessToken]) {
    const part = jwt?.split('.')[1];
    if (!part) continue;
    try {
      const claims = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
      const who = [claims.preferred_username, claims.email, claims.sub].find((v): v is string => typeof v === 'string' && v !== '');
      if (who) return who.slice(0, 120);
    } catch {
      // not a JWT
    }
  }
  return undefined;
}

export function memoryTokenStore(initial?: SnowUserToken): SnowTokenStore & { value: SnowUserToken | undefined } {
  const s = {
    value: initial,
    get: async () => s.value,
    set: async (t: SnowUserToken) => void (s.value = t),
    clear: async () => void (s.value = undefined),
  };
  return s;
}

function writePrivate(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** A file only you can read (0600 in a 0700 folder), like the AWS CLI's `~/.aws/sso/cache`. For the terminal. */
export function fileTokenStore(file: string): SnowTokenStore {
  return {
    get: async () => {
      const t = readJson<SnowUserToken>(file);
      return t && typeof t.accessToken === 'string' && typeof t.expiresAt === 'number' ? t : undefined;
    },
    set: async (t) => writePrivate(file, t),
    clear: async () => fs.rmSync(file, { force: true }),
  };
}

/** The started login of a terminal, kept between `jobs servicenow login` and `jobs servicenow login --redirect-url`. */
export const pendingLoginFile = {
  read: (file: string): PendingLogin | undefined => readJson<PendingLogin>(file),
  write: (file: string, p: PendingLogin): void => writePrivate(file, p),
  clear: (file: string): void => fs.rmSync(file, { force: true }),
};

export interface SnowLoginDeps {
  http: HttpClient;
  store: SnowTokenStore | undefined;
  settings: () => LoginSettings;
  clientSecret: () => Promise<string | undefined>;
  tokenAuth: () => string | undefined;
  now: () => number;
  /** Told when a login is stored or cleared, so a cached client token is not preferred to it. */
  changed?: () => void;
}

export interface SnowLoginStatus {
  loggedIn: boolean;
  who?: string;
  expiresAt?: number;
  refreshable?: boolean;
}

/** The login steps with the host's settings and store: what the commands (editor and terminal) call. */
export class SnowLoginFlow {
  constructor(private readonly d: SnowLoginDeps) {}

  start(): { url: string; pending: PendingLogin } {
    return startLogin(this.d.settings(), this.d.now());
  }

  async finish(pending: PendingLogin, pasted: string): Promise<SnowLoginStatus> {
    if (!this.d.store) throw new Error('This host keeps no ServiceNow login.');
    const code = codeFromRedirect(pasted, pending, this.d.now());
    const t = await finishLogin(this.d.http, pending, code, { secret: (await this.d.clientSecret())?.trim() || undefined, auth: this.d.tokenAuth() }, this.d.now());
    await this.d.store.set(t);
    this.d.changed?.();
    return { loggedIn: true, ...(tokenSubject(t) ? { who: tokenSubject(t) } : {}), expiresAt: t.expiresAt, refreshable: !!t.refreshToken };
  }

  async logout(): Promise<boolean> {
    const had = !!(await this.d.store?.get());
    await this.d.store?.clear();
    this.d.changed?.();
    return had;
  }

  async status(): Promise<SnowLoginStatus> {
    const t = await this.d.store?.get();
    if (!t) return { loggedIn: false };
    return { loggedIn: true, ...(tokenSubject(t) ? { who: tokenSubject(t) } : {}), expiresAt: t.expiresAt, refreshable: !!t.refreshToken };
  }
}
