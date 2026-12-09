// Local git for ad-hoc work. Ad-hoc work has no pull request yet, so the
// facts the Rust pipeline verifies (branch, commits, diff files, diff text)
// come from the workspace's own `git log` / `git diff` against the default
// branch, not from `gh pr view`. Read-only; every call goes through the
// GuardedRunner's allow-list.

import { unquoteGitPath } from '../devagent/gitStatus.js';
import { assertBranch, assertRepo } from '../live/allowList.js';
import { MAX_DIFF_BYTES } from '../live/gitInspector.js';
import type { GitInspectorPort, RepoResolver } from '../live/ports.js';
import { ghRepoArg, parseRepoRef } from '../repoRef.js';
import type { CommandRunner, WorkspaceGitPort } from './ports.js';

const here = (cwd: string | undefined | (() => string | undefined)): string | undefined => (typeof cwd === 'function' ? cwd() : cwd);

function failed(what: string, stderr: string): Error {
  return new Error(`${what} failed: ${stderr.trim().slice(0, 300)}`);
}

function lines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export class GitWorkspace implements WorkspaceGitPort {
  constructor(
    private readonly runner: CommandRunner,
    /** or a getter, read per call: the folder of the work, chosen per command (workRepo.ts). */
    private readonly cwd: string | undefined | (() => string | undefined),
  ) {}

  async currentBranch(): Promise<string> {
    const result = await this.runner.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: here(this.cwd) });
    if (result.code !== 0) throw failed('git rev-parse', result.stderr);
    return result.stdout.trim();
  }

  async defaultBranch(repo: string): Promise<string> {
    const result = await this.runner.run(
      'gh',
      ['repo', 'view', assertRepo(repo), '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name'],
      { cwd: here(this.cwd) },
    );
    if (result.code !== 0) throw failed('gh repo view', result.stderr);
    return assertBranch(result.stdout.trim());
  }

  async createBranch(name: string): Promise<void> {
    const result = await this.runner.run('git', ['switch', '-c', assertBranch(name)], { cwd: here(this.cwd) });
    if (result.code !== 0) throw failed('git switch -c', result.stderr);
  }
}

/** `GitInspectorPort` over the local branch. `repo` is checked for shape but
 * the commands run in the workspace, which is the repository. */
export class LocalGitInspector implements GitInspectorPort {
  constructor(
    private readonly runner: CommandRunner,
    /** or a getter, read per call: the folder of the work, chosen per command (workRepo.ts). */
    private readonly cwd: string | undefined | (() => string | undefined),
    /** Resolves the default branch name for `repo` (for example `main`). */
    private readonly defaultBranch: (repo: string) => Promise<string>,
  ) {}

  private async base(repo: string): Promise<string> {
    return `origin/${assertBranch(await this.defaultBranch(assertRepo(repo)))}`;
  }

  async branchExists(_repo: string, branch: string): Promise<boolean> {
    const result = await this.runner.run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${assertBranch(branch)}`], {
      cwd: here(this.cwd),
    });
    return result.code === 0;
  }

  async commits(repo: string, branch: string): Promise<string[]> {
    const result = await this.runner.run('git', ['log', '--oneline', `${await this.base(repo)}..${assertBranch(branch)}`], {
      cwd: here(this.cwd),
    });
    if (result.code !== 0) throw failed('git log', result.stderr);
    return lines(result.stdout);
  }

  async diffFiles(repo: string, branch: string): Promise<string[]> {
    const result = await this.runner.run('git', ['diff', '--name-only', `${await this.base(repo)}...${assertBranch(branch)}`], {
      cwd: here(this.cwd),
    });
    if (result.code !== 0) throw failed('git diff --name-only', result.stderr);
    return lines(result.stdout).map(unquoteGitPath);
  }

  async diffContent(repo: string, branch: string): Promise<string> {
    const result = await this.runner.run('git', ['diff', `${await this.base(repo)}...${assertBranch(branch)}`], { cwd: here(this.cwd) });
    if (result.code !== 0) throw failed('git diff', result.stderr);
    if (Buffer.byteLength(result.stdout, 'utf8') > MAX_DIFF_BYTES) {
      throw new Error('the diff is too large to scan for secrets; refusing to treat it as clean');
    }
    return result.stdout;
  }
}

/**
 */
export class CheckoutRepoResolver implements RepoResolver {
  constructor(
    private readonly runner: CommandRunner,
    private readonly cwd: () => string | undefined,
    private readonly fallback: RepoResolver,
  ) {}

  async resolveRepo(): Promise<string> {
    const dir = this.cwd();
    if (dir) {
      const result = await this.runner.run('git', ['remote', 'get-url', 'origin'], { cwd: dir }).catch(() => undefined);
      const ref = result && result.code === 0 ? parseRepoRef(result.stdout.trim()) : undefined;
      if (ref?.explicitHost) return assertRepo(ghRepoArg(ref));
    }
    return this.fallback.resolveRepo();
  }
}
