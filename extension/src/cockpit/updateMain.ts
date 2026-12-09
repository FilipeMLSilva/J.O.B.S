// The pure rules behind the cockpit's "Update with main" and "Resolve the conflicts" buttons. Both
// buttons carry the pull request's id and head commit; a click is checked against the row as it is NOW, and a changed row is refused. No `vscode`.

import { protectedBy } from '../devagent/pipeline/branchGuard.js';

/** The one sentence for a click whose card is out of date. */
export const STALE_PR = 'That pull request changed. Look again.';

/** What a button carries: `repo#number@headSha`. */
export function updateRef(repo: string, number: number, headSha: string): string {
  return `${repo}#${number}@${headSha}`;
}

export function parseUpdateRef(data: string | undefined): { repo: string; number: number; headSha: string } | undefined {
  const m = /^(.+)#(\d+)@([0-9A-Za-z]+)$/.exec((data ?? '').trim());
  if (!m || !m[1] || !m[2] || !m[3]) return undefined;
  const number = Number(m[2]);
  return Number.isInteger(number) && number > 0 ? { repo: m[1], number, headSha: m[3] } : undefined;
}

export interface UpdateRow {
  repo: string;
  number: number;
  headSha: string;
  headRef: string;
  /** The signed-in person's own pull request. */
  mine: boolean;
}

export type UpdateCheck = { ok: true; row: UpdateRow } | { ok: false; message: string };

/** Refuses a stale click, a pull request that is not mine, and a protected head branch (floor item `no-force-or-protected-push`). */
export function checkUpdateClick(data: string | undefined, row: UpdateRow | undefined): UpdateCheck {
  const ref = parseUpdateRef(data);
  if (!ref || !row || ref.repo !== row.repo || ref.number !== row.number || ref.headSha !== row.headSha) return { ok: false, message: STALE_PR };
  if (!row.mine) return { ok: false, message: 'Update with main works only on your own pull request.' };
  const rule = protectedBy(row.headRef);
  if (rule) return { ok: false, message: `Not updated: ${row.headRef} is a protected branch (${rule}). J.O.B.S never writes to one.` };
  return { ok: true, row };
}

/** The one question asked before an agent is sent to resolve conflicts. `files` is the count when it is known. */
export function conflictsQuestion(files: number | undefined): string {
  return files === undefined ? 'Conflicts with the base. Send it to the agent?' : `Conflicts in ${files} ${files === 1 ? 'file' : 'files'}. Send it to the agent?`;
}
