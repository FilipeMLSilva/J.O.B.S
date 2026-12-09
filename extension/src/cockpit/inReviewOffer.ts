//

import { prTicketKey, readyForReview, type PrInput } from '../queue/states.js';

export interface OfferRow {
  repo: string;
  number: number;
  title: string;
  headRef: string;
  headSha: string;
  author: string;
  draft: boolean;
  /** what `readyForReview` reads (absent fields: not blocking; `ci` absent: not known, so not ready). */
  ci?: PrInput['ci'];
  review?: PrInput['review'];
  labels?: readonly string[];
  merge?: PrInput['merge'];
  mergeStatus?: string;
  mergeable?: boolean | null;
  failingChecks?: readonly string[];
  blockedBy?: readonly string[];
}

export interface OfferTicket {
  key: string;
  status: string;
  assignee: string | null;
}

/** Already in review or past it on the board: Jira need not be asked (the lifecycle reads the real status before it offers anyway). */
const AT_OR_PAST_REVIEW = /review|done|closed|resolved|complete|released|cancell?ed|won't do/i;

/**
 * My open pull requests that are ready for review (2026-10-27: not merely out of draft) and name a ticket assigned to me which the board does not show in review yet, each once per head commit
 * (`mark`): the lifecycle then reads the ticket's status in Jira and offers the move, or says it is already there. "Not now" is the lifecycle's
 * to keep (until the next commit).
 */
export function inReviewCandidates<R extends OfferRow>(rows: readonly R[], o: { me: string; boardMe?: string; tickets: readonly OfferTicket[]; asked: ReadonlySet<string> }): { key: string; row: R; mark: string }[] {
  const me = o.me.toLowerCase();
  const boardMe = o.boardMe?.toLowerCase();
  if (!me || !boardMe) return [];
  const out: { key: string; row: R; mark: string }[] = [];
  for (const r of rows) {
    if (r.author.toLowerCase() !== me || r.ci === undefined || !readyForReview({ ...r, ci: r.ci, review: r.review ?? 'none', merge: r.merge ?? 'unknown' })) continue;
    const key = prTicketKey(r.title, r.headRef);
    if (!key) continue;
    const t = o.tickets.find((x) => x.key.toUpperCase() === key);
    if (!t || (t.assignee ?? '').toLowerCase() !== boardMe || AT_OR_PAST_REVIEW.test(t.status)) continue;
    const mark = `${r.repo}#${r.number}@${r.headSha}`;
    if (o.asked.has(mark)) continue;
    out.push({ key, row: r, mark });
  }
  return out;
}

/** Started, in review or past it on the board (or put away): no "Move to In Progress" (the lifecycle reads the real status before ordering anyway). */
const STARTED_OR_PAST = /progress|develop|doing|started|implement|review|testing|qa\b|verif|accept|done|closed|resolved|complete|released|cancell?ed|won't do|rejected/i;

/**
 */
export function inProgressCandidates(
  tickets: readonly OfferTicket[],
  o: { boardMe?: string; branches: (key: string) => readonly { branch: string; ahead: number; author?: string; authorEmail?: string }[]; isMe: (who: string | undefined) => boolean; asked: ReadonlySet<string> },
): { key: string; branch: string }[] {
  const boardMe = o.boardMe?.toLowerCase();
  if (!boardMe) return [];
  const out: { key: string; branch: string }[] = [];
  for (const t of tickets) {
    const key = t.key.toUpperCase();
    if (o.asked.has(key) || (t.assignee ?? '').toLowerCase() !== boardMe || STARTED_OR_PAST.test(t.status)) continue;
    const mine = o.branches(key).find((b) => b.ahead > 0 && (o.isMe(b.author) || o.isMe(b.authorEmail)));
    if (mine) out.push({ key, branch: mine.branch });
  }
  return out;
}
