// `jobs github whoami | prs | pr [--json]`: the GitHub client of the extension (extension/src/github), reachable from a terminal.
// It shares the client, the credential order and the PR source with the editor; nothing here starts the sidecar or a model, and
// nothing writes to GitHub. Output: ONE JSON object with --json, a short readable listing without it.
//
//   jobs github whoami [--host ghe.example.test] [--json]
//   jobs github prs    [--repo owner/name] [--host H] [--json]      (every open PR of jobs.repo and jobs.routing.repos, or one repo)
//   jobs github pr     --repo owner/name --pr <n> [--host H] [--json]  (one PR: its facts and the live status)

import { createGitHubClient } from '../../extension/src/github/factory.js';
import { enterpriseHost } from '../../extension/src/githubHost.js';
import { NodeCommandRunner } from '../../extension/src/wizard/nodePorts.js';
import { GuardedRunner } from '../../extension/src/live/allowList.js';
import { nodeRepoHosts } from '../../extension/src/repoHostNode.js';
import { PrSource, repoTargets, targetOf } from '../../extension/src/viewers/prSource.js';
import type { BehaviourResult } from './behaviours.js';
import { parseArgs } from './behaviours.js';
import type { HeadlessConfig } from './config.js';

export const GITHUB_VERBS = ['github'] as const;
export const isGithubVerb = (verb: string | undefined): boolean => verb === 'github';

export const GITHUB_USAGE = `  github whoami   [--host H] [--json]                                    (who is signed in, and which credential answered: env, VS Code, stored token or gh)
  github prs      [--repo owner/name] [--host H] [--json]                (every open PR of the configured repos in ONE GraphQL call each, with its queue state)
  github pr       --repo owner/name --pr <n> [--host H] [--json]         (one PR: facts and live status; read-only)`;

const fail = (json: boolean, message: string): BehaviourResult => ({ exitCode: 1, text: json ? JSON.stringify({ error: message }) : `error: ${message}` });

export async function runGithub(name: string | undefined, argv: string[], config: HeadlessConfig, env: NodeJS.ProcessEnv = process.env): Promise<BehaviourResult> {
  const { flags } = parseArgs(argv);
  const json = flags.json !== undefined && flags.json !== 'false';
  if (name !== 'whoami' && name !== 'prs' && name !== 'pr') return fail(json, `unknown github command '${name ?? ''}'. Use whoami, prs or pr.`);
  const runner = new GuardedRunner(new NodeCommandRunner());
  const gh = createGitHubClient({ runner, cwd: config.workspaceRoot, env, trace: (l) => console.error(l), proxySetting: () => env.JOBS_HTTP_PROXY });
  const defaultHost = enterpriseHost(flags.host) ?? enterpriseHost(config.githubHost) ?? enterpriseHost(env.GH_HOST);
  const host = defaultHost ?? 'github.com';
  // FX7: a bare owner/name takes the host of its checkout's `origin` (the workspace folder, or its child checkouts), then jobs.repo's host, then --host / GH_HOST.
  const hosts = nodeRepoHosts({
    runner,
    roots: () => (config.workspaceRoot ? [config.workspaceRoot] : []),
    routingPaths: () => config.routingRepos.map((r) => r.path),
    configuredRepo: () => config.repo || undefined,
    ghHost: () => defaultHost,
  });

  try {
    if (name === 'whoami') {
      const login = await gh.whoami(host);
      return { exitCode: 0, text: json ? JSON.stringify({ view: 'github-whoami', host, login, credential: gh.sourceOf(host) ?? null }) : `${login} on ${host} (credential: ${gh.sourceOf(host) ?? 'unknown'})` };
    }
    const source = new PrSource({ apiFor: (h) => gh.rest(h), github: gh });
    if (name === 'prs') {
      const names = flags.repo ? [flags.repo] : [config.repo, ...config.routingRepos.map((r) => r.name)];
      await hosts.refresh();
      const targets = repoTargets(names, defaultHost, (n) => hosts.hostFor(n));
      if (targets.length === 0) return fail(json, 'No repository: pass --repo owner/name, or set jobs.repo / jobs.routing.repos.');
      const { listing } = await source.list(targets);
      const errors = listing.groups.filter((g) => g.error).length;
      const text = json
        ? JSON.stringify({ view: 'github-prs', me: listing.me, fetchedAt: listing.fetchedAt, groups: listing.groups })
        : listing.groups.map((g) => `${g.repo}${g.error ? `  ERROR ${g.error}` : ''}\n${g.rows.map((r) => `  #${r.number} ${r.state?.label ?? ''} - ${r.title} (${r.author})`).join('\n')}`).join('\n');
      return { exitCode: errors > 0 && errors === listing.groups.length ? 1 : 0, text };
    }
    // pr
    await hosts.refresh();
    const target = flags.repo ? targetOf(flags.repo.split('/').length === 2 ? (hosts.resolve(flags.repo)?.source === 'checkout' ? hosts.qualify(flags.repo) : defaultHost ? `${defaultHost}/${flags.repo}` : flags.repo) : flags.repo) : undefined;
    const number = Number(flags.pr);
    if (!target || !Number.isInteger(number) || number <= 0) return fail(json, 'Needs --repo owner/name and --pr <number>.');
    const [pull, status] = await Promise.all([source.pull(target, number), source.status(target, number)]);
    return { exitCode: 0, text: json ? JSON.stringify({ view: 'github-pr', repo: target.repoArg, number, pull, status }) : `#${number} ${pull.title} (${pull.author}) - ${status.ci}, ${status.merge}${status.blockers.length ? `; blocked by: ${status.blockers.join('; ')}` : ''}` };
  } catch (err) {
    return fail(json, err instanceof Error ? err.message : String(err));
  }
}
