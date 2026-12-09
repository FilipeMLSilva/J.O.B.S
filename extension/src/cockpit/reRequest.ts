//

import type { PrRow } from '../viewers/types.js';

/** A failed ask is tried again after this long (not at every redraw). */
export const RE_REQUEST_RETRY_MS = 10 * 60_000;

/** Per pull request (`repo#n`): the head commit the reviewers were asked at, who, when, and why it failed (if it did). */
export type ReRequestMemo = Record<string, { head: string; logins: string[]; at: number; failed?: string }>;

export interface ReRequestDue {
  repo: string;
  number: number;
  head: string;
  logins: string[];
}

/**
 * My open, non-draft pull requests whose every "changes requested" was answered with commits, with the reviewers not asked again yet.
 * Not while CI is running or failing: the reviewer is asked once the pushed changes pass (or the repository has no checks). A reviewer
 * asked at this head before is not asked again, even when they took themselves off; a failed ask waits `RE_REQUEST_RETRY_MS`.
 */
export function reRequestsDue(rows: readonly PrRow[], memo: Readonly<ReRequestMemo>, now: number): ReRequestDue[] {
  const due: ReRequestDue[] = [];
  for (const r of rows) {
    if (!r.mine || r.draft || !r.changesAddressed || !r.reRequest?.length || !r.headSha) continue;
    if (r.ci !== 'passing' && r.ci !== 'none') continue;
    const seen = memo[`${r.repo}#${r.number}`];
    const asked = seen && seen.head === r.headSha ? new Set(seen.logins.map((l) => l.toLowerCase())) : new Set<string>();
    const retry = seen?.failed !== undefined && seen.head === r.headSha && now - seen.at >= RE_REQUEST_RETRY_MS;
    const logins = r.reRequest.filter((l) => retry || !asked.has(l.toLowerCase()));
    if (logins.length > 0) due.push({ repo: r.repo, number: r.number, head: r.headSha, logins });
  }
  return due;
}

/** Entries older than this are dropped when the memo is written (the pull request is long merged or moved on). */
const KEEP_MS = 30 * 24 * 60 * 60_000;

/** The memo after an ask: the logins are added for this head (a new head starts over). */
export function rememberAsk(memo: Readonly<ReRequestMemo>, d: ReRequestDue, now: number, failed?: string): ReRequestMemo {
  const k = `${d.repo}#${d.number}`;
  const prev = memo[k] && memo[k].head === d.head ? memo[k].logins : [];
  const logins = [...new Set([...prev, ...d.logins])];
  const kept = Object.fromEntries(Object.entries(memo).filter(([, v]) => now - v.at < KEEP_MS));
  return { ...kept, [k]: { head: d.head, logins, at: now, ...(failed ? { failed } : {}) } };
}
