// J5: the pipeline's local writer works on the ticket branch. It refuses a detached HEAD and the default branch:
// work committed there rides along into the next ticket's checkout. Pure over a git port; no `vscode`.

import { NOT_A_REPO_MESSAGE } from './gitMessages.js';
import type { PipelineGitPort } from './gitOps.js';

const CONVENTIONAL_DEFAULTS = new Set(['main', 'master', 'develop', 'trunk']);

/** (c) Branches the writer never works on, whatever git says the default is: shared branches work lands on only by review. */
export const ALWAYS_PROTECTED = ['develop', 'master', 'main', 'release/*'];

/** A protected-branch pattern: an exact name, or a name with `*` standing for any run of characters (`release/*`). */
export function branchMatches(pattern: string, name: string): boolean {
  const escape = (text: string): string => text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${pattern.trim().split('*').map(escape).join('.*')}$`).test(name);
}

export function protectedBy(name: string, extra: readonly string[] = []): string | undefined {
  return [...ALWAYS_PROTECTED, ...extra].find((p) => p.trim() !== '' && branchMatches(p, name));
}

export type BranchCheck = { ok: true; branch: string } | { ok: false; reason: string };

/** `suggest` names the branch the pattern would give (the sidecar renders it); optional. */
export async function checkTicketBranch(git: PipelineGitPort, suggest?: () => Promise<string | undefined>, protectedBranches: readonly string[] = []): Promise<BranchCheck> {
  const hint = async (): Promise<string> => {
    const name = await suggest?.().catch(() => undefined);
    return name
      ? ` Switch to the ticket's branch first (for example \`git switch -c ${name}\`), then run it again.`
      : " Switch to the ticket's branch first, then run it again.";
  };
  const state = await git.currentBranch();
  if (state.kind === 'notRepo') return { ok: false, reason: NOT_A_REPO_MESSAGE };
  if (state.kind === 'detached') {
    return { ok: false, reason: `The checkout is on a detached HEAD, so nothing was written: a commit there belongs to no branch.${await hint()}` };
  }
  const base = await git.defaultBranch().catch(() => undefined);
  if (state.name === base || (base === undefined && CONVENTIONAL_DEFAULTS.has(state.name))) {
    return {
      ok: false,
      reason: `The checkout is on the default branch (${state.name}), so nothing was written: the next ticket's checkout would carry these changes along.${await hint()}`,
    };
  }
  const rule = protectedBy(state.name, protectedBranches);
  if (rule) {
    return {
      ok: false,
      reason: `The checkout is on ${state.name}, a protected branch (${rule}), so nothing was written: work lands there only through review.${await hint()}`,
    };
  }
  return { ok: true, branch: state.name };
}
