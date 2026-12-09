// The queue state of a PR the Inbox tracks, from its snapshot (stage S5). Kept apart from states.ts because it reads the PR model
// (CI and review roll-ups), and the PR model reads states.ts: one direction only.

import { ciOf, reviewOf } from '../viewers/prModel.js';
import { classifyPr, type PrInput, type QueueState } from './states.js';

/**
 * The state of a PR the Inbox tracks, from its snapshot. The snapshot has no creation time or commit times, so the red timers and
 * "new commits since you" cannot apply: only the states the snapshot proves are named (your own PR; a review asked of you). Anything
 * else is left without a pill rather than guessed.
 */
export function classifySnap(snap: { repo: string; number: number; title: string; author: string; mine: boolean; reviewRequested: boolean; state: string; reviews: { user: string; state: string }[]; checks: { name: string; conclusion: string | null }[]; labels?: string[]; headRef?: string }): QueueState | undefined {
  if (snap.state !== 'open' || (!snap.mine && !snap.reviewRequested)) return undefined;
  const ci = ciOf(snap.checks).state;
  const review = reviewOf(snap.reviews, snap.reviewRequested ? ['you'] : []);
  const input: PrInput = { repo: snap.repo, number: snap.number, title: snap.title, author: snap.author, draft: false, ci, review, merge: 'unknown', ...(snap.labels ? { labels: snap.labels } : {}), ...(snap.headRef ? { headRef: snap.headRef } : {}) };
  return classifyPr(input, { now: 0, me: snap.mine ? snap.author : '' });
}
