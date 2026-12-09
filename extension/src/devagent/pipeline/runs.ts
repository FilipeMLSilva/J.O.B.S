// Pipeline runs may go side by side, on different tickets, each with its own worktree, ledger row and stage bar. This is the
// one rule that keeps them apart: ONE run per ticket at a time, and a second request for the same ticket is refused with a clear message.
// Budget and the kill switch stay global (the sidecar's budget guard and `control/stopAll` already are). No `vscode` import.

import { LEASE_FRESH_MS, LEASE_HEARTBEAT_MS, type LeaseStore } from './runLease.js';

export type Claim = { ok: true; end: () => void } | { ok: false; reason: string };

export class RunRegistry {
  private readonly active = new Map<string, number>();
  /** The window's leases (runLease.ts): one per run in flight, refreshed while it lives, so a run another window lost is told from one that runs. */
  private leases: LeaseStore | undefined;
  private beat: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  /** Keep a lease per run from now on (set once, when the storage is known); undefined stops it. */
  useLeases(store: LeaseStore | undefined): void {
    if (this.beat) clearInterval(this.beat);
    this.beat = undefined;
    this.leases = store;
    if (!store) return;
    for (const k of this.active.keys()) store.put(k);
    this.beat = setInterval(() => {
      for (const k of this.active.keys()) this.leases?.put(k);
    }, LEASE_HEARTBEAT_MS);
    this.beat.unref?.();
  }

  private otherWindow(key: string) {
    const store = this.leases;
    if (!store?.owner) return undefined;
    let l = store.probe ? store.probe(key) : store.read(key);
    if (l === 'unknown') l = store.probe?.(key); // caught half-written: look once more; still unreadable = nobody provably owns it
    if (!l || l === 'unknown' || l.owner === store.owner) return undefined;
    return this.now() - l.at < LEASE_FRESH_MS ? l : undefined;
  }

  /** True when a run of this ticket is in flight in this window. */
  isRunning(ticketKey: string): boolean {
    return this.active.has(ticketKey.trim().toUpperCase());
  }

  begin(ticketKey: string): Claim {
    const key = ticketKey.trim().toUpperCase();
    const since = this.active.get(key);
    if (since !== undefined) {
      const at = new Date(since).toISOString().slice(11, 16);
      return { ok: false, reason: `${key} is already running here (started ${at} UTC). One run per ticket at a time: let it finish, or stop it with Stop all. Nothing was started.` };
    }
    // One run per ticket across windows: a fresh lease another window owns is a run that is going; say so, start nothing
    const other = this.otherWindow(key);
    if (other) {
      const at = new Date(other.at).toISOString().slice(11, 16);
      return { ok: false, reason: `${key} is running in another VS Code window (last seen ${at} UTC, process ${other.pid}). One run per ticket at a time: let it finish, or stop it in that window (Stop all). Nothing was started here.` };
    }
    this.active.set(key, this.now());
    this.leases?.put(key);
    let ended = false;
    return {
      ok: true,
      end: () => {
        if (ended) return;
        ended = true;
        this.active.delete(key);
        this.leases?.drop(key);
      },
    };
  }

  /** The tickets with a run in flight, oldest first. */
  running(): string[] {
    return [...this.active.entries()].sort((a, b) => a[1] - b[1]).map(([k]) => k);
  }
}

/** The editor window's registry: one per extension host. */
export const pipelineRuns = new RunRegistry();

/** Runs `run` for the ticket when no run of it is in flight; otherwise `refused(reason)` and `run` is never called. The claim is released
 * when `run` ends, however it ends. */
export async function withTicketClaim<T>(registry: RunRegistry, ticketKey: string, run: () => Promise<T>, refused: (reason: string) => T): Promise<T> {
  const claim = registry.begin(ticketKey);
  if (!claim.ok) return refused(claim.reason);
  try {
    return await run();
  } finally {
    claim.end();
  }
}
