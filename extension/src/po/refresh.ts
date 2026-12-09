//

import type { TimerPort } from '../inbox/types.js';

export const PO_FOCUSED_MS = 60_000;
export const PO_UNFOCUSED_MS = 30 * 60_000;

export interface PoRefresherDeps<V> {
  /** The tracker read (`readTracker` in production): every PO request is made inside it and nowhere else. */
  read: () => Promise<V>;
  /** True while the window is in PO mode. */
  active: () => boolean;
  focused: () => boolean;
  timers: TimerPort;
  onView?: (view: V) => void;
  log?: (line: string) => void;
}

export type PoRefreshResult<V> = { ran: true; view: V } | { ran: false; reason: 'not-po-mode' | 'failed'; message?: string };

export class PoRefresher<V> {
  private timer: unknown;
  private started = false;
  private inflight: Promise<PoRefreshResult<V>> | undefined;
  private latest: V | undefined;
  private latestAt: number | undefined;

  constructor(private readonly deps: PoRefresherDeps<V>) {}

  get view(): V | undefined {
    return this.latest;
  }

  /** When the last successful read finished (ms), for the S1 freshness line. */
  get readAt(): number | undefined {
    return this.latestAt;
  }

  /** Begin: reads now when PO mode is active, and keeps the schedule. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.modeChanged();
  }

  dispose(): void {
    this.started = false;
    this.clear();
  }

  /** The mode changed. PO became active: read now, then keep the schedule. Otherwise: stop the timer, request nothing. */
  modeChanged(): void {
    if (!this.started) return;
    if (!this.deps.active()) {
      this.clear();
      return;
    }
    void this.refresh();
  }

  /** The window gained or lost focus: the cadence changes, so the one timer is re-armed. */
  setFocused(): void {
    if (this.started) this.arm();
  }

  /** The S1 Refresh button. Refuses outside PO mode (no PO request in Dev); a second call while one runs joins it. */
  refresh(): Promise<PoRefreshResult<V>> {
    if (!this.deps.active()) return Promise.resolve({ ran: false, reason: 'not-po-mode' });
    this.inflight ??= this.run().finally(() => {
      this.inflight = undefined;
      this.arm();
    });
    return this.inflight;
  }

  private async run(): Promise<PoRefreshResult<V>> {
    try {
      const view = await this.deps.read();
      this.latest = view;
      this.latestAt = Date.now();
      this.deps.onView?.(view);
      return { ran: true, view };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log?.(`[jobs-po] tracker refresh failed: ${message}`);
      return { ran: false, reason: 'failed', message };
    }
  }

  private clear(): void {
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    this.clear();
    if (!this.started || !this.deps.active()) return;
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = undefined;
      void this.refresh();
    }, this.deps.focused() ? PO_FOCUSED_MS : PO_UNFOCUSED_MS);
  }
}
