// The bell's history: kept on this machine (`notify-history.json` in J.O.B.S storage), capped at 500 entries or 30
// days, newest first, grouped by local day. Written atomically like the feed state. Free of `vscode`.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { HistoryStorePort, NotifyEntry } from './types.js';

export const HISTORY_FILE = 'notify-history.json';
const DAY_MS = 24 * 60 * 60 * 1000;

/** Drops entries older than `days` (by their last event) and keeps the newest `max`. Pure; input order is not assumed. */
export function prune(entries: readonly NotifyEntry[], now: number, max: number, days: number): NotifyEntry[] {
  const keep = entries.filter((e) => now - e.lastAt <= days * DAY_MS);
  keep.sort((a, b) => b.lastAt - a.lastAt);
  return keep.slice(0, Math.max(0, max));
}

export interface DayGroup {
  /** `Today`, `Yesterday`, or `Mon 6 Oct 2026`. */
  label: string;
  entries: NotifyEntry[];
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Newest first, one group per local day. */
export function groupByDay(entries: readonly NotifyEntry[], now: number): DayGroup[] {
  const sorted = [...entries].sort((a, b) => b.lastAt - a.lastAt);
  const today = startOfDay(now);
  const yesterday = startOfDay(today - 1);
  const groups: DayGroup[] = [];
  for (const e of sorted) {
    const day = startOfDay(e.lastAt);
    const d = new Date(day);
    const label = day === today ? 'Today' : day === yesterday ? 'Yesterday' : `${DAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
    const last = groups[groups.length - 1];
    if (last && last.label === label) last.entries.push(e);
    else groups.push({ label, entries: [e] });
  }
  return groups;
}

export class FileHistoryStore implements HistoryStorePort {
  private readonly file: string;
  constructor(storageDir: string) {
    this.file = path.join(storageDir, HISTORY_FILE);
  }

  private last: Promise<unknown> = Promise.resolve();

  async load(): Promise<NotifyEntry[]> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.file, 'utf8')) as { version?: number; entries?: NotifyEntry[] } | null;
      return parsed?.version === 1 && Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch {
      return [];
    }
  }

  async save(entries: NotifyEntry[]): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    // one after another: two notices in one moment wrote the same working file, and the second found it gone
    const go = this.last.then(async () => {
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ version: 1, entries }, null, 2), 'utf8');
      await fs.rename(tmp, this.file);
    });
    this.last = go.catch(() => undefined);
    await go;
  }
}

/** For tests and hosts without a disk. */
export class MemoryHistoryStore implements HistoryStorePort {
  saved: NotifyEntry[] = [];
  constructor(public initial: NotifyEntry[] = []) {}
  async load(): Promise<NotifyEntry[]> {
    return structuredClone(this.initial);
  }
  async save(entries: NotifyEntry[]): Promise<void> {
    this.saved = structuredClone(entries);
  }
}
