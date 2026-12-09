// start-up is measurable. `vscode`-free. A StartupTimer takes timing marks; each goes to the J.O.B.S output channel and is
// appended to `startup.jsonl` in global storage (local only: phase names and milliseconds, no company data). The Health report shows the last start.

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface StartupMark {
  name: string;
  /** Milliseconds since the start (the timer's origin). */
  atMs: number;
  /** Milliseconds since the previous mark. */
  sinceMs: number;
}

export class StartupTimer {
  private readonly list: StartupMark[] = [];
  private lastAt = 0;
  /**
   * `now`: a millisecond clock (default `performance.now`). `origin`: the clock reading the start is counted from (default: when the timer was made).
   */
  constructor(
    readonly id: string,
    private readonly now: () => number = () => performance.now(),
    private readonly origin: number = now(),
  ) {}

  mark(name: string): StartupMark {
    const atMs = Math.round(this.now() - this.origin);
    const mark: StartupMark = { name, atMs, sinceMs: atMs - this.lastAt };
    this.lastAt = atMs;
    this.list.push(mark);
    return mark;
  }

  marks(): readonly StartupMark[] {
    return this.list;
  }
}

export function markLine(m: StartupMark): string {
  return `[jobs-startup] +${m.atMs} ms  ${m.name} (${m.sinceMs} ms since the last mark)`;
}

export const STARTUP_FILE = 'startup.jsonl';
const MAX_BYTES = 200_000;

interface Row extends StartupMark {
  id: string;
  at: string;
}

/** Append one mark. Never throws: a start-up record must not be able to break the start. The file is cut to its newest half when it grows past 200 KB. */
export function appendMark(dir: string, mark: StartupMark, id: string): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, STARTUP_FILE);
    try {
      if (fs.statSync(file).size > MAX_BYTES) {
        const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        fs.writeFileSync(file, lines.slice(Math.floor(lines.length / 2)).join('\n') + '\n');
      }
    } catch {
      // no file yet
    }
    const row: Row = { id, at: new Date().toISOString(), ...mark };
    fs.appendFileSync(file, JSON.stringify(row) + '\n');
  } catch {
    // local diagnostics only
  }
}

export interface StartupRecord {
  id: string;
  at: string;
  marks: StartupMark[];
  totalMs: number;
}

/** The newest start in the file: every mark that carries the id of the last valid row. Undefined when there is none. */
export function lastStartup(dir: string): StartupRecord | undefined {
  let rows: Row[] = [];
  try {
    rows = fs
      .readFileSync(path.join(dir, STARTUP_FILE), 'utf8')
      .split('\n')
      .flatMap((l) => {
        try {
          const r = JSON.parse(l) as Partial<Row>;
          return typeof r.id === 'string' && typeof r.name === 'string' && typeof r.atMs === 'number' && typeof r.sinceMs === 'number' ? [r as Row] : [];
        } catch {
          return [];
        }
      });
  } catch {
    return undefined;
  }
  const last = rows.at(-1);
  if (!last) return undefined;
  const marks = rows.filter((r) => r.id === last.id).map(({ name, atMs, sinceMs }) => ({ name, atMs, sinceMs }));
  return { id: last.id, at: last.at, marks, totalMs: Math.max(...marks.map((m) => m.atMs)) };
}

/** The Health report's start-up section. */
export function startupSection(rec: StartupRecord | undefined): string {
  if (!rec) return '\n## Last start\n\nNo start-up record yet: it is written at each start.\n';
  const rows = rec.marks.map((m) => `- ${m.name}: ${m.sinceMs} ms (at ${m.atMs} ms)`);
  return `\n## Last start\n\nStarted ${rec.at}. From the first mark to the last: ${rec.totalMs} ms.\n\n${rows.join('\n')}\n`;
}
