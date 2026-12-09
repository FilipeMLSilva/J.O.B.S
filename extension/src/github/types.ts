// What the GitHub client returns. Pure data.

export interface RepoRefLite {
  host: string;
  /** `owner/name` */
  slug: string;
}

export interface PrReviewLite {
  author: string;
  state: string;
  submittedAt: string;
  /** The head commit the review was left on (absent from an older listing). */
  commit?: string;
}

/** One open pull request with everything the PRs Viewer, the Inbox and the state engine need, from ONE GraphQL query per repo. */
export interface OpenPr {
  number: number;
  title: string;
  /** C3: the description as plain text (clipped), so a key in the body finds sibling PRs. */
  body?: string;
  url: string;
  author: string;
  createdAt: string;
  isDraft: boolean;
  headRefName: string;
  headSha: string;
  baseRefName: string;
  labels: string[];
  /** MERGEABLE true, CONFLICTING false, UNKNOWN null. */
  mergeable: boolean | null;
  /** Lowercase `mergeStateStatus`: clean, dirty, blocked, behind, unstable, has_hooks, draft, unknown. */
  mergeState: string;
  /** APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | '' */
  reviewDecision: string;
  /** The latest review of each reviewer (any state). */
  latestReviews: PrReviewLite[];
  /** The latest decisive (approve / request changes / dismiss) review of each reviewer. */
  latestDecisive: PrReviewLite[];
  /** Logins and team names asked to review. */
  requested: string[];
  lastCommitAt: string;
  /** At least one check (a run that is in progress or finished, or a reported status) exists on the head commit. */
  checksStarted?: boolean;
  /** When the oldest check still running on the head commit started (ISO). Absent: none is running, or not known. */
  checksSince?: string;
  /** SUCCESS | FAILURE | ERROR | PENDING | EXPECTED | '' (no checks). */
  checkState: string;
  checks: { name: string; conclusion: string | null }[];
  /** The signed-in user's own comments and reviews on this PR, with their time. */
  viewerComments: { at: string }[];
  viewerReviews: PrReviewLite[];
  commentCount: number;
  /** Review threads not resolved yet. Counted over every page of `reviewThreads`. */
  unresolvedThreads: number;
  /** All review threads, resolved or not. */
  totalThreads: number;
  /** The newest feedback from someone other than the author (a review that commented or requested changes, or a comment), not a bot's: when, and who. */
  feedbackAt?: string;
  feedbackBy?: string;
  /** The author's newest comment or review (a reply to feedback). */
  authorRepliedAt?: string;
}

export interface GitHubPort {
  /** Login of the signed-in user on a host. */
  whoami(host: string): Promise<string>;
  /** Every open PR of a repo (paginated). */
  listOpenPrs(repo: RepoRefLite): Promise<{ viewer: string; prs: OpenPr[] }>;
}
