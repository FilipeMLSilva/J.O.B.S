// Builds the one Confluence client a host (the editor, the headless CLI) uses, from what that host has. Mirrors jira/factory.ts.

import type { SecretsPort } from '../github/credentials.js';
import { EpisodeReporter } from '../github/episodes.js';
import { HttpClient, NodeTransport, type HttpTransport } from '../github/http.js';
import { pace } from '../pace/shared.js';
import { resilience } from '../resilience/report.js';
import { ConfluenceClient } from './client.js';
import { buildConfluenceChain, confluenceEnvSource, confluenceSecretSource } from './credentials.js';
import { hostOf, projectMap } from '../projects/projects.js';

export interface ConfluenceClientDeps {
  env?: Record<string, string | undefined>;
  /** `jobs.confluence.url`; read at each call. JOBS_CONFLUENCE_URL is the fallback (headless, sandbox). */
  url?: () => string | undefined;
  /** `jobs.confluence.email` (Cloud basic auth); JOBS_CONFLUENCE_EMAIL is the fallback. */
  email?: () => string | undefined;
  /** `jobs.confluence.allowWrite` / `--allow-write`. Absent or false: every write is refused before anything is sent. */
  allowWrite?: () => boolean;
  secrets?: SecretsPort;
  proxySetting?: () => string | undefined;
  strictSsl?: () => boolean | undefined;
  transport?: HttpTransport;
  trace?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export function createConfluenceClient(d: ConfluenceClientDeps = {}): ConfluenceClient {
  const env = d.env ?? process.env;
  const episodes = new EpisodeReporter('confluence');
  const baseUrl = (): string | undefined => d.url?.()?.trim() || env.JOBS_CONFLUENCE_URL;
  // The shared tokens go to the primary Confluence only; another instance has its own token.
  const primaryHost = (): string => hostOf(baseUrl() || projectMap()?.primaryConfluence() || '');
  const jiraPrimaryHost = (): string => hostOf(projectMap()?.primaryJira() || env.JOBS_JIRA_URL || '');
  const credentials = buildConfluenceChain(
    { env: confluenceEnvSource(env, primaryHost), ...(d.secrets ? { secret: confluenceSecretSource(d.secrets, primaryHost, jiraPrimaryHost) } : {}) },
    (f) => resilience.report({ kind: 'credential_fallback', outcome: 'fell-back', attempts: 1, subject: f.source, via: 'next-source', stage: 'confluence', sample: f.refused ? 'an earlier source was refused' : 'a later source had the token' }),
  );
  const transport =
    d.transport ??
    ({
      send: (req) => new NodeTransport({ proxy: { setting: d.proxySetting?.() ?? '', env }, strictSsl: d.strictSsl?.() !== false }).send(req),
    } satisfies HttpTransport);
  const http = new HttpClient({ transport, ...(d.transport ? {} : { pace: { pace: pace(), service: 'confluence' as const } }), ...(d.sleep ? { sleep: d.sleep } : {}), onRetry: (i) => d.trace?.(`[jobs-confluence] retry ${i.attempt}: ${i.reason}, waiting ${i.waitMs} ms`), onEpisode: (e) => episodes.fromHttp(e) });
  return new ConfluenceClient({
    http,
    credentials,
    episodes,
    baseUrl,
    email: () => d.email?.()?.trim() || env.JOBS_CONFLUENCE_EMAIL,
    allowWrite: () => d.allowWrite?.() === true,
    ...(d.trace ? { trace: d.trace } : {}),
  });
}
