// Builds the one Jira client a host (the editor, the headless CLI) uses, from what that host has. Mirrors github/factory.ts.

import { HostGate, HttpClient, NodeTransport, type HttpTransport } from '../github/http.js';
import type { SecretsPort } from '../github/credentials.js';
import { EpisodeReporter } from '../github/episodes.js';
import { resilience } from '../resilience/report.js';
import { JiraClient } from './client.js';
import { buildJiraChain, jiraEnvSource, jiraSecretSource } from './credentials.js';
import { hostOf, projectMap } from '../projects/projects.js';

/** Every Jira client shares one gate: a 429 cools that Jira down for all of J.O.B.S, and at most 4 requests go to it at once. */
const JIRA_GATE = new HostGate(4);

export interface JiraClientDeps {
  env?: Record<string, string | undefined>;
  /** `jobs.jira.url`; read at each call. The environment's JOBS_JIRA_URL is the fallback (headless, sandbox). */
  url?: () => string | undefined;
  /** `jobs.jira.user` (basic auth); JOBS_JIRA_USER is the fallback. */
  user?: () => string | undefined;
  /** The basic-auth login name on another instance, by host. */
  userFor?: (host: string) => string | undefined;
  secrets?: SecretsPort;
  /** VS Code `http.proxy` / `http.proxyStrictSSL`. */
  proxySetting?: () => string | undefined;
  strictSsl?: () => boolean | undefined;
  transport?: HttpTransport;
  trace?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export function createJiraClient(d: JiraClientDeps = {}): JiraClient {
  const env = d.env ?? process.env;
  const episodes = new EpisodeReporter('jira');
  const baseUrl = (): string | undefined => d.url?.()?.trim() || env.JOBS_JIRA_URL;
  // The shared token and JOBS_JIRA_PAT go to the primary Jira only; another instance has its own token.
  const primaryHost = (): string => hostOf(baseUrl() || projectMap()?.primaryJira() || '');
  const credentials = buildJiraChain(
    { env: jiraEnvSource(env, primaryHost), ...(d.secrets ? { secret: jiraSecretSource(d.secrets, primaryHost) } : {}) },
    (f) => resilience.report({ kind: 'credential_fallback', outcome: 'fell-back', attempts: 1, subject: f.source, via: 'next-source', stage: 'jira', sample: f.refused ? 'an earlier source was refused' : 'a later source had the token' }),
  );
  const transport =
    d.transport ??
    ({
      send: (req) => new NodeTransport({ proxy: { setting: d.proxySetting?.() ?? '', env }, strictSsl: d.strictSsl?.() !== false }).send(req),
    } satisfies HttpTransport);
  const http = new HttpClient({ transport, ...(d.transport ? {} : { gate: JIRA_GATE }), ...(d.sleep ? { sleep: d.sleep } : {}), onRetry: (i) => d.trace?.(`[jobs-jira] retry ${i.attempt}: ${i.reason}, waiting ${i.waitMs} ms`), onEpisode: (e) => episodes.fromHttp(e) });
  return new JiraClient({
    http,
    credentials,
    episodes,
    baseUrl,
    user: () => d.user?.()?.trim() || env.JOBS_JIRA_USER,
    ...(d.userFor ? { userFor: d.userFor } : {}),
    ...(d.trace ? { trace: d.trace } : {}),
  });
}
