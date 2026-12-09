// The production sidecar probe, kept vscode-free so it is testable with a
// fake manager. The MCP probe has no production implementation yet (the MCP
// client is not wired into the extension); DegradedMonitor takes any Probe,
// so it plugs in here without touching the monitor.

import type { Probe, ProbeResult } from './ports.js';

/** The slice of SidecarManager the probe reads. */
export interface PingableSidecar {
  readonly currentState: 'starting' | 'ready' | 'restarting' | 'stopped';
  ping(): Promise<unknown>;
  /** How long the oldest non-ping request has been in flight; undefined when none is. */
  busyForMs?(): number | undefined;
}

/** A sidecar busy with one request for longer than this is treated as hung again (the ping decides). */
export const BUSY_GRACE_MS = 120_000;

export function createSidecarProbe(manager: PingableSidecar): Probe {
  return {
    name: 'sidecar',
    async check(): Promise<ProbeResult> {
      // First start and "another window owns the sidecar" are not failures.
      if (manager.currentState === 'starting' || manager.currentState === 'stopped') return 'unmonitored';
      if (manager.currentState === 'restarting') return 'down';
      // The sidecar answers one request at a time: a ping queued behind a long request is late, not lost. It is up while
      // that request is younger than the grace; the ping is not piled up behind it.
      const busy = manager.busyForMs?.();
      if (busy !== undefined && busy < BUSY_GRACE_MS) return 'up';
      await manager.ping();
      return 'up';
    },
  };
}
