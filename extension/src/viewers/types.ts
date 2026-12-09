// Stage H2: the shapes the PRs Viewer and the Ticket Viewer share. Pure data, no `vscode`.

export type CiState = 'passing' | 'failing' | 'pending' | 'none';
export type ReviewState = 'approved' | 'changes_requested' | 'pending' | 'none';
export type MergeState = 'clean' | 'conflicts' | 'blocked' | 'behind' | 'unknown';

/** One open pull request as the viewer lists it. */
export interface PrRow {
  /** `host/owner/name#number`, the same key the Inbox feed uses. */
  key: string;
  /** `[HOST/]owner/name`, the form every `gh --repo` takes. */
  repo: string;
  number: number;
  title: string;
  author: string;
  url: string;
  /** Whole days since it was opened. */
  ageDays: number;
  headSha: string;
  headRef: string;
  draft: boolean;
  ci: CiState;
  /** Names of the failing checks. */
  failingChecks: string[];
  review: ReviewState;
  /** Reviewers asked and not yet answered. */
  pendingReviewers: string[];
  merge: MergeState;
  /** C2: GitHub's raw `mergeStateStatus` (lowercase) and `mergeable`, for the Mergeable rule and the Merge panel. */
  mergeStatus?: string;
  mergeable?: boolean | null;
  /** Commits on the base the branch does not have yet, read live (compare). */
  behindBy?: number;
  /** How far behind could not be measured (not read yet, or the read failed): the Merge button stays off, with the reason. */
  behindUnknown?: boolean;
  mine: boolean;
  reviewRequested: boolean;
  needsAttention: boolean;
  /** Why it needs attention, in words. */
  attention: string[];
  /** What changed since you last looked: `new`, `new commits`, `new review`, `CI changed`, `new comments`. Empty when nothing. */
  changed: string[];
  /** The queue state (stage S5), computed with the user and the time the listing was read. */
  state?: import('../queue/states.js').QueueState;
  // What the state engine reads (present when the listing came from the GraphQL read).
  createdAt?: string;
  /** C3: the description, for finding the sibling PRs of a ticket. */
  body?: string;
  labels?: string[];
  lastCommitAt?: string;
  /** At least one check has started on the head commit. Absent: not known. */
  checksStarted?: boolean;
  /** When the oldest check still running on the head commit started (ISO). Absent: none is running, or not known. */
  checksSince?: string;
  changesRequestedAt?: string;
  myActivityAt?: string;
  /** The newest feedback from someone other than the author, and who left it; the author's newest reply. */
  feedbackAt?: string;
  feedbackBy?: string;
  authorRepliedAt?: string;
  /** your latest decisive review is an approval that still stands. */
  myApproved?: boolean;
  /** you let the new commits since your approval through at this head commit ("Ignore re-review"). */
  reReviewIgnored?: boolean;
  /** Unresolved review threads (GraphQL listing only). */
  unresolvedThreads?: number;
  /** who has a change request standing (their latest decisive review); a Wiz app among them blocks the pull request. */
  blockedBy?: string[];
  /** Every "changes requested" on it was answered with commits after it (or the reviewer is asked again). */
  changesAddressed?: boolean;
  /** Of those reviewers, the ones not asked to review again yet. */
  reRequest?: string[];
}

export type PrFilter = 'all' | 'mine' | 'review-requested' | 'needs-attention';

export interface PrGroup {
  repo: string;
  /** The GitHub host this repo was read on (FX3), shown beside the repo name. */
  host?: string;
  rows: PrRow[];
  /** Set when this repo could not be read. */
  error?: string;
  /** Set when the read failed because GitHub asked us to slow down; the wait it asked for, when it said. */
  rateLimited?: { retryAfterMs?: number };
}

export interface PrListing {
  me: string;
  fetchedAt: number;
  groups: PrGroup[];
}

/** What the viewer remembers of a PR the last time you opened it. */
export interface SeenPr {
  headSha: string;
  ci: CiState;
  reviews: number;
  comments: number;
  at: number;
}

export type MilestoneState = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

export interface Milestone {
  id: string;
  label: string;
  state: MilestoneState;
  note?: string;
}

/** The action a milestone track belongs to. */
export type ViewerAction = 'status' | 'review' | 'recheck' | 'assign-start' | 'start-dev' | 'refine' | 'promote';

/** Per-comment verdict of a Re-check. */
export type CommentVerdict = 'addressed' | 'partly' | 'not';

export interface RecheckItem {
  /** The earlier review comment's id. */
  id: number;
  author: string;
  path: string;
  line: number | null;
  quote: string;
  verdict: CommentVerdict;
  evidence: string;
}

export interface RecheckDraft {
  /** The PR's ticket key when its title or branch names one. */
  ticketKey?: string;
  summary: string;
  items: RecheckItem[];
  /** The text that would be posted (a comment review, never an approval). */
  body: string;
}

export interface PrStatus {
  repo: string;
  number: number;
  headSha: string;
  ci: CiState;
  checks: { name: string; conclusion: string | null }[];
  reviews: { user: string; state: string }[];
  merge: MergeState;
  /** What blocks the merge, in words. Empty when nothing does. Merging is only the person's click (cockpit Merge button). */
  blockers: string[];
  /** Commits on the base the branch does not have yet (compare base...head). Absent: not known. */
  behindBy?: number;
}
