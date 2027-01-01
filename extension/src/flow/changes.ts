// What changed on the person's boards since they were last read, for the flows that start when a ticket changes. The last reading is kept on the disk, so a
// reload does not make every ticket new; the first reading of all says nothing. `vscode`-free.

import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { retry } from '../fileLock.js';
import type { TicketInput } from '../queue/states.js';
import type { FlowEvent } from '../flows/runner.js';

interface Seen {
  /** How often it changed: what makes a change that comes back later a new one, the same for every window that sees it. */
  n: number;
  status: string;
  labels: readonly string[];
}
export type Snapshot = Readonly<Record<string, Seen>>;
type TicketEvent = Extract<FlowEvent, { use: 'on.ticket' }>;

/** A board that failed to load once must not make its tickets new again when it comes back: those that are gone are kept, up to this many. */
const KEEP = 5_000;

export const snapshotOf = (tickets: readonly TicketInput[], before: Snapshot = {}): Snapshot => {
  const now = Object.fromEntries(
    tickets.map((t): [string, Seen] => {
      const [key, status, labels] = [t.key.toUpperCase(), t.status.trim(), [...(t.labels ?? [])]];
      const was = before[key];
      return [key, { n: !was ? 0 : was.status === status && was.labels.join() === labels.join() ? was.n : was.n + 1, status, labels }];
    }),
  );
  const gone = Object.entries(before).filter(([k]) => !now[k]);
  return Object.fromEntries([...gone, ...Object.entries(now)].slice(-KEEP));
};

export function changesOf(before: Snapshot, tickets: readonly TicketInput[]): TicketEvent[] {
  const out: TicketEvent[] = [];
  for (const t of tickets) {
    const key = t.key.toUpperCase();
    const was = before[key];
    const say = (when: string, value?: string): void => void out.push({ use: 'on.ticket', given: { ticket: key, title: t.summary }, change: { when, ...(value !== undefined ? { value } : {}), mark: [when, value, was ? String(was.n + 1) : ''].filter(Boolean).join('|').toLowerCase() } });
    if (!was) {
      say('is new on my boards');
      continue;
    }
    const status = t.status.trim();
    if (status.toLowerCase() !== was.status.toLowerCase()) say('moves to a status', status);
    const had = new Set(was.labels.map((l) => l.toLowerCase()));
    for (const l of t.labels ?? []) if (!had.has(l.toLowerCase())) say('gets a label', l);
  }
  return out;
}

/** Reads the boards for what changed, one reading after the other. */
export class TicketChanges {
  private key = '';
  private busy: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly file: string,
    private readonly emit: (ev: TicketEvent) => Promise<void>,
  ) {}

  /** `listen`: Flow is at work. Without it the reading is kept and nothing starts: what changed meanwhile is not made up for. */
  note(tickets: readonly TicketInput[], listen: boolean): Promise<void> {
    const key = `${listen}${JSON.stringify(tickets.map((t) => [t.key, t.status, t.labels]))}`;
    if (!tickets.length || key === this.key) return Promise.resolve(); // no answer from Jira is not an empty board
    this.key = key;
    const run = this.busy.then(async () => {
      const before = await this.read() /* another window may have written it */;
      const next = snapshotOf(tickets, before);
      const events = before && listen ? changesOf(before, tickets) : [];
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(next));
      await retry(() => fs.rename(tmp, this.file)); // another window, or the antivirus, may hold it for a moment
      for (const e of events) await this.emit(e);
    });
    this.busy = run.catch(() => undefined);
    return run;
  }

  private async read(): Promise<Snapshot | undefined> {
    try {
      const raw = JSON.parse(await fs.readFile(this.file, 'utf8')) as unknown;
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Snapshot) : undefined;
    } catch {
      return undefined;
    }
  }
}
