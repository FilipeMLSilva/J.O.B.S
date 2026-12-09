// Vscode-free production ports for the live path, shared by both hosts: the
// extension (live/panel.ts) and the headless runner (headless/). Moved out of
// panel.ts so neither host copies them.

import type { Sleeper, StopCheck } from './ports.js';

export class TimerSleeper implements Sleeper {
  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/** The slice of the sidecar connection a stop check needs. */
export interface StopCheckSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** Reads the kill switch from the sidecar; when the sidecar cannot be asked,
 * treats the switch as latched so a long wait ends rather than spins. */
export class SidecarStopCheck implements StopCheck {
  constructor(private readonly sidecar: StopCheckSidecar) {}

  async isStopped(): Promise<boolean> {
    try {
      return (await this.sidecar.request<{ stopped: boolean }>('control/status', {})).stopped;
    } catch {
      return true;
    }
  }
}
