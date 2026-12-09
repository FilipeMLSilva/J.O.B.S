//
// A `MergeClick` can be made in exactly one place, `mergeClickFromUi`, which the cockpit's webview message handler calls when the person presses
// Merge. Nothing else may import it (`mergeConsent.test.ts` scans the source tree for that): not the approval port, not autonomous mode, not
// `jobs.dev.allowPushAndPrWithoutAsking`, not a language-model tool such as `jobs_answerGate`, not the pipeline. The allow-list
// (`live/allowList.ts`) admits `gh pr merge` only in one strict shape AND only when the guarded runner holds a click for that very PR; a
// plain `GuardedRunner` (every other caller) refuses it. A click is issued once per PR and head commit, and is not reusable for another PR.

export interface MergeClick {
  readonly kind: 'merge-click';
  /** `[HOST/]owner/name`, as passed to `gh --repo`. */
  readonly repo: string;
  readonly number: number;
  /** The head commit the person was looking at. The merge is refused by gh itself if the branch moved (`--match-head-commit`). */
  readonly headSha: string;
  readonly at: number;
}

const issued = new WeakSet<object>();

/** THE ONE PLACE a click is made: the cockpit's Merge button handler. */
export function mergeClickFromUi(click: { repo: string; number: number; headSha: string }, at: number): MergeClick {
  const c: MergeClick = Object.freeze({ kind: 'merge-click', repo: click.repo, number: click.number, headSha: click.headSha, at });
  issued.add(c);
  return c;
}

/** True only for an object `mergeClickFromUi` made: a look-alike literal is not a click. */
export function isMergeClick(x: unknown): x is MergeClick {
  return typeof x === 'object' && x !== null && issued.has(x);
}

// "Update with main" is a write to the head branch of a pull request, so it is bound to the person's click
// the same way a merge is. An `UpdateClick` is made in one place (the cockpit's message handler), only for the person's OWN pull request, and
// carries the head branch so the allow-list can run the protected-branch floor item (`no-force-or-protected-push`) before anything runs. It is
// not a `MergeClick` and a `MergeClick` is not an `UpdateClick`: neither can stand in for the other.
export interface UpdateClick {
  readonly kind: 'update-click';
  /** `[HOST/]owner/name`, as passed to `gh --repo`. */
  readonly repo: string;
  readonly number: number;
  /** The head commit the person was looking at (a stale click is refused before this is made). */
  readonly headSha: string;
  /** The pull request's head branch: never a protected one. */
  readonly headRef: string;
  /** True only for the signed-in person's own pull request. */
  readonly own: boolean;
  readonly at: number;
}

const issuedUpdates = new WeakSet<object>();

/** THE ONE PLACE an update click is made: the cockpit's Update with main handler. */
export function updateClickFromUi(click: { repo: string; number: number; headSha: string; headRef: string; own: boolean }, at: number): UpdateClick {
  const c: UpdateClick = Object.freeze({ kind: 'update-click', repo: click.repo, number: click.number, headSha: click.headSha, headRef: click.headRef, own: click.own, at });
  issuedUpdates.add(c);
  return c;
}

/** True only for an object `updateClickFromUi` made. */
export function isUpdateClick(x: unknown): x is UpdateClick {
  return typeof x === 'object' && x !== null && issuedUpdates.has(x);
}
