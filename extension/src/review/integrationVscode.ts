//

import * as os from 'node:os';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { CheckoutReader } from './checkout.js';
import { integrationEvidence, ownerName, WORKTREE_PREFIX, type IntegrationEvidence, type IntegrationPorts, type ReviewPr } from './integration.js';
import type { PrDiffPort } from './ports.js';
import type { PrOwnership } from './prSession.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { discoverCheckouts } from '../devagent/pipeline/repoDiscover.js';
import { DEFAULT_CHECK_TIMEOUT_MS, ProcessCheckRunner, resolveRepoCommands, runConfiguredChecks } from '../devagent/pipeline/checks.js';
import { makeInstaller } from '../devagent/pipeline/install.js';
import { readRouting } from '../live/settings.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';

/** The most sibling pull requests checked out with one review. */
export const MAX_SIBLINGS = 4;

export interface IntegrationWiring {
  sidecar: { request<T = unknown>(method: string, params: unknown): Promise<T> };
  storagePath: string;
  diffs: PrDiffPort;
  /** The other open pull requests of a ticket (the cockpit's listing and `gh search`); absent: no siblings. */
  siblings?: () => ((key: string) => Promise<{ repo: string; number: number }[]>) | undefined;
  /** Whose pull request it is and its GitHub CI results (hardline no-foreign-code-exec). Absent: every pull request is treated as someone else's (nothing of it is run). */
  facts?: () => ((repo: string, number: number) => { ownership: PrOwnership; ci?: { state: string; checks: { name: string; conclusion: string | null }[] } }) | undefined;
  trace?: (line: string) => void;
}

/** The engine's `integration` dependency. */
export function reviewIntegration(w: IntegrationWiring): (pr: { repo: string; number: number; key: string; diff: string; keep?: boolean }) => Promise<IntegrationEvidence> {
  const trace = w.trace ?? ((l: string) => console.log(l));
  const runner = new NodeCommandRunner();
  const checks = new ProcessCheckRunner();
  const tmp = os.tmpdir();
  const commandsFor = (repo: string, root: string) =>
    resolveRepoCommands({
      repo: ownerName(repo),
      profileDirs: [join(w.storagePath, 'repos')],
      checksConfig: vscode.workspace.getConfiguration('jobs.checks').get('repos'),
      probe: async () => (await w.sidecar.request<{ probe?: { buildCommand?: string | null; testCommand?: string | null } }>('route/probe', { repo: ownerName(repo), path: root })).probe,
    });
  const ports = (repo: string): IntegrationPorts => ({
    git: (cwd, args) => runner.run('git', args, { cwd }),
    checkoutOf: async (name) => {
      const routing = readRouting();
      const found = await discoverCheckouts(
        { folders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath), routing: routing.repos as never, ...(routing.defaultRepo ? { defaultRepo: routing.defaultRepo } : {}) },
        runner,
      );
      return found.find((c) => c.key === name.toLowerCase())?.path;
    },
    tmpRoot: () => tmp,
    install: makeInstaller({ runner: checks, commands: (root) => commandsFor(repo, root), trace }),
    commands: commandsFor,
    runChecks: (cmds, root) => runConfiguredChecks(cmds, root, checks, DEFAULT_CHECK_TIMEOUT_MS, { at: 'the review worktree', trace }),
    readerFor: (root) => new CheckoutReader([root]),
    removeDir: async (path) => {
      if (!path.startsWith(join(tmp, WORKTREE_PREFIX))) return; // only a folder J.O.B.S made
      await fsp.rm(path, { recursive: true, force: true });
    },
    trace,
  });
  return async (pr) => {
    const main: ReviewPr = { repo: pr.repo, number: pr.number, diff: pr.diff };
    const siblings: ReviewPr[] = [];
    const lookup = w.siblings?.();
    if (lookup && TICKET_KEY_RE.test(pr.key)) {
      const others = (await lookup(pr.key).catch(() => []))
        .filter((s) => !(ownerName(s.repo).toLowerCase() === ownerName(pr.repo).toLowerCase() && s.number === pr.number))
        .slice(0, MAX_SIBLINGS);
      for (const s of others) {
        const diff = await w.diffs.diff(s.repo, s.number).catch(() => '');
        if (diff) siblings.push({ repo: s.repo, number: s.number, diff });
      }
    }
    const facts = w.facts?.()?.(pr.repo, pr.number) ?? { ownership: 'foreign' as const };
    const ev = await integrationEvidence(ports(pr.repo), main, siblings, { ownership: facts.ownership, ...('ci' in facts && facts.ci ? { ci: facts.ci } : {}), ...(pr.keep ? { keep: true } : {}) });
    trace(`[jobs-review] ${ownerName(pr.repo)}#${pr.number}: integration review: ${ev.summary}`);
    return ev;
  };
}
