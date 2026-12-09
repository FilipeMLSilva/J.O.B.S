// taking over a ticket someone else started. The previous owner's work is on a branch of the ticket on origin; the takeover
// run checks that branch out and brings it up to date (Checkout & Pull) before Research, instead of cutting a new branch from main.
// Pure: the branch names come from `git ls-remote --heads origin`.

/** Does this branch name carry the ticket key as a whole word (`feature/ABC-12-x`, `ABC-12`, `bugfix/abc-12_fix`; not `ABC-123`)? */
export function namesTicket(branch: string, key: string): boolean {
  const k = key.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[/_.-])${k}($|[/_.-])`, 'i').test(branch);
}

/**
 * The branch to take over: the one the branch pattern names, when it is on origin; else the only branch that names the ticket; else, when
 * several do, the first in name order (each is named in the trace, so the person sees which). `undefined`: no branch names the ticket.
 */
export function pickTakeoverBranch(heads: readonly string[], key: string, patternName?: string, chosen?: string): { branch: string; others: string[] } | undefined {
  const related = [...new Set(heads.filter((h) => namesTicket(h, key)))].sort((a, b) => a.localeCompare(b));
  if (chosen && heads.includes(chosen)) return { branch: chosen, others: related.filter((h) => h !== chosen) };
  if (!related.length) return undefined;
  const branch = patternName && related.includes(patternName) ? patternName : related[0]!;
  return { branch, others: related.filter((h) => h !== branch) };
}
