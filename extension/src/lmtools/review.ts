// E1: the review tool reuses the C2 ReviewEngine, which needs a poster and a
// UI. The tool's poster cannot post, its UI is silent, and it calls the engine
// with `draftOnly`: the sidecar creates no decision and stores no draft, so
// nothing lands in "Waiting on me". Posting stays in the C2 command flow.

import type { ApprovedReview, ReviewPoster } from '../review/ports.js';
import type { ReviewUi } from '../review/engine.js';

export class NoPoster implements ReviewPoster {
  async post(_review: ApprovedReview): Promise<void> {
    throw new Error('the language-model tool cannot post a review');
  }
}

export const quietReviewUi: ReviewUi = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  approvalWaiting: () => undefined,
};
