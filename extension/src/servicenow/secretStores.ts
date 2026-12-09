// The ServiceNow session and your login's token, kept in SecretStorage and stamped with the boot time (bootStamp.ts): after a restart of the
// PC they are gone, so "signed in until the PC shuts down" is literal. The extension keeps these here, never in a file (no file modes to
// depend on); the terminal, which has no SecretStorage, keeps its own private files (session.ts, userLogin.ts). vscode-free: the secret
// storage is a port, the boot time a function.

import type { SnowSession, SnowSessionStore } from './session.js';
import type { SnowTokenStore, SnowUserToken } from './userLogin.js';
import { readStamped, stampValue } from './bootStamp.js';

export interface SecretsRW {
  get(key: string): PromiseLike<string | undefined>;
  store(key: string, value: string): PromiseLike<void>;
  delete(key: string): PromiseLike<void>;
}

/** SecretStorage key of your own login's token. */
export const SNOW_USER_TOKEN_KEY = 'jobs.secret.servicenow-user-token';
/** SecretStorage key of the browser session. */
export const SNOW_SESSION_KEY = 'jobs.secret.servicenow-session';

async function readKey<T>(secrets: SecretsRW, key: string, boot: () => number, ok: (v: T) => boolean): Promise<T | undefined> {
  const r = readStamped<T>(await secrets.get(key), boot());
  if (r.stale) await secrets.delete(key); // from before this boot (or unreadable): gone
  return r.value !== undefined && ok(r.value) ? r.value : undefined;
}

export function secretSessionStore(secrets: SecretsRW, boot: () => number): SnowSessionStore {
  return {
    get: () => readKey<SnowSession>(secrets, SNOW_SESSION_KEY, boot, (s) => typeof s.cookie === 'string' && s.cookie !== ''),
    set: async (s) => void (await secrets.store(SNOW_SESSION_KEY, stampValue(s, boot()))),
    clear: async () => void (await secrets.delete(SNOW_SESSION_KEY)),
  };
}

export function secretTokenStore(secrets: SecretsRW, boot: () => number): SnowTokenStore {
  return {
    get: () => readKey<SnowUserToken>(secrets, SNOW_USER_TOKEN_KEY, boot, (t) => typeof t.accessToken === 'string' && typeof t.expiresAt === 'number'),
    set: async (t) => void (await secrets.store(SNOW_USER_TOKEN_KEY, stampValue(t, boot()))),
    clear: async () => void (await secrets.delete(SNOW_USER_TOKEN_KEY)),
  };
}

/**
 * The username and PIN the sign-in used to keep. The sign-in no longer types anything, so nothing of the kind is kept:
 * these keys are only deleted (`forgetLegacySignIn`), once per start, so an old PIN does not stay behind in SecretStorage.
 */
export const LEGACY_SIGNIN_KEYS = ['jobs.secret.servicenow-signin-user', 'jobs.secret.servicenow-signin-pin'] as const;

export async function forgetLegacySignIn(secrets: Pick<SecretsRW, 'delete'>): Promise<void> {
  for (const k of LEGACY_SIGNIN_KEYS) await Promise.resolve(secrets.delete(k)).catch(() => undefined);
}
