// The loop between Self-Review and Development runs until Review has 0 BLOCKING findings. Minor findings never stop it. The deterministic stops end the
// loop and never pass silently ((a) and (b) go on to the person with the open findings listed; (c) stops at Needs you):
//   (a) no progress: a blocking finding comes back after a fix round (the same finding as in ANY earlier round, so a fix that flips between two states is caught), or
//       a round's findings UNDO the previous round's fix (13.4: the finding asks for code the fix just removed);
//   (b) the backstop cap, `SELF_REVIEW_MAX_ROUNDS` (default 3; the setting `jobs.review.rounds` overrides it);
//   (c) the per-run credit cap (the routed model refuses the call).
// Pure: no model, no vscode.

import type { SelfReviewFinding } from './selfReview.js';
import { sameFinding } from './selfReviewEvidence.js';
import { CREDIT_CAP_CODE } from '../../runner/call.js';

/** The backstop: reviews of one change before the loop goes on to the person with what is still open. 3 (was 5; a fourth and fifth round rarely settled anything). */
export const SELF_REVIEW_MAX_ROUNDS = 3;

/** Every writer round of Tests, Checks or a hook re-enters review; together they share this many times the per-entry rounds in one run. */
export const RUN_REVIEW_BUDGET_FACTOR = 2;

/** The rounds this entry into Self-Review may use: the per-entry cap, within what is left of the run's budget (`before`: rounds the run used before this entry); at least 1, since a change is never left unread. */
export const entryCap = (cap: number, before: number): number => Math.max(1, Math.min(cap, cap * RUN_REVIEW_BUDGET_FACTOR - before));

export type LoopStopKind = 'no-progress' | 'undo' | 'cap' | 'credit' | 'dispute';

export type LoopDecision = { action: 'pass' } | { action: 'fix' } | { action: 'stop'; kind: LoopStopKind; reason: string };

export interface SelfLoopState {
  /** The blocking findings of every earlier review of this change, oldest first. */
  history: SelfReviewFinding[][];
  /** The change's diff at the previous review (to see what the fix round took out). */
  prevDiff?: string;
}

export const newLoop = (): SelfLoopState => ({ history: [] });

const MIN_LINE = 12;

const linesOf = (diff: string, sign: '+' | '-'): string[] =>
  diff
    .split(/\r?\n/)
    .filter((l) => l.startsWith(sign) && !l.startsWith(`${sign}${sign}${sign} `))
    .map((l) => l.slice(1).trim())
    .filter((l) => l.length >= MIN_LINE && /[A-Za-z0-9]/.test(l));

/**
 * The code the fix round took out: lines the previous review's diff added that the new diff no longer has, and lines the new diff deletes that the previous one did not.
 */
export function removedByFix(before: string, after: string): string[] {
  const addedBefore = linesOf(before, '+');
  const addedAfter = new Set(linesOf(after, '+'));
  const deletedBefore = new Set(linesOf(before, '-'));
  return [...new Set([...addedBefore.filter((l) => !addedAfter.has(l)), ...linesOf(after, '-').filter((l) => !deletedBefore.has(l))])];
}

/** The finding asks for code the previous fix just removed (its `fix` or `problem` quotes a removed line). */
export function undoesFix(f: SelfReviewFinding, removed: readonly string[]): boolean {
  const text = `${f.fix} ${f.problem}`;
  return removed.some((l) => text.includes(l));
}

/** Each file's section of a unified diff (`diff --git a/x b/x`), by its path. */
function sectionsOf(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  let at: string | undefined;
  let buf: string[] = [];
  const flush = (): void => void (at !== undefined && out.set(at, buf.join('\n')));
  for (const line of diff.split(/\r?\n/)) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (head) {
      flush();
      at = head[2]!;
      buf = [];
    } else if (at !== undefined) buf.push(line);
  }
  flush();
  return out;
}

/** The files whose part of the change differs between two reviews (what the fix round, or a later writer, touched). */
export function changedBetween(before: string, after: string): string[] {
  const a = sectionsOf(before);
  const b = sectionsOf(after);
  return [...new Set([...a.keys(), ...b.keys()])].filter((f) => a.get(f) !== b.get(f));
}

const tail = (p: string): string => p.replace(/^.+?: /, '').split('\\').join('/').replace(/^\.\//, '');
const names = (file: string, path: string): boolean => {
  const f = tail(file);
  return f === path || f.endsWith(`/${path}`) || path.endsWith(`/${f}`);
};

/**
 * A blocking finding raised in a later review about code that did
 * not change since the earlier review read it is late: the earlier review passed over it, so it no longer blocks (it is listed as minor). A finding about what
 * changed, about a file the change touched since, or with no file, still blocks. No earlier review: nothing is late.
 */
/**
 * A finding about a secret, a credential, an authentication or authorisation hole, an injection or data loss is never late: a real defect of that kind the first round missed
 * still blocks, whatever the diff did since.
 */
export const GRAVE_FINDING = /\b(secrets?|credentials?|passwords?|api[ _-]?keys?|private keys?|tokens? (?:is|are|leak|hard-?coded|committed|exposed)|hard-?coded (?:key|token|password)|auth(?:entication|orization|orisation)?\b[^.]{0,60}\b(bypass|missing|skips?|skipp?ed|skipping|broken|absent|without)|bypass(?:es|ed|ing)? (?:the )?(?:auth|permission|access)|permissions? check|authori[sz]ation check|authentication check|(?:skips?|skipping|without|missing|no) [^.]{0,40}auth\w*|access control|sql injection|command injection|injection|xss|csrf|path traversal|data loss|deletes? (?:all|the) data|leaks?\b|security)\b/i;
export const isGraveFinding = (f: Pick<SelfReviewFinding, 'problem' | 'fix'>): boolean => GRAVE_FINDING.test(`${f.problem} ${f.fix}`);

export function lateFindings(blocking: readonly SelfReviewFinding[], prevDiff: string | undefined, diff: string, earlier: readonly (readonly SelfReviewFinding[])[] = []): SelfReviewFinding[] {
  if (prevDiff === undefined) return [];
  const touched = changedBetween(prevDiff, diff);
  const before = [...sectionsOf(prevDiff).keys()];
  return blocking.filter((f) => {
    // raised before and still there: the fix did not settle it (no progress), not a late finding
    if (!f.file || earlier.some((round) => round.some((p) => sameFinding(f, p)))) return false;
    if (isGraveFinding(f)) return false; // a secret, an auth hole, data loss: never demoted
    if (!before.some((p) => names(f.file!, p))) return false;
    if (touched.some((p) => names(f.file!, p))) return false;
    const text = `${f.problem} ${f.fix}`;
    return !touched.some((p) => text.includes(p.split('/').pop()!));
  });
}

/** What happens after a review that found `blocking`; `round` is this review's number (1-based). */
export function decideLoop(a: { cap: number; round: number; blocking: readonly SelfReviewFinding[]; state: SelfLoopState; removed: readonly string[] }): LoopDecision {
  if (a.blocking.length === 0) return { action: 'pass' };
  const undone = a.blocking.find((f) => undoesFix(f, a.removed));
  if (undone) return { action: 'stop', kind: 'undo', reason: `this round's finding undoes the previous round's fix (${undone.file ?? 'a finding'}${undone.line ? `:${undone.line}` : ''}: ${undone.problem.slice(0, 160)})` };
  const again = a.blocking.find((f) => a.state.history.some((round) => round.some((p) => sameFinding(f, p))));
  if (again) return { action: 'stop', kind: 'no-progress', reason: `no progress: the same blocking finding came back after a fix round (${again.file ?? 'a finding'}${again.line ? `:${again.line}` : ''}: ${again.problem.slice(0, 160)})` };
  if (a.round >= a.cap) return { action: 'stop', kind: 'cap', reason: `${a.blocking.length} blocking finding(s) are still open after the backstop of ${a.cap} review round(s)` };
  return { action: 'fix' };
}

/** A review that could not run because a credit cap refused the call: the failure carries the error code 'credit-cap' (set where a `CreditCapError` was caught), never its words (B5b M4.2). */
export const isCreditStop = (failure: { code?: string | undefined }): boolean => failure.code === CREDIT_CAP_CODE;
