// The merged-worktree cleanup (cleanup.ts) in the editor. It runs in the background after each successful PR listing
// refresh of the cockpit (the Update), right after a Merge click for that ticket, and on `jobs.cleanupWorktrees` (which reports what it did). One pass at a
// time, in order; a refresh that comes while one runs queues at most one more. The automatic passes follow `jobs.pipeline.cleanupWorktrees`; the command
// always runs. Never throws into the cockpit: every failure is a trace line.

import * as vscode from 'vscode';
import type { WorkLedger } from '../../cockpit/ledger.js';
import type { GhApiPort } from '../../inbox/ghApi.js';
import { readRouting } from '../../live/settings.js';
import { prTicketKey } from '../../queue/states.js';
import { parseRepoRef } from '../../repoRef.js';
import { deepReviewHub } from '../../review/deepReviewHub.js';
import { conditionalApi } from '../../viewers/conditional.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { cleanupMerged, prFactsFrom, summaryText, usedInWindow, type CleanupPorts, type CleanupSummary, type PrFact } from './cleanup.js';
import { discoverCheckouts } from './repoDiscover.js';
import { pipelineRuns } from './runs.js';
import { samePathIn } from './worktree.js';

export interface WorktreeCleanup {
  /** After a successful PR listing refresh. */
  afterRefresh(): void;
  /** After a pull request of `key` was merged from the cockpit. No key: every ticket. */
  afterMerge(key: string | undefined): void;
}

export interface CleanupWiring {
  api(host: string): GhApiPort;
  ledger: WorkLedger;
  trace(line: string): void;
}

const enabled = (): boolean => vscode.workspace.getConfiguration('jobs.pipeline').get<boolean>('cleanupWorktrees') !== false;

export function registerWorktreeCleanup(context: vscode.ExtensionContext, w: CleanupWiring): WorktreeCleanup {
  const storagePath = context.globalStorageUri.fsPath;
  const runner = new NodeCommandRunner();
  const apis = new Map<string, GhApiPort>();
  const apiFor = (host: string): GhApiPort => {
    let a = apis.get(host);
    if (!a) apis.set(host, (a = conditionalApi(w.api(host))));
    return a;
  };
  const read = async (remoteUrl: string, path: (owner: string, repo: string) => string): Promise<PrFact[] | undefined> => {
    const ref = parseRepoRef(remoteUrl);
    if (!ref) return undefined;
    try {
      const res = await apiFor(ref.host).get(path(ref.owner, ref.repo));
      return prFactsFrom(res.body, (title, headRef) => prTicketKey(title, headRef));
    } catch (err) {
      w.trace(`[jobs-cleanup] GitHub could not be read for ${ref.owner}/${ref.repo}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };
  const recordOf = (key: string) => {
    const k = key.toUpperCase();
    return w.ledger
      .list()
      .filter((r) => r.key?.toUpperCase() === k)
      .sort((a, b) => (a.kind === 'run' ? 0 : 1) - (b.kind === 'run' ? 0 : 1) || b.updatedAt - a.updatedAt)[0];
  };
  const ports: Omit<CleanupPorts, 'protectedBranches'> = {
    runner,
    storagePath,
    checkouts: async () => {
      const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
      if (!folders.length) return [];
      const routing = readRouting();
      const jobsRepo = vscode.workspace.getConfiguration('jobs').get<string>('repo') || undefined;
      return (await discoverCheckouts({ folders, routing: routing.repos, ...(jobsRepo ? { defaultRepo: jobsRepo } : {}) }, runner)).map((c) => ({ path: c.path, name: c.name, key: c.key }));
    },
    prsOfBranch: (url, branch) => read(url, (o, r) => `repos/${o}/${r}/pulls?state=all&head=${o}:${encodeURIComponent(branch)}&per_page=100`),
    pr: async (url, n) => (await read(url, (o, r) => `repos/${o}/${r}/pulls/${n}`))?.[0],
    running: (key) => pipelineRuns.running().includes(key.toUpperCase()),
    reviewRunning: () => deepReviewHub()?.anyRunning() ?? false,
    isOpen: (path) => usedInWindow(path, (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath), vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === 'file').map((d) => d.uri.fsPath)),
    note: (key, line) => {
      const r = recordOf(key);
      if (r) w.ledger.noteLog(r.id, line);
    },
    forgetRunWorktree: (key, path) => {
      const r = recordOf(key);
      if (r?.kind !== 'run' || !r.worktrees?.some((x) => samePathIn(x.path, path))) return;
      const left = r.worktrees.filter((x) => !samePathIn(x.path, path));
      w.ledger.patchRun(r.key!, { worktrees: left.length ? left : undefined });
    },
    trace: w.trace,
  };
  // A skip is said once per window, not on every Update.
  const said = new Set<string>();
  const portsNow = (): CleanupPorts => ({ ...ports, protectedBranches: (vscode.workspace.getConfiguration('jobs.git').get<string[]>('protectedBranches') ?? []).filter((b) => typeof b === 'string' && b.trim() !== '') });
  let chain: Promise<unknown> = Promise.resolve();
  let refreshQueued = false;
  const pass = (key?: string): Promise<CleanupSummary> => {
    const run = chain.then(() => cleanupMerged(portsNow(), { ...(key ? { key } : {}), said }));
    chain = run.catch(() => undefined);
    return run;
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.cleanupWorktrees', async () => {
      const s = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'J.O.B.S: cleaning up merged worktrees' }, () => pass());
      void vscode.window.showInformationMessage(`J.O.B.S: ${summaryText(s)}`);
      return s;
    }),
  );

  return {
    afterRefresh: () => {
      if (!enabled() || refreshQueued) return;
      refreshQueued = true;
      chain = chain
        .then(() => {
          refreshQueued = false;
          return cleanupMerged(portsNow(), { said });
        })
        .catch((err: unknown) => w.trace(`[jobs-cleanup] the cleanup failed: ${err instanceof Error ? err.message : String(err)}`));
    },
    afterMerge: (key) => {
      if (!enabled()) return;
      void pass(key).catch((err: unknown) => w.trace(`[jobs-cleanup] the cleanup after the merge failed: ${err instanceof Error ? err.message : String(err)}`));
    },
  };
}
