//

import type { FeedEvent } from './feedTypes.js';

export type Chime = 'needs_you' | 'good_news';

export const CHIME_FILES: Readonly<Record<Chime, string>> = {
  needs_you: 'needs-you.wav',
  good_news: 'good-news.wav',
};

/** Which event types sound at all (the rest are badge only). */
export const NEEDS_YOU_TYPES = ['review_requested', 'changes_requested', 'mentioned', 'ci_failed'] as const;
export const GOOD_NEWS_TYPES = ['approved', 'merged'] as const;

/** "Needs you" outranks "good news": the one that matters is never drowned out. */
export function chimeFor(events: readonly Pick<FeedEvent, 'type' | 'tone'>[], opts: { enabled: boolean; focused: boolean }): Chime | undefined {
  if (!opts.enabled || !opts.focused) return undefined;
  if (events.some((e) => e.tone === 'needs_you')) return 'needs_you';
  if (events.some((e) => e.tone === 'good_news')) return 'good_news';
  return undefined;
}
