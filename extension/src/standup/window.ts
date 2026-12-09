// The period a standup or a worklog covers, in the user's local time. Pure:
// the caller passes `now`, so tests pin the clock. "Today" starts at local
// midnight and stays fixed through the day, which keeps a worklog's start
// stable: logging more time later the same day proposes only the new minutes.

import type { PeriodKind, Window } from './ports.js';

function localMidnight(now: Date, daysBack: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysBack, 0, 0, 0, 0);
}

function dayLabel(d: Date): string {
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function windowFor(kind: PeriodKind, now: Date): Window {
  const today = localMidnight(now, 0);
  const yesterday = localMidnight(now, 1);
  switch (kind) {
    case 'today':
      return { sinceMs: today.getTime(), untilMs: now.getTime(), label: `today (${dayLabel(today)})` };
    case 'yesterday':
      return { sinceMs: yesterday.getTime(), untilMs: today.getTime(), label: `yesterday (${dayLabel(yesterday)})` };
    default:
      return { sinceMs: yesterday.getTime(), untilMs: now.getTime(), label: `${dayLabel(yesterday)} to ${dayLabel(today)}` };
  }
}
