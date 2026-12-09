// Pull requests for ad-hoc work, through `gh` (and the one plain `git push`
// that has to come before `gh pr create`). Never merges: `gh pr merge` is not
// on the allow-list, and nothing here names it.

import { assertBranch, assertRepo } from '../live/allowList.js';
import { assertRunId, markWrite } from '../provenance/index.js';
import type { CommandRunner, FoundPr, OpenPrRequest, PullRequestPort } from './ports.js';

const here = (cwd: string | undefined | (() => string | undefined)): string | undefined => (typeof cwd === 'function' ? cwd() : cwd);

function failed(what: string, stderr: string): Error {
  return new Error(`${what} failed: ${stderr.trim().slice(0, 300)}`);
}

export class GhPullRequests implements PullRequestPort {
  constructor(
    private readonly runner: CommandRunner,
    /** or a getter, read per call: the folder of the work, chosen per command (workRepo.ts). */
    private readonly cwd: string | undefined | (() => string | undefined),
  ) {}

  async find(repo: string, branch: string): Promise<FoundPr | undefined> {
    const result = await this.runner.run(
      'gh',
      ['pr', 'list', '--repo', assertRepo(repo), '--head', assertBranch(branch), '--state', 'open', '--json', 'number,url,title', '--limit', '1'],
      { cwd: here(this.cwd) },
    );
    if (result.code !== 0) throw failed('gh pr list', result.stderr);
    const found = JSON.parse(result.stdout || '[]') as Partial<FoundPr>[];
    const first = found[0];
    if (!first || typeof first.number !== 'number' || typeof first.url !== 'string') return undefined;
    return { number: first.number, url: first.url, title: typeof first.title === 'string' ? first.title : '' };
  }

  async open(request: OpenPrRequest): Promise<{ url: string }> {
    const repo = assertRepo(request.repo);
    const branch = assertBranch(request.branch);
    const base = assertBranch(request.base);
    const push = await this.runner.run('git', ['push', '--set-upstream', 'origin', branch], { cwd: here(this.cwd) });
    if (push.code !== 0) throw failed('git push', push.stderr);
    const created = await this.runner.run(
      'gh',
      ['pr', 'create', '--draft', '--repo', repo, '--head', branch, '--base', base, '--title', request.title, '--body', markWrite(request.body, assertRunId(request.runId))],
      { cwd: here(this.cwd) },
    );
    if (created.code !== 0) throw failed('gh pr create', created.stderr);
    const url = /https?:\/\/\S+/.exec(created.stdout)?.[0];
    if (!url) throw new Error('gh pr create did not print a pull request URL');
    return { url };
  }

  async retitle(repo: string, number: number, title: string): Promise<void> {
    const result = await this.runner.run('gh', ['pr', 'edit', String(number), '--repo', assertRepo(repo), '--title', title], { cwd: here(this.cwd) });
    if (result.code !== 0) throw failed('gh pr edit', result.stderr);
  }
}
