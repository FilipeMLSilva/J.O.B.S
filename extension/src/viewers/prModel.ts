// The PRs Viewer's pure model: raw facts about a pull request in, one row (CI, review state, mergeability, "changed since you
// last looked", why it needs attention) out; and the filters. No `vscode`, no I/O.

import { latestChecks } from '../github/latestChecks.js';
import { classifyPr } from '../queue/states.js';
import type { CiState, MergeState, PrFilter, PrGroup, PrRow, ReviewState, SeenPr } from './types.js';

export interface PrFacts {
  number: number;
  title: string;
  /** C3: the description (GraphQL listing only). */
  body?: string;
  author: string;
  url: string;
  createdAt: string;
  headSha: string;
  headRef: string;
  draft: boolean;
  /** Logins asked to review and not yet answered (GitHub removes a reviewer from this when they review). */
  requested: string[];
  /** `commit` (the head the review was left on) and `at` (when), when the listing has them. */
  reviews: { user: string; state: string; commit?: string; at?: string }[];
  checks: { name: string; conclusion: string | null }[];
  /** Issue comments plus inline review comments. */
  commentCount: number;
  mergeable: boolean | null | undefined;
  mergeableState: string | undefined;
  // For the state engine; absent on the REST path.
  labels?: string[];
  lastCommitAt?: string;
  /** At least one check has started on the head commit (GraphQL listing only; absent = not known). */
  checksStarted?: boolean;
  /** When the oldest check still running on the head commit started (ISO). Absent: none is running, or not known. */
  checksSince?: string;
  changesRequestedAt?: string;
  myActivityAt?: string;
  /** your latest decisive review is an approval that still stands. Absent: read from `reviews`. */
  myApproved?: boolean;
  /** Unresolved review threads (GraphQL listing only; absent = not known, which never blocks). */
  unresolvedThreads?: number;
  /** The newest feedback from someone else (when, who), and the author's newest reply (GraphQL listing only). */
  feedbackAt?: string;
  feedbackBy?: string;
  authorRepliedAt?: string;
}

const PASS = new Set(['success', 'neutral', 'skipped']);

export function ciOf(all: readonly { name: string; conclusion: string | null }[]): { state: CiState; failing: string[] } {
  // One result per check name here too, so checks read from any cache (stored before the rule) roll up the same way.
  const checks = latestChecks(all);
  if (checks.length === 0) return { state: 'none', failing: [] };
  const failing = checks.filter((c) => c.conclusion !== null && !PASS.has(c.conclusion)).map((c) => c.name);
  if (failing.length > 0) return { state: 'failing', failing };
  if (checks.some((c) => c.conclusion === null)) return { state: 'pending', failing: [] };
  return { state: 'passing', failing: [] };
}

/**
 */
export function changesAddressed(
  reviews: readonly { user: string; state: string; commit?: string; at?: string }[],
  requested: readonly string[],
  headSha: string,
  lastCommitAt: string | undefined,
): { addressed: boolean; reRequest: string[] } | undefined {
  const latest = new Map<string, { user: string; state: string; commit?: string; at?: string }>();
  for (const r of reviews) {
    const s = r.state.toLowerCase();
    if (s === 'approved' || s === 'changes_requested' || s === 'dismissed') latest.set(r.user.toLowerCase(), { ...r, state: s });
  }
  const asked = [...latest.values()].filter((r) => r.state === 'changes_requested');
  if (asked.length === 0) return undefined;
  const again = new Set(requested.map((r) => r.toLowerCase()));
  const pushedSince = (r: { commit?: string; at?: string }): boolean => {
    if (r.commit && headSha) return r.commit !== headSha;
    const at = Date.parse(r.at ?? '');
    const commit = Date.parse(lastCommitAt ?? '');
    return Number.isFinite(at) && Number.isFinite(commit) && commit > at;
  };
  const addressed = asked.every((r) => again.has(r.user.toLowerCase()) || pushedSince(r));
  return { addressed, reRequest: addressed ? asked.filter((r) => !again.has(r.user.toLowerCase())).map((r) => r.user) : [] };
}

/** Each reviewer's latest decisive review wins; a comment-only review decides nothing. */
export function reviewOf(reviews: readonly { user: string; state: string }[], requested: readonly string[]): ReviewState {
  const states = [...latestDecisive(reviews).values()];
  if (states.includes('changes_requested')) return 'changes_requested';
  if (states.includes('approved')) return 'approved';
  return requested.length > 0 ? 'pending' : 'none';
}

function latestDecisive(reviews: readonly { user: string; state: string }[]): Map<string, string> {
  const latest = new Map<string, string>();
  for (const r of reviews) {
    const s = r.state.toLowerCase();
    if (s === 'approved' || s === 'changes_requested' || s === 'dismissed') latest.set(r.user, s);
  }
  return latest;
}

/** who has a change request standing (their latest decisive review): a Wiz app among them is a blocking Wiz finding. */
export function changesRequestedBy(reviews: readonly { user: string; state: string }[]): string[] {
  return [...latestDecisive(reviews)].filter(([, s]) => s === 'changes_requested').map(([u]) => u);
}

/**
 * does `me`'s approval still stand? Their latest decisive review (in the order given: oldest first) is an approval. A change
 * request after it, or GitHub dismissing it (a repo that dismisses stale approvals on a push), means it does not.
 */
export function myApprovalStands(reviews: readonly { user: string; state: string; at?: string }[], me: string): boolean {
  const lower = me.toLowerCase();
  let last = '';
  for (const r of reviews) {
    const s = r.state.toLowerCase();
    if (me !== '' && r.user.toLowerCase() === lower && (s === 'approved' || s === 'changes_requested' || s === 'dismissed')) last = s;
  }
  return last === 'approved';
}

export function mergeOf(mergeable: boolean | null | undefined, state: string | undefined): MergeState {
  const s = (state ?? '').toLowerCase();
  if (mergeable === false || s === 'dirty') return 'conflicts';
  if (s === 'blocked') return 'blocked';
  if (s === 'behind') return 'behind';
  if (mergeable === true || s === 'clean' || s === 'unstable' || s === 'has_hooks') return 'clean';
  return 'unknown';
}

export function ageDays(createdAt: string, now: number): number {
  const t = Date.parse(createdAt);
  return Number.isFinite(t) ? Math.max(0, Math.floor((now - t) / 86_400_000)) : 0;
}

export function seenOf(row: Pick<PrRow, 'headSha' | 'ci'>, facts: Pick<PrFacts, 'reviews' | 'commentCount'>, now: number): SeenPr {
  return { headSha: row.headSha, ci: row.ci, reviews: facts.reviews.length, comments: facts.commentCount, at: now };
}

/** What moved since the last time this PR was opened. No baseline means the PR is new to you. */
export function changedSince(row: Pick<PrRow, 'headSha' | 'ci'>, facts: Pick<PrFacts, 'reviews' | 'commentCount'>, seen: SeenPr | undefined): string[] {
  if (!seen) return ['new to you'];
  const out: string[] = [];
  if (seen.headSha !== row.headSha) out.push('new commits');
  if (facts.reviews.length > seen.reviews) out.push('new review');
  if (seen.ci !== row.ci) out.push(`CI ${seen.ci} to ${row.ci}`);
  if (facts.commentCount > seen.comments) out.push('new comments');
  return out;
}

export function deriveRow(facts: PrFacts, repo: string, me: string, seen: SeenPr | undefined, now: number): PrRow {
  const ci = ciOf(facts.checks);
  const asked = changesAddressed(facts.reviews, facts.requested, facts.headSha, facts.lastCommitAt);
  // Answered with commits (or asked again): the pull request waits on their new review, it no longer waits on its author.
  const review = ((r) => (r === 'changes_requested' && asked?.addressed ? 'pending' : r))(reviewOf(facts.reviews, facts.requested));
  const merge = mergeOf(facts.mergeable, facts.mergeableState);
  const lower = me.toLowerCase();
  const mine = facts.author.toLowerCase() === lower;
  const reviewRequested = facts.requested.some((r) => r.toLowerCase() === lower);
  const base = { headSha: facts.headSha, ci: ci.state };
  const changed = changedSince(base, facts, seen);
  const attention: string[] = [];
  if (ci.state === 'failing') attention.push(`CI failing: ${ci.failing.join(', ')}`);
  if (review === 'changes_requested') attention.push('changes requested');
  if (merge === 'conflicts') attention.push('merge conflicts');
  if (reviewRequested) attention.push('your review is requested');
  if (mine && changed.length > 0 && !changed.includes('new to you')) attention.push(`changed: ${changed.join(', ')}`);
  const row: PrRow = {
    key: `${repo}#${facts.number}`,
    repo,
    number: facts.number,
    title: facts.title,
    author: facts.author,
    url: facts.url,
    ageDays: ageDays(facts.createdAt, now),
    headSha: facts.headSha,
    headRef: facts.headRef,
    draft: facts.draft,
    ci: ci.state,
    failingChecks: ci.failing,
    review,
    pendingReviewers: facts.requested,
    merge,
    ...(facts.mergeableState ? { mergeStatus: facts.mergeableState.toLowerCase() } : {}),
    ...(facts.mergeable !== undefined ? { mergeable: facts.mergeable } : {}),
    mine,
    reviewRequested,
    needsAttention: attention.length > 0,
    attention,
    changed,
    createdAt: facts.createdAt,
    ...(facts.body ? { body: facts.body } : {}),
    ...(facts.labels ? { labels: facts.labels } : {}),
    ...(facts.lastCommitAt ? { lastCommitAt: facts.lastCommitAt } : {}),
    ...(facts.checksStarted !== undefined ? { checksStarted: facts.checksStarted } : {}),
    ...(facts.checksSince ? { checksSince: facts.checksSince } : {}),
    ...(facts.changesRequestedAt ? { changesRequestedAt: facts.changesRequestedAt } : {}),
    ...(facts.myActivityAt ? { myActivityAt: facts.myActivityAt } : {}),
    ...((facts.myApproved ?? myApprovalStands(facts.reviews, me)) ? { myApproved: true } : {}),
    ...(facts.unresolvedThreads !== undefined ? { unresolvedThreads: facts.unresolvedThreads } : {}),
    ...(facts.feedbackAt ? { feedbackAt: facts.feedbackAt, ...(facts.feedbackBy ? { feedbackBy: facts.feedbackBy } : {}) } : {}),
    ...(facts.authorRepliedAt ? { authorRepliedAt: facts.authorRepliedAt } : {}),
    ...(changesRequestedBy(facts.reviews).length ? { blockedBy: changesRequestedBy(facts.reviews) } : {}),
    ...(asked?.addressed ? { changesAddressed: true, ...(asked.reRequest.length > 0 ? { reRequest: asked.reRequest } : {}) } : {}),
  };
  row.state = classifyPr({ ...row, ageDays: row.ageDays }, { now, me });
  return row;
}

export function matchesFilter(row: PrRow, filter: PrFilter): boolean {
  switch (filter) {
    case 'mine':
      return row.mine;
    case 'review-requested':
      return row.reviewRequested;
    case 'needs-attention':
      return row.needsAttention;
    default:
      return true;
  }
}

/** Groups keep their repo order; rows inside a group are newest first (smallest age). A group left empty by the filter is dropped, an errored one never is. */
export function applyFilter(groups: readonly PrGroup[], filter: PrFilter): PrGroup[] {
  return groups
    .map((g) => ({ ...g, rows: g.rows.filter((r) => matchesFilter(r, filter)).sort((a, b) => a.ageDays - b.ageDays || b.number - a.number) }))
    .filter((g) => g.rows.length > 0 || g.error !== undefined);
}

export const FILTER_LABEL: Readonly<Record<PrFilter, string>> = {
  all: 'All',
  mine: 'Mine',
  'review-requested': 'Review requested',
  'needs-attention': 'Needs attention',
};
