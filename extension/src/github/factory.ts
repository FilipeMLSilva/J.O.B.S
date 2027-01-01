// Builds the one GitHub client a host (the editor or the headless CLI) uses, from what that host has.

import type { CommandRunner } from '../live/ports.js';
import { GitHubClient, type Endpoints } from './client.js';
import { buildChain, envTokenSource, ghTokenSource, secretTokenSource, vscodeTokenSource, type SecretsPort } from './credentials.js';
import { EpisodeReporter } from './episodes.js';
import { resilience } from '../resilience/report.js';
import { HttpClient, NodeTransport, type HttpTransport } from './http.js';
import { pace } from '../pace/shared.js';

export interface GitHubClientDeps {
  /** The guarded `gh` runner: used ONLY for `gh auth token` (the credential fallback). */
  runner?: CommandRunner;
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** VS Code's auth provider; absent outside the editor. */
  vscodeToken?: (host: string) => Promise<string | undefined>;
  secrets?: SecretsPort;
  /** VS Code `http.proxy` / `http.proxyStrictSSL`. */
  proxySetting?: () => string | undefined;
  strictSsl?: () => boolean | undefined;
  transport?: HttpTransport;
  trace?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

/** `JOBS_GITHUB_API_URL=http://127.0.0.1:1234` makes every host's REST and GraphQL calls go to that origin (a stand-in, or an odd proxy). */
export function envEndpoints(env: Record<string, string | undefined>): ((host: string) => Endpoints | undefined) | undefined {
  const base = env.JOBS_GITHUB_API_URL?.trim().replace(/\/+$/, '');
  return base ? () => ({ rest: `${base}/api/v3`, graphql: `${base}/api/graphql` }) : undefined;
}

export function createGitHubClient(d: GitHubClientDeps = {}): GitHubClient {
  const env = d.env ?? process.env;
  const episodes = new EpisodeReporter('github');
  const credentials = buildChain(
    {
    env: envTokenSource(env),
    ...(d.vscodeToken ? { vscode: vscodeTokenSource(d.vscodeToken) } : {}),
    ...(d.secrets ? { secret: secretTokenSource(d.secrets) } : {}),
    ...(d.runner ? { gh: ghTokenSource(d.runner, d.cwd) } : {}),
    },
    (f) => resilience.report({ kind: 'credential_fallback', outcome: 'fell-back', attempts: 1, subject: f.source, via: 'next-source', stage: 'github', sample: f.refused ? 'an earlier source was refused' : 'only gh had a token' }),
  );
  const transport =
    d.transport ??
    ({
      send: (req) => new NodeTransport({ proxy: { setting: d.proxySetting?.() ?? '', env }, strictSsl: d.strictSsl?.() !== false }).send(req),
    } satisfies HttpTransport);
  const http = new HttpClient({ transport, ...(d.transport ? {} : { pace: { pace: pace(), service: 'github' as const } }), ...(d.sleep ? { sleep: d.sleep } : {}), onRetry: (i) => d.trace?.(`[jobs-github] retry ${i.attempt}: ${i.reason}, waiting ${i.waitMs} ms`), onEpisode: (e) => episodes.fromHttp(e) });
  const override = envEndpoints(env);
  return new GitHubClient({ http, credentials, episodes, ...(override ? { endpointOverride: override } : {}), ...(d.trace ? { trace: d.trace } : {}) });
}
