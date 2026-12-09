// The decide panel's injectable seams — same "narrow slice of
// SidecarManager" style as record/sink.ts's `RecordSidecar`, so engine.ts
// stays testable with fakes and never imports `vscode` or the real sidecar
// connection itself.

/** The only thing DecideEngine needs from the sidecar connection: a
 * request/response round trip. Deliberately narrower than SidecarManager's
 * full surface. */
export interface DecisionSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** A non-blocking toast pointing at the panel — never a modal (A7 "Kinks
 * ironed out" #14). Fired once per batch of newly-arrived pending items,
 * not once per item. Returns whether the viewer acted on it (clicked
 * through to open the panel); production ignores nothing arbitrary here —
 * a fake in tests can simulate either answer. */
export interface Notifier {
  notifyWaiting(pendingCount: number): Promise<boolean>;
}
