// Production GitInspector: facts about the agent's branch read from GitHub
// through `gh pr view` / `gh pr diff` (the branch is addressed as a PR head).
// Read-only. The Rust pipeline compares these facts against its own plan;
// nothing here repeats what the agent claimed.

import { assertBranch, assertRepo } from './allowList.js';
import type { CommandRunner, GitInspectorPort } from './ports.js';

/** Larger than this and the secret scan cannot be trusted to have seen the
 * whole diff, so the inspector fails closed instead of truncating. */
export const MAX_DIFF_BYTES = 8 * 1024 * 1024;

interface PrJson {
  commits?: { oid?: string; messageHeadline?: string }[];
  files?: { path?: string }[];
}

export class GhGitInspector implements GitInspectorPort {
  constructor(private readonly runner: CommandRunner) {}

  async branchExists(repo: string, branch: string): Promise<boolean> {
    const result = await this.view(repo, branch, 'headRefName');
    if (result.code === 0) return true;
    if (/no pull requests? found/i.test(result.stderr)) return false;
    throw new Error(`gh pr view failed: ${result.stderr.trim().slice(0, 300)}`);
  }

  async commits(repo: string, branch: string): Promise<string[]> {
    const json = await this.viewJson(repo, branch, 'commits');
    return (json?.commits ?? []).map((c) => `${(c.oid ?? '').slice(0, 7)} ${c.messageHeadline ?? ''}`.trim());
  }

  async diffFiles(repo: string, branch: string): Promise<string[]> {
    const json = await this.viewJson(repo, branch, 'files');
    return (json?.files ?? []).map((f) => f.path ?? '').filter((p) => p.length > 0);
  }

  async diffContent(repo: string, branch: string): Promise<string> {
    const result = await this.runner.run('gh', ['pr', 'diff', assertBranch(branch), '--repo', assertRepo(repo)]);
    if (result.code !== 0) {
      if (/no pull requests? found/i.test(result.stderr)) return '';
      throw new Error(`gh pr diff failed: ${result.stderr.trim().slice(0, 300)}`);
    }
    if (Buffer.byteLength(result.stdout, 'utf8') > MAX_DIFF_BYTES) {
      throw new Error('the diff is too large to scan for secrets; refusing to treat it as clean');
    }
    return result.stdout;
  }

  private view(repo: string, branch: string, field: string) {
    return this.runner.run('gh', ['pr', 'view', assertBranch(branch), '--repo', assertRepo(repo), '--json', field]);
  }

  /** `undefined` when the branch has no pull request (so: no commits/files). */
  private async viewJson(repo: string, branch: string, field: string): Promise<PrJson | undefined> {
    const result = await this.view(repo, branch, field);
    if (result.code !== 0) {
      if (/no pull requests? found/i.test(result.stderr)) return undefined;
      throw new Error(`gh pr view failed: ${result.stderr.trim().slice(0, 300)}`);
    }
    return JSON.parse(result.stdout) as PrJson;
  }
}
