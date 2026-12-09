// `jobs gh test | hosts | prs | view | diff [--json]`: the J.O.B.S wrapper around the GitHub CLI (extension/src/github/gh.ts) from a terminal,
// the way `jobs jira` wraps Jira. Read-only: every call goes through the live allow-list. ONE JSON object with --json, readable lines without.
// Exit 0, or 1 with `{error, kind}` (kind: missing | not-signed-in | wrong-host | proxy | rate-limit | other).
//
//   jobs gh test  [--json]                                         (gh installed? signed in on which hosts, as whom; exit 1 when nothing works)
//   jobs gh hosts [--json]                                         (the hosts gh is signed in to, with the login)
//   jobs gh prs   [--repo owner/name] [--json]                     (every open PR of jobs.repo and jobs.routing.repos: ONE gh api graphql per repo)
//   jobs gh view  --repo owner/name --pr <n> [--json]              (one PR: facts and live status)
//   jobs gh diff  --repo owner/name --pr <n> [--json]              (the diff, on the repo's own host)

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Gh, GhError } from '../../extension/src/github/gh.js';
import { GuardedRunner } from '../../extension/src/live/allowList.js';
import type { CommandRunner } from '../../extension/src/live/ports.js';
import { checkoutCandidates } from '../../extension/src/repoHost.js';
import { NodeCommandRunner } from '../../extension/src/wizard/nodePorts.js';
import type { BehaviourResult } from './behaviours.js';
import { parseArgs } from './behaviours.js';
import type { HeadlessConfig } from './config.js';

export const isGhVerb = (verb: string | undefined): boolean => verb === 'gh';

export const GH_USAGE = `  gh test         [--json]                                               (is gh installed and signed in; who you are per host; read-only)
  gh hosts        [--json]                                               (the hosts gh is signed in to; read-only)
  gh prs          [--repo owner/name] [--json]                           (every open PR, one gh api graphql per repo; read-only)
  gh view         --repo owner/name --pr <n> [--json]                    (one PR: facts and status; read-only)
  gh diff         --repo owner/name --pr <n> [--json]                    (the diff, on the repo's host; read-only)`;

const VERBS = ['test', 'hosts', 'prs', 'view', 'diff'] as const;

export async function runGh(name: string | undefined, argv: string[], config: HeadlessConfig, env: NodeJS.ProcessEnv = process.env, runner?: CommandRunner): Promise<BehaviourResult> {
  const { flags } = parseArgs(argv);
  const json = flags.json !== undefined && flags.json !== 'false';
  const fail = (message: string, kind: string = 'other'): BehaviourResult => ({ exitCode: 1, text: json ? JSON.stringify({ error: message, kind }) : `error: ${message}` });
  if (!name || !(VERBS as readonly string[]).includes(name)) return fail(`unknown gh command '${name ?? ''}'. Use ${VERBS.join(', ')}.`);
  const roots = config.workspaceRoot ? [config.workspaceRoot] : [];
  const exists = (p: string): Promise<boolean> => fs.stat(p).then(() => true, () => false);
  const gh = new Gh({
    runner: runner ?? new GuardedRunner(new NodeCommandRunner()),
    cwd: config.workspaceRoot,
    trace: (l) => console.error(l),
    configuredRepo: () => config.repo || undefined,
    checkouts: () =>
      checkoutCandidates({
        roots,
        isCheckout: (d) => exists(path.join(d, '.git')),
        listDirs: async (d) => (await fs.readdir(d, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => path.join(d, e.name)),
      }),
  });
  const out = (view: string, data: Record<string, unknown>, line: string): BehaviourResult => ({ exitCode: 0, text: json ? JSON.stringify({ view: `gh-${view}`, ...data }) : line });
  const repo = flags.repo ?? '';
  const number = Number(flags.pr);
  try {
    switch (name) {
      case 'hosts': {
        const hosts = await gh.hosts(true);
        return out('hosts', { hosts }, hosts.map((h) => `${h.host}  ${h.login}${h.ok ? '' : '  (token no longer valid)'}`).join('\n') || 'gh is not signed in to any host');
      }
      case 'test': {
        const hosts = await gh.hosts(true);
        const steps: { host: string; ok: boolean; detail: string }[] = [];
        for (const h of hosts) {
          if (!h.ok) {
            steps.push({ host: h.host, ok: false, detail: 'the saved token is no longer valid' });
            continue;
          }
          try {
            steps.push({ host: h.host, ok: true, detail: `signed in as ${await gh.whoami(h.host)}` });
          } catch (err) {
            steps.push({ host: h.host, ok: false, detail: err instanceof Error ? err.message : String(err) });
          }
        }
        const ok = steps.some((s) => s.ok);
        return { exitCode: ok ? 0 : 1, text: json ? JSON.stringify({ view: 'gh-test', ok, hosts, steps, ...(hosts.length === 0 ? { error: 'gh is not signed in to any host', kind: 'not-signed-in' } : {}) }) : steps.map((s) => `${s.ok ? 'OK    ' : 'FAILED'} ${s.host}: ${s.detail}`).join('\n') || 'FAILED gh is not signed in to any host' };
      }
      case 'prs': {
        const names = repo ? [repo] : [config.repo, ...config.routingRepos.map((r) => r.name)];
        if (names.every((n) => !n)) return fail('No repository: pass --repo owner/name, or set jobs.repo / jobs.routing.repos.');
        const { listing } = await gh.listPrs(names);
        const errors = listing.groups.filter((g) => g.error).length;
        const text = json
          ? JSON.stringify({ view: 'gh-prs', me: listing.me, fetchedAt: listing.fetchedAt, groups: listing.groups })
          : listing.groups.map((g) => `${g.repo}${g.error ? `  ERROR ${g.error}` : ''}\n${g.rows.map((r) => `  #${r.number} ${r.title} (${r.author})`).join('\n')}`).join('\n');
        return { exitCode: errors > 0 && errors === listing.groups.length ? 1 : 0, text };
      }
      case 'view': {
        if (!repo || !Number.isInteger(number) || number <= 0) return fail('Needs --repo owner/name and --pr <number>.');
        const { pull, status } = await gh.viewPr(repo, number);
        return out('view', { repo: status.repo, number, pull, status }, `#${number} ${pull.title} (${pull.author}) - ${status.ci}, ${status.merge}${status.blockers.length ? `; blocked by: ${status.blockers.join('; ')}` : ''}`);
      }
      case 'diff': {
        if (!repo || !Number.isInteger(number) || number <= 0) return fail('Needs --repo owner/name and --pr <number>.');
        const diff = await gh.prDiff(repo, number);
        return out('diff', { repo, number, diff }, diff);
      }
    }
    return fail(`unknown gh command '${name}'.`);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), err instanceof GhError ? err.kind : 'other');
  }
}
