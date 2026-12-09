// The briefing engine's injectable seams — same "narrow slice of
// SidecarManager" style as record/sink.ts's `RecordSidecar` and
// decide/ports.ts's `DecisionSidecar`, so engine.ts stays testable with
// fakes and never imports `vscode` or the real sidecar connection itself.

/** The only thing BriefingEngine needs from the sidecar connection: a
 * request/response round trip. */
export interface BriefingSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** Returns Unix milliseconds. Injectable so tests are deterministic
 * instead of racing real wall-clock time — same seam capture.ts's `Clock`
 * uses. */
export type Clock = () => number;

/** Where "since last open"/"sidecar was down" state persists across VS
 * Code restarts — a narrow slice of `vscode.Memento`. */
export interface BriefingState {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Promise<void>;
}
