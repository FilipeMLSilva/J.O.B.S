// Heartbeat monitor behind degraded mode (the design notes B2). Every
// `intervalMs` it runs each probe under a `probeTimeoutMs` deadline; a probe
// must fail `failThreshold` times in a row before it counts as down, so a
// single slow ping never flashes a banner. With the defaults the worst case
// from "the thing died" to "banner shown" is
//   interval + timeout (first miss recorded) + interval + timeout (second)
// = 4 s, inside B2's 5 s bound; monitor.test.ts asserts it against a fake
// clock across several phases of the tick.

import type { DegradedState, DegradedView, Probe, ProbeName, Scheduler } from './ports.js';

export interface MonitorOptions {
  probes: Probe[];
  scheduler: Scheduler;
  view: DegradedView;
  intervalMs?: number;
  probeTimeoutMs?: number;
  failThreshold?: number;
  /** Fires on every transition (entering degraded, the down set changing,
   * recovering) — the seam incident reporting hangs off. */
  onChange?: (state: DegradedState, previous: DegradedState) => void;
}

export const DEFAULT_INTERVAL_MS = 1000;
export const DEFAULT_PROBE_TIMEOUT_MS = 1000;
export const DEFAULT_FAIL_THRESHOLD = 2;
/** A sidecar that is
 * only slow (a busy machine) is shown in the banner, but nothing is refused until it has been silent this long; a request meanwhile just waits for it. */
export const REFUSE_AFTER_MS = 10_000;

interface ProbeTrack {
  failures: number;
  /** Time of the first failed check of the current streak. */
  downSince: number | undefined;
}

const HEALTHY: DegradedState = { degraded: false, down: [], sidecarDownMs: 0 };

export function describeProbe(name: ProbeName): string {
  return name === 'sidecar' ? 'the J.O.B.S sidecar' : 'the MCP server';
}

/** Banner wording. Pure, so it is tested. */
export function formatDegradedBanner(state: DegradedState): string {
  const parts = state.down.map((name) => (name === 'sidecar' ? 'sidecar' : 'MCP'));
  return `J.O.B.S degraded: ${parts.join(' + ')} down`;
}

export class DegradedMonitor {
  private readonly intervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly failThreshold: number;
  private readonly tracks = new Map<ProbeName, ProbeTrack>();
  private last: DegradedState = HEALTHY;
  private cancel: (() => void) | undefined;

  constructor(private readonly options: MonitorOptions) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    this.failThreshold = options.failThreshold ?? DEFAULT_FAIL_THRESHOLD;
    for (const probe of options.probes) {
      this.tracks.set(probe.name, { failures: 0, downSince: undefined });
    }
  }

  start(): void {
    if (this.cancel) return;
    this.cancel = this.options.scheduler.every(() => this.tick(), this.intervalMs);
    this.tick();
  }

  stop(): void {
    this.cancel?.();
    this.cancel = undefined;
  }

  /** Current state, with `sidecarDownMs` measured up to now. */
  state(): DegradedState {
    return this.compute();
  }

  /** Why a mode that needs `needs` cannot run right now, or `undefined` when
   * it can. The wording is for the user; callers show it and do not run. */
  refusalFor(needs: ProbeName[]): string | undefined {
    const state = this.compute();
    const blocked = needs.filter((name) => state.down.includes(name) && (name !== 'sidecar' || state.sidecarDownMs >= REFUSE_AFTER_MS));
    if (blocked.length === 0) return undefined;
    const what = blocked.map((n) => (n === 'sidecar' ? `sidecar silent ${Math.round(state.sidecarDownMs / 1000)} s` : 'MCP server down')).join(', ');
    return `J.O.B.S unavailable (${what}). Nothing started; retries on its own.`;
  }

  private tick(): void {
    for (const probe of this.options.probes) {
      void this.runProbe(probe).then((result) => this.record(probe.name, result));
    }
  }

  private runProbe(probe: Probe): Promise<'up' | 'down' | 'unmonitored'> {
    return new Promise((resolve) => {
      const cancelTimeout = this.options.scheduler.after(() => resolve('down'), this.probeTimeoutMs);
      probe.check().then(
        (result) => {
          cancelTimeout();
          resolve(result);
        },
        () => {
          cancelTimeout();
          resolve('down');
        },
      );
    });
  }

  private record(name: ProbeName, result: 'up' | 'down' | 'unmonitored'): void {
    const track = this.tracks.get(name);
    if (!track) return;
    if (result === 'down') {
      track.failures += 1;
      track.downSince ??= this.options.scheduler.now();
    } else {
      track.failures = 0;
      track.downSince = undefined;
    }
    this.publish();
  }

  private compute(): DegradedState {
    const down: ProbeName[] = [];
    let sidecarDownMs = 0;
    for (const [name, track] of this.tracks) {
      if (track.failures >= this.failThreshold) {
        down.push(name);
        if (name === 'sidecar' && track.downSince !== undefined) {
          sidecarDownMs = this.options.scheduler.now() - track.downSince;
        }
      }
    }
    return { degraded: down.length > 0, down, sidecarDownMs };
  }

  private publish(): void {
    const next = this.compute();
    const changed =
      next.degraded !== this.last.degraded ||
      next.down.length !== this.last.down.length ||
      next.down.some((name, i) => name !== this.last.down[i]);
    if (!changed) return;
    const previous = this.last;
    this.last = next;
    if (next.degraded) this.options.view.show(next);
    else this.options.view.clear();
    this.options.onChange?.(next, previous);
  }
}
