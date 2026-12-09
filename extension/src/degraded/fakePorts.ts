// Deterministic fakes for degraded/ports.ts. FakeScheduler is a manual clock:
// nothing fires until `advance` moves time, so the 5 s bound is asserted in
// virtual milliseconds.

import type { DegradedState, DegradedView, Probe, ProbeName, ProbeResult, Scheduler } from './ports.js';

interface Timer {
  at: number;
  fn: () => void;
  repeat?: number;
  cancelled: boolean;
}

export class FakeScheduler implements Scheduler {
  private t = 0;
  private readonly timers: Timer[] = [];

  now(): number {
    return this.t;
  }

  every(fn: () => void, ms: number): () => void {
    return this.add({ at: this.t + ms, fn, repeat: ms, cancelled: false });
  }

  after(fn: () => void, ms: number): () => void {
    return this.add({ at: this.t + ms, fn, cancelled: false });
  }

  private add(timer: Timer): () => void {
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }

  /** Moves virtual time forward, firing due timers in order and letting
   * promise continuations settle after each one. */
  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const due = this.timers
        .filter((timer) => !timer.cancelled && timer.at <= target)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.t = due.at;
      if (due.repeat !== undefined) due.at += due.repeat;
      else due.cancelled = true;
      due.fn();
      await settle();
    }
    this.t = target;
  }
}

/** Lets already-resolved promise chains run. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

/** A probe whose answer the test flips: 'hang' never resolves (a wedged
 * process), 'throw' rejects immediately (a closed pipe). */
export class FakeProbe implements Probe {
  mode: ProbeResult | 'hang' | 'throw' = 'up';
  checks = 0;

  constructor(readonly name: ProbeName) {}

  check(): Promise<ProbeResult> {
    this.checks += 1;
    if (this.mode === 'hang') return new Promise(() => {});
    if (this.mode === 'throw') return Promise.reject(new Error('probe failed'));
    return Promise.resolve(this.mode);
  }
}

export class FakeDegradedView implements DegradedView {
  readonly shown: DegradedState[] = [];
  clears = 0;
  /** Virtual time of each `show`, when a scheduler was supplied. */
  readonly shownAt: number[] = [];

  constructor(private readonly scheduler?: Scheduler) {}

  show(state: DegradedState): void {
    this.shown.push(state);
    this.shownAt.push(this.scheduler?.now() ?? 0);
  }

  clear(): void {
    this.clears += 1;
  }
}
