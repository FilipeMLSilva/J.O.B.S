// Where J.O.B.S gets the Confluence token, in this order (a system owns its credentials):
//   1. `env`      JOBS_CONFLUENCE_PAT (Data Center personal access token, sent as Bearer), else JOBS_CONFLUENCE_TOKEN (Cloud API token, sent
//                 as Basic together with JOBS_CONFLUENCE_EMAIL). Headless runs, CI, the sandbox.
//   2. `secret`   SecretStorage `jobs.secret.confluence-token` ("J.O.B.S: Set Confluence token", and the setup wizard's Confluence token), else
//                 The key older wizards used for a separate Confluence token (`jobs.secret.atlassian-confluence-token`), else the Jira
//                 token (`jobs.secret.atlassian-token`). The last is what "Same token as Jira" in the wizard means (Atlassian Cloud, or a site
//                 with one token for both): nothing is copied, so a renewed Jira token is used at once. On Data Center, where a Jira PAT is not
//                 valid for Confluence, the server refuses it and the 401 says to store a Confluence token.
// Same chain as Jira's and GitHub's (first answer wins and is remembered; a 401 asks again once). A token is never put in a message,
// a trace line or a report.

import { CredentialChain, type SecretsPort, type TokenSource } from '../github/credentials.js';
import { JIRA_PAT_SECRET_KEY, jiraHostSecretKey } from '../jira/credentials.js';

export const CONFLUENCE_SECRET_KEY = 'jobs.secret.confluence-token';

/** The token of ONE Confluence instance (several instances): `jobs.secret.confluence-token@confluence.beta.example.net`. */
export const confluenceHostSecretKey = (host: string): string => `jobs.secret.confluence-token@${host.trim().toLowerCase()}`;

const forPrimary = (host: string, primaryHost?: () => string | undefined): boolean => {
  if (!primaryHost || !host) return true; // one instance only, or no address yet
  return host.trim().toLowerCase() === primaryHost()?.trim().toLowerCase(); // an unknown primary matches no host
};

export const confluenceEnvSource = (env: Record<string, string | undefined> = process.env, primaryHost?: () => string | undefined): TokenSource => ({
  name: 'env',
  get: async (host) => (forPrimary(host, primaryHost) ? env.JOBS_CONFLUENCE_PAT?.trim() || env.JOBS_CONFLUENCE_TOKEN?.trim() || undefined : undefined),
});

/** Where the setup wizard kept a separate Confluence token before it used CONFLUENCE_SECRET_KEY. Read only, as a fallback. */
export const LEGACY_WIZARD_CONFLUENCE_SECRET_KEY = 'jobs.secret.atlassian-confluence-token';

/**
 * An instance's own token first (the Confluence one, then the Jira one of the same host: Alpha serves both from one host); the shared keys
 * only for the primary Confluence, so a Beta host never receives the Alpha token.
 */
export const confluenceSecretSource = (secrets: SecretsPort, primaryHost?: () => string | undefined, jiraPrimaryHost?: () => string | undefined): TokenSource => ({
  name: 'secret',
  get: async (host) => {
    const own = host ? [confluenceHostSecretKey(host), jiraHostSecretKey(host)] : [];
    const primary = forPrimary(host, primaryHost);
    // The shared Jira token goes to a Confluence host only when that host IS the primary Jira host (one site serving both); a different host never gets it.
    const jiraShared = jiraPrimaryHost === undefined || (!!host && host.trim().toLowerCase() === (jiraPrimaryHost() ?? '').trim().toLowerCase());
    for (const key of [...own, ...(primary ? [CONFLUENCE_SECRET_KEY, LEGACY_WIZARD_CONFLUENCE_SECRET_KEY, ...(jiraShared ? [JIRA_PAT_SECRET_KEY] : [])] : [])]) {
      const v = (await secrets.get(key))?.trim();
      if (v) return v;
    }
    return undefined;
  },
});

export function buildConfluenceChain(parts: { env?: TokenSource; secret?: TokenSource }, onFallback?: ConstructorParameters<typeof CredentialChain>[1]): CredentialChain {
  return new CredentialChain([parts.env, parts.secret].filter((s): s is TokenSource => s !== undefined), onFallback);
}

/** True when a Confluence token is available from any source (the env override or SecretStorage). Read at the start of a research run so the source says "Set Confluence token" in words instead of listing errors. */
export async function confluenceTokenPresent(parts: { env?: TokenSource; secret?: TokenSource }, host = 'confluence'): Promise<boolean> {
  for (const s of [parts.env, parts.secret]) {
    if (!s) continue;
    try {
      if ((await s.get(host))?.trim()) return true;
    } catch {
      // a source that throws has no token
    }
  }
  return false;
}
