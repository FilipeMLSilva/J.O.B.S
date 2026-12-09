// E7: the schedule and catch-up engine, pure functions over a clock value.
// Nothing here reads the real clock; every function takes `now` in epoch ms,
// so the fake-clock tests drive it exactly.
//
// Rules this file owns:
//  - A time trigger is a wall-clock time in a zone. DST is handled by the zone
//    rules (Intl), not by adding 24 hours.
//  - A wall time that does not exist (spring-forward gap) runs at the first
//    instant after the gap. A wall time that happens twice (fall-back) runs at
//    the first occurrence only.
//  - Everything scheduled after the last handled instant and at or before now
//    is "due". Exactly one run results from any number of due slots: the latest.
//    It is a catch-up when older slots were skipped or the latest is late.
// Free of `vscode`.

import type { Day, Recipe, TimeTrigger } from './model.js';
import { DAYS } from './model.js';

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
/** A tick this late (or later) is a missed run that runs on catch-up, with a notice. */
export const DEFAULT_GRACE_MS = 5 * MINUTE;
/** Slots older than this are not searched for. */
const MAX_LOOKBACK_MS = 400 * DAY;

export function resolveZone(tz: string): string {
  if (tz !== 'local') return tz;
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(tz, f);
  }
  return f;
}

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
}

export function zonedParts(ms: number, tz: string): ZonedParts {
  const out: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return { year: out.year, month: out.month, day: out.day, hour: out.hour % 24, minute: out.minute };
}

/** Offset of `tz` from UTC at instant `ms`, in ms (positive east of Greenwich). */
export function zoneOffsetMs(ms: number, tz: string): number {
  const p = zonedParts(ms, tz);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
  return wall - Math.floor(ms / MINUTE) * MINUTE;
}

/** The instant a wall time happens in `tz`: first occurrence if it happens twice, first instant after the gap if it never does. */
export function wallToInstant(year: number, month: number, day: number, hour: number, minute: number, tz: string): number {
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0);
  const before = zoneOffsetMs(guess - DAY, tz);
  const after = zoneOffsetMs(guess + DAY, tz);
  const valid: number[] = [];
  for (const offset of new Set([before, after])) {
    const t = guess - offset;
    if (zoneOffsetMs(t, tz) === offset) valid.push(t);
  }
  if (valid.length > 0) return Math.min(...valid);
  // In a gap: the wall time was skipped. Run at the instant the gap ends.
  return guess - before;
}

function dayOf(year: number, month: number, day: number): Day {
  // getUTCDay: 0 = Sunday
  return DAYS[(new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7];
}

/** Every scheduled instant of `trigger` with `after < instant <= upTo`, ascending. */
export function slotsBetween(trigger: TimeTrigger, after: number, upTo: number): number[] {
  if (upTo <= after) return [];
  const tz = resolveZone(trigger.timezone);
  const [hh, mm] = trigger.at.split(':').map(Number);
  const from = Math.max(after, upTo - MAX_LOOKBACK_MS);
  const start = zonedParts(from - DAY, tz);
  const end = zonedParts(upTo + DAY, tz);
  const cursor = Date.UTC(start.year, start.month - 1, start.day);
  const last = Date.UTC(end.year, end.month - 1, end.day);
  const slots: number[] = [];
  for (let d = cursor; d <= last; d += DAY) {
    const date = new Date(d);
    const y = date.getUTCFullYear();
    const m = date.getUTCMonth() + 1;
    const dd = date.getUTCDate();
    if (!trigger.days.includes(dayOf(y, m, dd))) continue;
    const instant = wallToInstant(y, m, dd, hh, mm, tz);
    if (instant > from && instant <= upTo) slots.push(instant);
  }
  return slots.sort((a, b) => a - b);
}

/** The next scheduled instant strictly after `after`, or undefined within a year. */
export function nextSlot(trigger: TimeTrigger, after: number): number | undefined {
  const horizon = after + 8 * DAY;
  return slotsBetween(trigger, after, horizon)[0];
}

export interface DueRun {
  kind: 'fire';
  /** The scheduled instant being run. */
  slotMs: number;
  /** True when this is a missed run being made up, so the person must be told. */
  catchUp: boolean;
  /** Older due slots that are not run (only the latest runs, so a run happens once). */
  skipped: number;
  lateByMs: number;
}

/**
 * What a time recipe owes at `now`. `handledUpTo` is the instant up to which
 * the engine has already accounted for the schedule (set when the recipe is
 * created, resumed, edited, or has just run). A paused recipe owes nothing.
 */
export function dueRun(recipe: Recipe, handledUpTo: number, now: number, graceMs = DEFAULT_GRACE_MS): DueRun | undefined {
  if (recipe.paused || recipe.trigger.type !== 'time') return undefined;
  const slots = slotsBetween(recipe.trigger, handledUpTo, now);
  if (slots.length === 0) return undefined;
  const slotMs = slots[slots.length - 1];
  const lateByMs = now - slotMs;
  const skipped = slots.length - 1;
  return { kind: 'fire', slotMs, catchUp: skipped > 0 || lateByMs > graceMs, skipped, lateByMs };
}

/** "Mon-Fri", "every day", "Sat, Sun" */
export function describeDays(days: readonly Day[]): string {
  const set = new Set(days);
  if (set.size === 7) return 'every day';
  const idx = DAYS.filter((d) => set.has(d)).map((d) => DAYS.indexOf(d));
  const cap = (d: Day) => d[0].toUpperCase() + d.slice(1);
  const contiguous = idx.length > 2 && idx.every((v, i) => i === 0 || v === idx[i - 1] + 1);
  if (contiguous) return `${cap(DAYS[idx[0]])}-${cap(DAYS[idx[idx.length - 1]])}`;
  return idx.map((i) => cap(DAYS[i])).join(', ');
}

export function describeTrigger(recipe: Recipe): string {
  const t = recipe.trigger;
  if (t.type === 'event') {
    return { editorOpened: 'when the editor opens', prOpened: 'when a PR is opened', ticketAssigned: 'when a ticket is assigned to me' }[t.event];
  }
  return `${t.at}, ${describeDays(t.days)}${t.timezone === 'local' ? '' : ` (${t.timezone})`}`;
}
