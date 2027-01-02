// Where J.O.B.S gets the Jira personal access token, in this order (a system owns its credentials):
//   1. `env`      JOBS_JIRA_PAT (headless runs, CI, the sandbox)
//   2. `secret`   SecretStorage `jobs.secret.atlassian-token`: the same box the setup wizard has always put the Atlassian token in, so a
//                 token already stored keeps working. "J.O.B.S: Set Jira token" writes it too.
// It reuses the GitHub credential chain (first answer wins and is remembered; a 401 asks again once; a stored token that changes is read
// at once after `reset()`), keyed by the Jira host. A token is never put in a message, a trace line or a report.

import { CredentialChain, type SecretsPort, type TokenSource } from '../github/credentials.js';

export const JIRA_PAT_SECRET_KEY = 'jobs.secret.atlassian-token';

/** The token of ONE Jira instance (several instances, like Alpha and Beta): `jobs.secret.jira-token@jira.beta.example.net`. */
export const jiraHostSecretKey = (host: string): string => `jobs.secret.jira-token@${host.trim().toLowerCase()}`;

/** The shared key and JOBS_JIRA_PAT belong to the primary Jira; another instance's host never gets them (its own key or nothing). */
const forPrimary = (host: string, primaryHost?: () => string | undefined): boolean => {
  if (!primaryHost || !host) return true; // one instance only, or no address yet
  return host.trim().toLowerCase() === primaryHost()?.trim().toLowerCase(); // an unknown primary matches no host
};

export const jiraEnvSource = (env: Record<string, string | undefined> = process.env, primaryHost?: () => string | undefined): TokenSource => ({
  name: 'env',
  get: async (host) => (forPrimary(host, primaryHost) ? env.JOBS_JIRA_PAT : undefined),
});

export const jiraSecretSource = (secrets: SecretsPort, primaryHost?: () => string | undefined): TokenSource => ({
  name: 'secret',
  get: async (host) => (host ? (await secrets.get(jiraHostSecretKey(host)))?.trim() : undefined) || (forPrimary(host, primaryHost) ? secrets.get(JIRA_PAT_SECRET_KEY) : undefined),
});

export function buildJiraChain(parts: { env?: TokenSource; secret?: TokenSource }, onFallback?: ConstructorParameters<typeof CredentialChain>[1]): CredentialChain {
  return new CredentialChain([parts.env, parts.secret].filter((s): s is TokenSource => s !== undefined), onFallback);
}
