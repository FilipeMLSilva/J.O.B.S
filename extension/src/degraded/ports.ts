// Degraded mode's injectable seams (the design notes B2: "MCP killed ->
// degraded banner in <= 5 s"). Free of `vscode` and of real timers so the
// 5 s bound is asserted against a fake clock, not wall-clock sleeps.

/** What a probe watches. `mcp` has no production probe yet — the MCP client
 * is not wired into the extension — so it is exercised through fakes. */
export type ProbeName = 'sidecar' | 'mcp';

/** `unmonitored` means "no signal either way right now" (e.g. the sidecar is
 * still on its first start, or another window owns it) — it neither counts
 * as a failure nor as proof of health. */
export type ProbeResult = 'up' | 'down' | 'unmonitored';

export interface Probe {
  readonly name: ProbeName;
  check(): Promise<ProbeResult>;
}

/** Time and timers, injectable. */
export interface Scheduler {
  now(): number;
  /** Repeats `fn` every `ms`; returns a cancel function. */
  every(fn: () => void, ms: number): () => void;
  /** Runs `fn` once after `ms`; returns a cancel function. */
  after(fn: () => void, ms: number): () => void;
}

export interface DegradedState {
  degraded: boolean;
  /** Probes currently confirmed down. */
  down: ProbeName[];
  /** How long the sidecar has been down (0 when it is not). Measured from
   * the first failed heartbeat, never estimated. */
  sidecarDownMs: number;
}

/** Shows / clears the banner (a status bar item in production). */
export interface DegradedView {
  show(state: DegradedState): void;
  clear(): void;
}
