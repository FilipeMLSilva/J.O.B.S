// C2 (the design notes): the seams for PR review. Pure logic over narrow
// ports, tested with fakes; panel.ts is the only file that imports `vscode`.

export interface PrDiffPort {
  /** The unified diff of pull request `number` (read-only). */
  diff(repo: string, number: number): Promise<string>;
}

declare const approvedBrand: unique symbol;

/**
 * A review whose approval the sidecar confirmed from the decision ledger.
 * The brand makes it impossible to hand the poster an ad-hoc object: the only
 * producer is `ReviewEngine.postApproved`, which builds it from a
 * `review/authorized` answer and nothing else.
 */
export interface ApprovedReview {
  readonly [approvedBrand]: true;
  readonly decisionId: string;
  readonly repo: string;
  readonly number: number;
  readonly body: string;
  readonly runId: string;
  /** The verdict the person approved, stored on the sidecar's draft record (`review/verdict`); absent = a plain comment. */
  readonly verdict?: 'approve' | 'request-changes' | 'comment';
  /** "Approve w/out Comment": the approval goes up with no review text. */
  readonly bare?: boolean;
}

/** Posts one review as a plain comment. Never approves, never merges. */
export interface ReviewPoster {
  post(review: ApprovedReview): Promise<void>;
}
