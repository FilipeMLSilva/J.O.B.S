// The window's one in-depth review runner (review/deepReview.ts), shared by the cockpit's Review, the review chat's jobsReviewDraft and
// Open the review chat. Set by the PR services' wiring (viewers/panel.ts); undefined before (callers then keep their older paths).

import type { DeepReviews } from './deepReview.js';

let current: DeepReviews | undefined;

export function setDeepReviewHub(d: DeepReviews | undefined): void {
  current = d;
}

export function deepReviewHub(): DeepReviews | undefined {
  return current;
}
