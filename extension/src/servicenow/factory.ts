// Builds the one ServiceNow client a host (the editor, the headless CLI) uses, from what that host has. Mirrors jira/factory.ts.
// Settings are read at each call, so a changed setting applies to the next call; the environment is the fallback for each:
//   jobs.servicenow.url           JOBS_SERVICENOW_URL           the instance, like https://<instance>.service-now.com
//   jobs.servicenow.tokenUrl      JOBS_SERVICENOW_TOKENURL      the OAuth token address (default <instance>/oauth_token.do)
//   jobs.servicenow.clientId      JOBS_SERVICENOW_CLIENTID
//   jobs.servicenow.scope         JOBS_SERVICENOW_SCOPE
//   jobs.servicenow.tokenAuth     JOBS_SERVICENOW_TOKENAUTH     body (default) | basic
//   jobs.servicenow.authorizeUrl  JOBS_SERVICENOW_AUTHORIZEURL  your login's sign-in address (default: from the token address)
//   jobs.servicenow.redirectUri   JOBS_SERVICENOW_REDIRECTURI   the redirect address registered for the client (your login)
//   jobs.servicenow.userToken     JOBS_SERVICENOW_USERTOKEN     access (default) | id: which of your login's tokens is sent
//   jobs.servicenow.browserLogin  JOBS_SERVICENOW_BROWSERLOGIN  silent-then-window (default) | window | ask | off: renewing a session
// Who you are is who is signed in (the session); JOBS_SERVICENOW_USER (a user name) overrides it, for a terminal run or a client-credentials
// sign-in, which ServiceNow records as the client's own account.
// Secrets come only from the environment (JOBS_SERVICENOW_CLIENT_SECRET, JOBS_SERVICENOW_TOKEN), SecretStorage or the login's token store,
// never from settings.

import { HttpClient, NodeTransport, type HttpTransport } from '../github/http.js';
import { pace } from '../pace/shared.js';
import type { SecretsPort } from '../github/credentials.js';
import { SnowAuth, SNOW_CLIENT_SECRET_KEY } from './auth.js';
import { normalizeSnowUrl, SnowClient } from './client.js';
import { BrowserLogin, type BrowserLauncher } from './browserLogin.js';
import type { EmbeddedSignIn } from '../browser/embeddedSignIn.js';
import type { SnowSessionStore } from './session.js';
import { SnowLoginFlow, type SnowTokenStore } from './userLogin.js';

export interface SnowClientDeps {
  env?: Record<string, string | undefined>;
  url?: () => string | undefined;
  tokenUrl?: () => string | undefined;
  clientId?: () => string | undefined;
  scope?: () => string | undefined;
  tokenAuth?: () => string | undefined;
  /** A user name that stands for "you" instead of who is signed in (the editor passes none; JOBS_SERVICENOW_USER is the fallback). */
  user?: () => string | undefined;
  authorizeUrl?: () => string | undefined;
  redirectUri?: () => string | undefined;
  userTokenKind?: () => string | undefined;
  secrets?: SecretsPort;
  /** Where your own login's token is kept (SecretStorage in the editor, a private file in a terminal). */
  tokenStore?: SnowTokenStore;
  /** Where your pasted browser session is kept. */
  sessionStore?: SnowSessionStore;
  /** Starts the browser for the J.O.B.S browser login (absent: no browser login on this host). */
  browserLauncher?: BrowserLauncher;
  /** `jobs.servicenow.browserLogin`: silent-then-window (default) | window | ask | off. */
  browserLogin?: () => string | undefined;
  /** The sign-in in VS Code's integrated browser (you sign in there; J.O.B.S takes the session once you are in). */
  embedded?: EmbeddedSignIn;
  /** VS Code `http.proxy` / `http.proxyStrictSSL`. */
  proxySetting?: () => string | undefined;
  strictSsl?: () => boolean | undefined;
  transport?: HttpTransport;
  trace?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export function createSnowClient(d: SnowClientDeps = {}): SnowClient {
  const env = d.env ?? process.env;
  const pick = (setting: (() => string | undefined) | undefined, envKey: string) => (): string | undefined => setting?.()?.trim() || env[envKey]?.trim() || undefined;
  const url = pick(d.url, 'JOBS_SERVICENOW_URL');
  const now = d.now ?? Date.now;
  const transport =
    d.transport ??
    ({
      send: (req) => new NodeTransport({ proxy: { setting: d.proxySetting?.() ?? '', env }, strictSsl: d.strictSsl?.() !== false }).send(req),
    } satisfies HttpTransport);
  const http = new HttpClient({ transport, ...(d.transport ? {} : { pace: { pace: pace(), service: 'servicenow' as const } }), ...(d.sleep ? { sleep: d.sleep } : {}), onRetry: (i) => d.trace?.(`[jobs-servicenow] retry ${i.attempt}: ${i.reason}, waiting ${i.waitMs} ms`) });
  const clientId = pick(d.clientId, 'JOBS_SERVICENOW_CLIENTID');
  const scope = pick(d.scope, 'JOBS_SERVICENOW_SCOPE');
  const tokenAuth = pick(d.tokenAuth, 'JOBS_SERVICENOW_TOKENAUTH');
  const clientSecret = async (): Promise<string | undefined> => env.JOBS_SERVICENOW_CLIENT_SECRET?.trim() || (await d.secrets?.get(SNOW_CLIENT_SECRET_KEY));
  const browser = d.browserLauncher
    ? new BrowserLogin({
        ...(d.embedded ? { embedded: d.embedded } : {}),
        launcher: d.browserLauncher,
        env,
        origin: () => normalizeSnowUrl(url()),
        mode: pick(d.browserLogin, 'JOBS_SERVICENOW_BROWSERLOGIN'),
        ...(d.sleep ? { sleep: d.sleep } : {}),
        ...(d.now ? { now: d.now } : {}),
        ...(d.trace ? { trace: d.trace } : {}),
      })
    : undefined;
  const auth = new SnowAuth({
    http,
    baseUrl: () => normalizeSnowUrl(url()),
    tokenUrl: pick(d.tokenUrl, 'JOBS_SERVICENOW_TOKENURL'),
    clientId,
    scope,
    tokenAuth,
    userTokenKind: pick(d.userTokenKind, 'JOBS_SERVICENOW_USERTOKEN'),
    staticToken: async () => env.JOBS_SERVICENOW_TOKEN,
    clientSecret,
    ...(d.tokenStore ? { userTokens: d.tokenStore } : {}),
    ...(d.sessionStore ? { sessions: d.sessionStore } : {}),
    ...(browser ? { renewSession: () => browser.renew(), renewRefused: () => browser.holdForPerson() } : {}),
    now,
    ...(d.trace ? { trace: d.trace } : {}),
  });
  const authorizeUrl = pick(d.authorizeUrl, 'JOBS_SERVICENOW_AUTHORIZEURL');
  const redirectUri = pick(d.redirectUri, 'JOBS_SERVICENOW_REDIRECTURI');
  const login = new SnowLoginFlow({
    http,
    store: d.tokenStore,
    settings: () => ({ clientId: clientId(), tokenUrl: auth.tokenEndpoint(), authorizeUrl: authorizeUrl(), redirectUri: redirectUri(), scope: scope() }),
    clientSecret,
    tokenAuth,
    now,
    changed: () => auth.reset(),
  });
  return new SnowClient({ http, auth, login, baseUrl: url, user: pick(d.user, 'JOBS_SERVICENOW_USER'), ...(d.sessionStore ? { sessions: d.sessionStore } : {}), ...(browser ? { browser } : {}), ...(d.trace ? { trace: d.trace } : {}) });
}
