//the commands that drive a browser, a simulator, an emulator or a device (an
// end-to-end suite, a native build) take a slot of this machine; the next one waits its turn, in order, and says what it waits for. A unit test, a
// lint or a typecheck is never held. One gate per extension host (every run of the window shares it). Pure: no `vscode`.

import * as os from 'node:os';

/** A command that drives a simulator, an emulator or a device: one at a time on any machine. */
const DEVICE = /\bdetox\b|\bmaestro\b|\bxcodebuild\b|connected(?:Android|Debug)?Test\b|\bpatrol test\b|flutter test integration_test|\bappium\b/i;
/** A command that drives a browser, an end-to-end suite or a whole app build: as many at once as the machine allows. */
const HEAVY = /\bcypress\b|\bplaywright\b|\bwdio\b|\btestcafe\b|\bnightwatch\b|\bcodeceptjs\b|\btest:e2e\b|\be2e\b|\bgradlew\b|\bpod install\b|\bnext build\b|react-scripts build|\bexpo (?:run|build)\b/i;

export type HeavyKind = 'device' | 'heavy';

/** What a command costs the machine: a device slot, a heavy slot, or nothing (a unit test, a lint, a typecheck). */
export function heavyKindOf(command: string): HeavyKind | undefined {
  if (DEVICE.test(command)) return 'device';
  return HEAVY.test(command) ? 'heavy' : undefined;
}

/** How many heavy commands this machine takes at once: one per 8 cores and 16 GB, at least one, at most three. */
export function heavySlots(cpus = os.cpus().length, memBytes = os.totalmem()): number {
  return Math.max(1, Math.min(3, Math.floor(cpus / 8), Math.floor(memBytes / (16 * 1024 ** 3))));
}

interface Waiter {
  what: string;
  go: () => void;
  /** True once the run that queued it was stopped: when its turn comes it is dropped, not run. */
  cancelled?: () => boolean;
}

/** The turn of a command whose run was stopped while it waited came: it is dropped (nothing was started). */
export class QueueCancelled extends Error {
  constructor(what: string) {
    super(`${what} was dropped from the machine queue: its run was stopped before its turn`);
    this.name = 'QueueCancelled';
  }
}

export class MachineGate {
  private readonly running = new Map<HeavyKind, string[]>([['device', []], ['heavy', []]]);
  private readonly queue = new Map<HeavyKind, Waiter[]>([['device', []], ['heavy', []]]);
  private readonly listeners = new Set<() => void>();

  constructor(private readonly slots: Record<HeavyKind, number> = { device: 1, heavy: heavySlots() }) {}

  /** What holds the machine and what waits, for the cockpit. */
  state(): { kind: HeavyKind; running: string[]; waiting: string[] }[] {
    return (['device', 'heavy'] as const).map((kind) => ({ kind, running: [...this.running.get(kind)!], waiting: this.queue.get(kind)!.map((w) => w.what) }));
  }

  /** The labels (`what`) waiting for a slot. */
  waiting(): string[] {
    return [...this.queue.get('device')!, ...this.queue.get('heavy')!].map((w) => w.what);
  }

  onChange(l: () => void): () => void {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  }

  /** Runs `fn` once a slot of `kind` is free (a device command also takes a heavy slot: a simulator is a heavy load). `onWait` says what it waits behind. */
  async run<T>(kind: HeavyKind, what: string, fn: () => Promise<T>, onWait?: (behind: string[]) => void, cancelled?: () => boolean): Promise<T> {
    const kinds: HeavyKind[] = kind === 'device' ? ['device', 'heavy'] : ['heavy'];
    const taken: HeavyKind[] = [];
    try {
      for (const k of kinds) {
        await this.take(k, what, onWait, cancelled);
        taken.push(k);
      }
      // The run was stopped (Stop all, a rewind) while this waited: its turn goes to the next, the command never starts
      if (cancelled?.()) throw new QueueCancelled(what);
      return await fn();
    } finally {
      for (const k of taken) this.give(k, what);
    }
  }

  private async take(kind: HeavyKind, what: string, onWait?: (behind: string[]) => void, cancelled?: () => boolean): Promise<void> {
    const run = this.running.get(kind)!;
    const q = this.queue.get(kind)!;
    if (run.length < this.slots[kind] && q.length === 0) {
      run.push(what);
      this.emit();
      return;
    }
    onWait?.([...run, ...q.map((w) => w.what)]);
    await new Promise<void>((go) => {
      q.push({ what, go, ...(cancelled ? { cancelled } : {}) });
      this.emit();
    });
  }

  private give(kind: HeavyKind, what: string): void {
    const run = this.running.get(kind)!;
    const at = run.indexOf(what);
    if (at >= 0) run.splice(at, 1);
    const q = this.queue.get(kind)!;
    // a waiter whose run was stopped is let through at once: it takes the slot for an instant, sees it is cancelled in run() and gives it straight back
    const next = q.shift();
    if (next) {
      run.push(next.what);
      next.go();
    }
    this.emit();
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }
}

let gate: MachineGate | undefined;
/** The window's machine gate. */
export function machineGate(): MachineGate {
  return (gate ??= new MachineGate());
}

/** A check runner whose heavy commands take their turn on the machine (`label`: whose they are, e.g. the ticket key). */
export function gatedRunner<R extends { run(command: string, cwd: string, timeoutMs: number, keep?: number): Promise<unknown> }>(inner: R, label: string, onWait: (command: string, behind: string[]) => void, g: MachineGate = machineGate(), cancelled?: () => boolean): R {
  return {
    ...inner,
    run: (command: string, cwd: string, timeoutMs: number, keep?: number) => {
      const kind = heavyKindOf(command);
      if (!kind) return inner.run(command, cwd, timeoutMs, keep);
      return g
        .run(kind, `${label}: ${command}`, () => inner.run(command, cwd, timeoutMs, keep), (behind) => onWait(command, behind), cancelled)
        .catch((e: unknown) => {
          if (e instanceof QueueCancelled) return { code: null, output: 'Not run: the run was stopped while this command waited for the machine.', timedOut: false, ms: 0 };
          throw e;
        });
    },
  } as R;
}
