// The real `vscode`-backed readers for `contextParams.ts`; never imported by a test.

import * as path from 'node:path';
import * as vscode from 'vscode';
import type { RoutingRepo, RoutingSettings } from './contextParams.js';

/** `jobs.context.maxChars` (0 = no cap); undefined when unset so the sidecar default applies. */
export function readContextMaxChars(): number | undefined {
  return vscode.workspace.getConfiguration('jobs.context').get<number>('maxChars');
}

/** `jobs.routing.repos`, with `jobs.repo` as the single-repo default and the workspace's parent folder as the search root. */
export function readRouting(): RoutingSettings {
  const jobs = vscode.workspace.getConfiguration('jobs');
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return {
    repos: jobs.get<RoutingRepo[]>('routing.repos') ?? [],
    defaultRepo: jobs.get<string>('repo') || undefined,
    searchRoots: cwd ? [path.dirname(cwd)] : [],
  };
}

/** `jobs.dev.codeWrittenBy` (J1): `local` unless the person chose the hosted coding agent. */
export function readCodeWrittenBy(): string {
  return vscode.workspace.getConfiguration('jobs.dev').get<string>('codeWrittenBy') ?? 'local';
}

/** `jobs.git.commitMessage`, `jobs.git.branchPattern` (an empty value falls back to the default) and `jobs.git.protectedBranches`. */
export function readGitSettings(): { commitMessage: string; branchPattern: string; protectedBranches: string[] } {
  const git = vscode.workspace.getConfiguration('jobs.git');
  return {
    commitMessage: git.get<string>('commitMessage')?.trim() || '{TICKET} {headline}',
    branchPattern: git.get<string>('branchPattern')?.trim() || 'feature/{TICKET}-{slug}',
    protectedBranches: (git.get<string[]>('protectedBranches') ?? []).filter((b) => typeof b === 'string' && b.trim() !== ''),
  };
}

/** `jobs.git.prTitle` (empty falls back to the default) and `jobs.dev.allowPushAndPrWithoutAsking` (default false). The raw
 * setting is only half of the answer: the pipeline also needs the warning confirmed (`devagent/pipeline/autoAllow.ts`). */
export function readPublishSettings(): { prTitle: string; autoAllowSetting: boolean } {
  return {
    prTitle: vscode.workspace.getConfiguration('jobs.git').get<string>('prTitle')?.trim() || '[{TICKET}] - {title}',
    autoAllowSetting: vscode.workspace.getConfiguration('jobs.dev').get<boolean>('allowPushAndPrWithoutAsking') === true,
  };
}
