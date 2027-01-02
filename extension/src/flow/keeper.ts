// Flow mode's keeper: looks at the queue every few seconds and carries out the moves core.ts names, one after another. It owns no second way to do anything:
// each move is the function behind the button a person would have pressed (the ports), with its own guards. `vscode`-free.
//
// Windows share the memory file. A try is written down BEFORE the move, in one closed step with the decision to make it: the other window then sees that it is
// not due. A window that dies in the middle has used a try.
import { background, type Service } from '../pace/pace.js';
import { heavy, moveId, NEEDS, nextMoves, noteTry, settle, slowed, type FlowInput, type FlowMemory, type Move } from './core.js';
import type { FlowStore } from './store.js';

export const LOOK_MS = 20_000;
/** A move that takes longer goes on by itself, and the others have their turn: one ticket that waits (for Jira, for an answer) does not hold the rest. */
export const PATIENCE_MS = 45_000;

export interface Carried {
  ok: boolean;
  why?: string;
}

export interface KeeperPorts {
  /** Flow is the mode, its switches are on, and nothing stopped J.O.B.S. Asked again before every move. */
  on(): boolean;
  /** The queue as it is now, without the memory. Undefined: it was not read yet, so nothing is decided. */
  look(): Omit<FlowInput, 'memory' | 'now'> | undefined;
  /** Reads which flows are on, before a look decides anything. One that cannot be read stops the look: a ticket could go the wrong way. */
  ready?(): Promise<void>;
  carry(m: Move): Promise<Carried>;
  store: FlowStore;
  trace(line: string): void;
  /** The memory changed, or a move was made: the screen is drawn again. */
  changed(mem: FlowMemory): void;
  now?: () => number;
  /** For the tests. */
  patience?: number;
  /** How long this service still wants quiet (0: ask away). */
  quiet?(s: Service): number;
  /** Between two moves that begin work of a model, so that several tickets do not all read and ask in the same second. */
  gapMs?: number;
}

const idOf = (m: Move): string => moveId(m as Move & { mark?: string });
/** How the functions behind the buttons say that a service wants quiet. */
const LIMITED = /\b429\b|rate.?limit|slow down/i;
/** A flow that has its own full measure for now: the ticket waits for its next turn, and no try is used up. */
const FULL = /already started \d+ times|is at work on \d+/;
const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class Keeper {
  private looking: Promise<void> | undefined;
  private again = false;
  /** The moves still under way after the patience ran out. */
  private readonly under = new Set<string>();
  private lastHeavy = -Infinity;

  constructor(private readonly p: KeeperPorts) {}

  /** One look. A call while one is under way asks for one more after it, never for two at once. */
  look(): Promise<void> {
    if (this.looking) {
      this.again = true;
      return this.looking;
    }
    this.looking = this.run().finally(() => {
      this.looking = undefined;
    });
    return this.looking;
  }

  private async run(): Promise<void> {
    do {
      this.again = false;
      try {
        await this.once();
      } catch (err) {
        this.p.trace(`[jobs-flow] this look failed, the next one tries again: ${words(err)}`);
      }
    } while (this.again && this.p.on());
  }

  private now(): number {
    return (this.p.now ?? Date.now)();
  }

  private async once(): Promise<void> {
    if (!this.p.on()) return;
    await this.p.ready?.();
    const seen = this.p.look();
    if (!seen) return;
    const mem = await this.keep((had) => {
      const next = settle({ ...seen, memory: had, now: this.now() });
      return JSON.stringify(next) === JSON.stringify(had) ? had : next;
    });
    for (const m of nextMoves({ ...seen, memory: mem, now: this.now() })) {
      if (!this.p.on()) return; // switched off, or stopped, between two moves
      if (NEEDS[m.do].some((s) => (this.p.quiet?.(s) ?? 0) > 0)) continue; // it keeps its place, and no try is used up
      if (heavy(m)) {
        if (this.now() - this.lastHeavy < (this.p.gapMs ?? 0)) continue; // at the next look
        this.lastHeavy = this.now();
      }
      await this.make(m, seen);
    }
  }

  private async keep(change: (mem: FlowMemory) => FlowMemory): Promise<FlowMemory> {
    let wrote = false;
    const mem = await this.p.store.update((had) => {
      const next = change(had);
      wrote = next !== had;
      return next;
    });
    if (wrote) this.p.changed(mem);
    return mem;
  }

  private async make(m: Move, seen: Omit<FlowInput, 'memory' | 'now'>): Promise<void> {
    const id = idOf(m);
    if (this.under.has(id)) return;
    let mine = false;
    const mem = await this.keep((had) => {
      mine = nextMoves({ ...seen, memory: had, now: this.now() }).some((x) => idOf(x) === id); // another window may have made it since the look
      return mine ? noteTry(had, m, this.now()) : had;
    });
    if (!mine) return;
    this.p.trace(`[jobs-flow] ${m.do} ${m.key}, try ${mem.tries[id]!.n}`);
    this.under.add(id);
    const work = (async (): Promise<'done'> => {
      const said = await background({ what: m.key, paused: () => !this.p.on() }, () => this.p.carry(m)).catch((err: unknown): Carried => ({ ok: false, why: words(err) }));
      const again = m.do === 'resume' && slowed(seen.items.find((x) => x.id === m.itemId)); // it goes on after the model's limit
      const limited = again || (!said.ok && (LIMITED.test(said.why ?? '') || (m.do === 'flow' && FULL.test(said.why ?? '')) || NEEDS[m.do].some((s) => (this.p.quiet?.(s) ?? 0) > 0)));
      const out = { ...said, ...(limited ? { limited } : {}) };
      if (!out.ok) this.p.trace(`[jobs-flow] ${m.do} ${m.key} did not go: ${out.why ?? 'no reason given'}`);
      await this.keep((had) => noteTry(had, m, this.now(), out));
      return 'done';
    })().finally(() => this.under.delete(id));
    let clock: ReturnType<typeof setTimeout> | undefined;
    const first = await Promise.race([work, new Promise<'late'>((r) => (clock = setTimeout(() => r('late'), this.p.patience ?? PATIENCE_MS)))]).finally(() => clearTimeout(clock));
    if (first === 'late') {
      this.p.trace(`[jobs-flow] ${m.do} ${m.key} takes long; the others go on`);
      work.catch((err: unknown) => this.p.trace(`[jobs-flow] ${m.do} ${m.key}: ${words(err)}`));
    }
  }
}
