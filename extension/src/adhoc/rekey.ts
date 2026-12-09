// Re-keying a `TASK-0000` run to a real ticket key, through `git` and `gh`.
// The Rust sidecar plans it (`adhoc/rekeyPlan`: the new branch name and PR
// title); this file runs the commands, in a fixed order, stopping at the first
// failure so a half-done re-key is reported rather than papered over.
//
// With an open PR the remote branch is renamed through GitHub's rename
// endpoint, which retargets the PR (deleting the old branch and pushing a new
// one would close it); without one only the local branch is renamed.

import { parseRepoRef } from '../repoRef.js';
import { assertBranch, assertRepo } from '../live/allowList.js';
import type { CommandRunner, FoundPr, PullRequestPort } from './ports.js';

export interface RekeyPlanDto {
  oldKey: string;
  newKey: string;
  oldBranch: string;
  newBranch: string;
  newPrTitle: string;
}

export interface RekeyResult {
  /** `command arg arg` for every command run, in order. */
  commands: string[];
}

/** Runs the re-key for `plan`. `pr` is the open PR on the old branch, if any. */
export async function executeRekey(
  runner: CommandRunner,
  cwd: string | undefined,
  repo: string,
  plan: RekeyPlanDto,
  pr: FoundPr | undefined,
  prs: PullRequestPort,
): Promise<RekeyResult> {
  const oldBranch = assertBranch(plan.oldBranch);
  const newBranch = assertBranch(plan.newBranch);
  const ref = parseRepoRef(assertRepo(repo))!;
  // `gh api` has no --repo: the host travels as GH_HOST, and the path carries owner/repo only.
  const ghEnv = ref.host === 'github.com' ? undefined : { GH_HOST: ref.host };
  const commands: string[] = [];

  const step = async (command: 'git' | 'gh', args: string[]): Promise<void> => {
    commands.push([command, ...args].join(' '));
    const result = await runner.run(command, args, command === 'gh' && ghEnv ? { cwd, env: ghEnv } : { cwd });
    if (result.code !== 0) {
      const detail = result.stderr.trim().slice(0, 200) || `exit ${result.code}`;
      const done = commands.slice(0, -1).join(' ; ') || 'nothing';
      throw new Error(`re-key stopped at '${command} ${args.slice(0, 2).join(' ')}' (${detail}); done so far: ${done}`);
    }
  };

  if (pr) {
    await step('gh', ['api', '-X', 'POST', `repos/${ref.owner}/${ref.repo}/branches/${encodeURIComponent(oldBranch)}/rename`, '-f', `new_name=${newBranch}`]);
    await step('git', ['branch', '-m', oldBranch, newBranch]);
    await step('git', ['fetch', 'origin']);
    await step('git', ['branch', `--set-upstream-to=origin/${newBranch}`, newBranch]);
    // The title change lives with the other PR writes (pullRequests.ts), where the
    // PR body's provenance marker is also applied.
    commands.push(`gh pr edit ${pr.number} --repo ${repo} --title ${plan.newPrTitle}`);
    try {
      await prs.retitle(repo, pr.number, plan.newPrTitle);
    } catch (err) {
      const done = commands.slice(0, -1).join(' ; ');
      throw new Error(`re-key stopped at 'gh pr edit' (${err instanceof Error ? err.message : String(err)}); done so far: ${done}`);
    }
  } else {
    await step('git', ['branch', '-m', oldBranch, newBranch]);
  }
  return { commands };
}
