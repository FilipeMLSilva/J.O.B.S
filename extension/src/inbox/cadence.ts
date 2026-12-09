// When the live inbox next polls. Pure, so the tests need no clock and no timers.
//
// 10 minutes while the window has focus, 30 while it does not (`jobs.inbox.focusedMinutes` / `unfocusedMinutes`).
// Never faster than GitHub's own `X-Poll-Interval` for /notifications, and never inside a backoff after a 403/429.
// A manual refresh ignores all three: it is always allowed.

import { tunable } from '../resilience/tunables.js';

export const DEFAULT_FOCUSED_MINUTES = 10;
export const DEFAULT_UNFOCUSED_MINUTES = 30;
const MIN_MINUTES = 1;
const MAX_MINUTES = 24 * 60;
// The backoff numbers are tunables (resilience/tunables.ts: inbox.backoff.baseMs, inbox.backoff.capMs, inbox.retryAfterCapMs), read at call time.

export interface CadenceSettings {
  focusedMinutes: number;
  unfocusedMinutes: number;
}

function clampMinutes(value: unknown, dflt: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : dflt;
  return Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, n));
}

export function cadenceMs(focused: boolean, s: CadenceSettings): number {
  return focused ? clampMinutes(s.focusedMinutes, DEFAULT_FOCUSED_MINUTES) * 60_000 : clampMinutes(s.unfocusedMinutes, DEFAULT_UNFOCUSED_MINUTES) * 60_000;
}

/** Milliseconds from `now` until the next automatic poll. */
export function nextDelay(input: {
  now: number;
  lastPollAt: number | undefined;
  focused: boolean;
  settings: CadenceSettings;
  pollIntervalSec: number | undefined;
  backoffUntil: number;
}): number {
  const every = Math.max(cadenceMs(input.focused, input.settings), (input.pollIntervalSec ?? 0) * 1000);
  const due = (input.lastPollAt ?? input.now) + every;
  return Math.max(0, due - input.now, input.backoffUntil - input.now);
}

/**
 * How long to back off after the `attempts`-th failure in a row. A server's `Retry-After` (or the rate-limit reset)
 * is honoured; without one it doubles from a minute up to an hour.
 */
export function backoffDelay(attempts: number, retryAfterMs: number | undefined): number {
  const exp = Math.min(tunable('inbox.backoff.capMs'), tunable('inbox.backoff.baseMs') * 2 ** Math.max(0, attempts - 1));
  if (retryAfterMs !== undefined) return Math.min(tunable('inbox.retryAfterCapMs'), Math.max(retryAfterMs, 1000));
  return exp;
}
