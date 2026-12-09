// The Self-Review round counts of a chat job's push, per worktree and branch, kept in run storage so a window restart cannot reset the loop's cap.
// `vscode`-free. A Map-shaped store (get / set / delete) that writes through to one small JSON file; a missing, empty or damaged file is simply no memory.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { SelfLoopState } from '../devagent/pipeline/selfLoop.js';

export interface LoopMemo {
  rounds: number;
  loop: SelfLoopState;
}

/** What the push reads and writes: Map-shaped, so an in-memory Map works too (tests, a host with no run storage). */
export interface LoopMemory {
  get(key: string): LoopMemo | undefined;
  set(key: string, memo: LoopMemo): unknown;
  delete(key: string): unknown;
}

/** An entry nobody touched for this long is dropped (a worktree that went quiet). */
export const LOOP_KEEP_MS = 14 * 86_400_000;
/** The previous diff of a loop is kept to see what a fix round took out; a huge one is cut (the check then sees less, never more). */
const MAX_PREV_DIFF = 200_000;

interface Saved extends LoopMemo {
  at: number;
}

const valid = (v: unknown): v is Saved => {
  const o = v as Partial<Saved> | null;
  return !!o && typeof o === 'object' && Number.isInteger(o.rounds) && (o.rounds as number) >= 0 && typeof o.at === 'number' && !!o.loop && Array.isArray(o.loop.history);
};

export class PersistentLoops implements LoopMemory {
  private readonly map = new Map<string, Saved>();

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { loops?: unknown };
      const loops = raw && typeof raw === 'object' ? raw.loops : undefined;
      if (loops && typeof loops === 'object' && !Array.isArray(loops)) {
        for (const [k, v] of Object.entries(loops)) if (valid(v) && this.now() - v.at <= LOOP_KEEP_MS) this.map.set(k, v);
      }
    } catch {
      // no file, an empty one or a damaged one: no memory, and the next write makes a good file
    }
  }

  get(key: string): LoopMemo | undefined {
    const s = this.map.get(key);
    return s ? { rounds: s.rounds, loop: s.loop } : undefined;
  }

  set(key: string, memo: LoopMemo): this {
    const loop: SelfLoopState = { history: memo.loop.history, ...(memo.loop.prevDiff !== undefined ? { prevDiff: memo.loop.prevDiff.slice(0, MAX_PREV_DIFF) } : {}) };
    this.map.set(key, { rounds: memo.rounds, loop, at: this.now() });
    this.save();
    return this;
  }

  delete(key: string): boolean {
    const had = this.map.delete(key);
    if (had) this.save();
    return had;
  }

  private save(): void {
    try {
      const text = JSON.stringify({ loops: Object.fromEntries(this.map) });
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, text, 'utf8');
      if (!readFileSync(tmp, 'utf8').length) return;
      renameSync(tmp, this.file);
    } catch {
      // run storage is a convenience for the cap, never a reason to fail a push
    }
  }
}
