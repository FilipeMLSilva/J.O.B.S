//. One pacer for the window: every mass Jira action (Dev's Assign to me (N), Start (N), Mark refined
// (N); PO's Pending changes Apply and the Board's bulk moves) waits its turn here, at least `gapMs` after the one before. A ticket waiting is "queued"
// (the queues draw it under Running, Queued) until its own action begins. A single click never waits: only the mass actions come through here. vscode-free.

import { tunable } from '../resilience/tunables.js';

export interface PacerDeps {
  /** The gap between two actions (ms), read at each turn (`jira.massActionGapSeconds`). */
  gapMs: () => number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class JiraPacer {
  private tail: Promise<unknown> = Promise.resolve();
  private lastStart = Number.NEGATIVE_INFINITY;
  private readonly waiting = new Map<string, number>();
  private readonly listeners = new Set<() => void>();

  constructor(private readonly d: PacerDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** The ticket keys (upper case) waiting for their turn, in order. */
  queued(): string[] {
    return [...this.waiting.keys()];
  }

  isQueued(key: string): boolean {
    return this.waiting.has(key.toUpperCase());
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private changed(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // a listener never stops the queue
      }
    }
  }

  /** A queue of its own (PO's Pending changes) shows its tickets as queued before their turns come; `unmark` when one starts or is dropped. */
  mark(keys: readonly string[]): void {
    for (const key of keys) this.waiting.set(key.toUpperCase(), (this.waiting.get(key.toUpperCase()) ?? 0) + 1);
    if (keys.length) this.changed();
  }

  unmark(key: string): void {
    const k = key.toUpperCase();
    const left = (this.waiting.get(k) ?? 0) - 1;
    if (left > 0) this.waiting.set(k, left);
    else this.waiting.delete(k);
    this.changed();
  }

  /** Queues one Jira action for `key`: it runs after the ones queued before it, at least the gap after the last one began. Its failure is its own. */
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const k = key.toUpperCase();
    this.waiting.set(k, (this.waiting.get(k) ?? 0) + 1);
    this.changed();
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const turn = async (): Promise<T> => {
      const wait = this.lastStart + Math.max(0, this.d.gapMs()) - this.now();
      if (wait > 0) await sleep(wait);
      this.lastStart = this.now();
      const left = (this.waiting.get(k) ?? 1) - 1;
      if (left > 0) this.waiting.set(k, left);
      else this.waiting.delete(k);
      this.changed();
      return fn();
    };
    const next = this.tail.then(turn, turn);
    this.tail = next.catch(() => undefined);
    return next;
  }

  /** Every item queued at once (so all show Queued), each run in its turn; the outcomes in the items' order, a throw being that item's failure. */
  async all<T>(items: readonly T[], keyOf: (t: T) => string, one: (t: T) => Promise<{ ok: boolean; reason?: string }>): Promise<{ ok: boolean; reason?: string }[]> {
    return Promise.all(items.map((t) => this.run(keyOf(t), () => one(t)).catch((err: unknown) => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }))));
  }
}

let shared: JiraPacer | undefined;
/** The window's one pacer: its gap is `jira.massActionGapSeconds` (10 s by default), read at each turn. */
export function jiraPacer(): JiraPacer {
  shared ??= new JiraPacer({ gapMs: () => tunable('jira.massActionGapSeconds') * 1000 });
  return shared;
}
export function setJiraPacer(p: JiraPacer | undefined): void {
  shared = p;
}
