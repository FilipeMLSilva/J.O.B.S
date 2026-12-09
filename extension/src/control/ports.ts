// The kill switch's injectable seams (the design notes B2) — same "narrow
// slice, vscode-free" style as decide/ports.ts, so engine.ts stays
// unit-testable with fakes and never imports `vscode` itself.

/** The only thing ControlEngine needs from the sidecar: a request/response round trip. */
export interface ControlSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** What the status bar shows. `unavailable` means the sidecar could not be
 * asked — never a guess at "running" or "stopped". */
export type ControlState =
  | { kind: 'unavailable' }
  | { kind: 'known'; stopped: boolean; runningCount: number };

/** Renders ControlState (the status bar item in production). */
export interface ControlView {
  render(state: ControlState): void;
}

/** Non-blocking toast, same rule as decide/ports.ts's Notifier. */
export interface ControlNotifier {
  info(message: string): void;
  error(message: string): void;
}
