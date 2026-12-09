// The mode engine's injectable seams — same "narrow slice of
// SidecarManager" style as decide/ports.ts's DecisionSidecar and
// record/ports.ts's RecordSidecar, so engine.ts stays testable with fakes
// and never imports `vscode` or the real sidecar connection itself.

import type { ExecMode } from '../wizard/types.js';

/** The only thing ModeEngine needs from the sidecar connection: a
 * request/response round trip against jobs-core's `mode_rpc.rs`
 * (the design notes B1/P2). */
export interface ModeSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** Where the engine's local cache of the current mode is read from and
 * written to. Production wires this to `vscode.ExtensionContext.workspaceState`
 * (the design notes P2: "Mode is persisted per workspace") — genuinely
 * per-workspace, unlike `globalStorageUri`, which decide/record use for
 * data shared across every workspace a sidecar might serve (Kink #17). */
export interface ModeStore {
  get(): ExecMode | undefined;
  set(mode: ExecMode): void;
}
