// Sidecar -> extension request handlers for an ad-hoc run (`adhoc/run`). The
// Rust side decides the order and what is allowed; this file only maps each
// request onto one port call. Handlers answer only while a run is active, so a
// stray request outside one is refused rather than reaching git or GitHub.

import type { GitInspectorPort } from '../live/ports.js';
import type { PullRequestPort } from './ports.js';

export type AdHocHandler = (params: unknown) => Promise<unknown>;

export const ADHOC_METHODS = [
  'adhoc/git/branchExists',
  'adhoc/git/commits',
  'adhoc/git/diffFiles',
  'adhoc/git/diffContent',
  'adhoc/pr/existing',
  'adhoc/pr/open',
] as const;

export interface AdHocHandlerDeps {
  git: GitInspectorPort;
  prs: PullRequestPort;
  isActive: () => boolean;
  /** The in-flight run's id, for the PR body's provenance marker. */
  runId: () => string | undefined;
  progress?: (message: string) => void;
}

function str(params: unknown, key: string, method: string): string {
  const value = typeof params === 'object' && params !== null ? (params as Record<string, unknown>)[key] : undefined;
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${method}: '${key}' must be a non-empty string`);
  }
  return value;
}

export function buildAdHocHandlers(deps: AdHocHandlerDeps): Record<(typeof ADHOC_METHODS)[number], AdHocHandler> {
  const guarded =
    (method: string, fn: AdHocHandler): AdHocHandler =>
    async (params) => {
      if (!deps.isActive()) throw new Error(`${method}: no ad-hoc run is in progress`);
      return fn(params);
    };
  const say = (message: string) => deps.progress?.(message);
  const repoBranch = (params: unknown, method: string) => [str(params, 'repo', method), str(params, 'branch', method)] as const;

  return {
    'adhoc/git/branchExists': guarded('adhoc/git/branchExists', async (params) => {
      const [repo, branch] = repoBranch(params, 'adhoc/git/branchExists');
      say('Checking the branch');
      return { exists: await deps.git.branchExists(repo, branch) };
    }),
    'adhoc/git/commits': guarded('adhoc/git/commits', async (params) => {
      const [repo, branch] = repoBranch(params, 'adhoc/git/commits');
      return { commits: await deps.git.commits(repo, branch) };
    }),
    'adhoc/git/diffFiles': guarded('adhoc/git/diffFiles', async (params) => {
      const [repo, branch] = repoBranch(params, 'adhoc/git/diffFiles');
      return { files: await deps.git.diffFiles(repo, branch) };
    }),
    'adhoc/git/diffContent': guarded('adhoc/git/diffContent', async (params) => {
      const [repo, branch] = repoBranch(params, 'adhoc/git/diffContent');
      say('Scanning the diff for secrets');
      return { content: await deps.git.diffContent(repo, branch) };
    }),
    'adhoc/pr/existing': guarded('adhoc/pr/existing', async (params) => {
      const [repo, branch] = repoBranch(params, 'adhoc/pr/existing');
      const found = await deps.prs.find(repo, branch);
      return { url: found?.url ?? null };
    }),
    'adhoc/pr/open': guarded('adhoc/pr/open', async (params) => {
      const method = 'adhoc/pr/open';
      say('Opening the pull request');
      const runId = deps.runId();
      if (!runId) throw new Error(`${method}: no run id for the provenance marker`);
      return deps.prs.open({
        runId,
        repo: str(params, 'repo', method),
        branch: str(params, 'branch', method),
        base: str(params, 'base', method),
        title: str(params, 'title', method),
        body: str(params, 'body', method),
      });
    }),
  };
}
