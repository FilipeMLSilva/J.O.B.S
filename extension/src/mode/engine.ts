// The Dev/PO mode toggle's pure logic (the design notes, "Mode gate" /
// milestone P2), free of `vscode` so it is unit-testable with fakes
// (ports.ts) — statusBar.ts is the production wiring, never imported by a
// test, same split as decide/panel.ts vs decide/engine.ts.
//
// "A hard boundary enforced in code ... never a prompt instruction the
// model could be talked out of" (the design notes's Mode gate section):
// the actual boundary is jobs-guard's `Gate::check`, enforced server-side
// at every real tool-call site — this engine is the UI's honest reflection
// of that boundary, never a second copy of it. `setMode` always asks
// jobs-core's `mode_rpc.rs` first and only updates the local cache on an
// `ok: true` reply; a refusal never flips `mode` locally, so the status
// bar can't show a mode the sidecar didn't actually switch to.

import type { ExecMode } from '../wizard/types.js';
import type { ModeSidecar, ModeStore } from './ports.js';

export const DEFAULT_MODE: ExecMode = 'dev';

/** The mode `jobs.toggleMode` switches to: the one named (the cockpit's Dev/PO segment), else the other one (the palette). */
export function nextMode(current: ExecMode, target?: unknown): ExecMode {
  if (target === 'dev' || target === 'po') return target;
  return current === 'dev' ? 'po' : 'dev';
}

/** What `mode/set` answered, mirrored 1:1 from `mode_rpc.rs`'s JSON shape
 * (`{"ok": true, "mode": ...}` or `{"ok": false, "reason": ..., "message":
 * ..., "mode": ...}`). */
export interface SetModeResult {
  ok: boolean;
  mode: ExecMode;
  reason?: 'task_running' | 'decision_pending';
  message?: string;
}

/** What `mode/checkTool` answered. */
export interface CheckToolResult {
  allowed: boolean;
  mode: ExecMode;
  tool: string;
  message?: string;
  pointer?: string;
}

function isExecMode(value: unknown): value is ExecMode {
  return value === 'dev' || value === 'po';
}

export class ModeEngine {
  private current: ExecMode;

  constructor(
    private readonly sidecar: ModeSidecar,
    private readonly store: ModeStore,
  ) {
    this.current = store.get() ?? DEFAULT_MODE;
  }

  /** The status bar's/panel's current mode — the local cache, kept in
   * sync with the sidecar by `init`/`setMode`. Never awaits anything, so
   * it can back a status bar item's label directly. */
  get mode(): ExecMode {
    return this.current;
  }

  /** Pull the sidecar's own view of the current mode (e.g. after a fresh
   * sidecar start, before this window has switched anything itself) and
   * cache it locally. */
  async init(): Promise<ExecMode> {
    const result = await this.sidecar.request<{ mode: string }>('mode/get', {});
    if (isExecMode(result.mode)) {
      this.current = result.mode;
      this.store.set(this.current);
    }
    return this.current;
  }

  /** Ask the sidecar to switch mode. Never auto-switches on a refusal —
   * `mode` (and the persisted store) only change when the sidecar answers
   * `ok: true`; a refusal's `reason`/`message` come straight back for the
   * caller to show (e.g. as an information message pointing at "why").
   * `byPerson`: the person's own toggle, which a pending decision does not
   * hold (a running task still does). */
  async setMode(next: ExecMode, opts: { byPerson?: boolean } = {}): Promise<SetModeResult> {
    const params = opts.byPerson ? { mode: next, byPerson: true } : { mode: next };
    const result = await this.sidecar.request<SetModeResult>('mode/set', params);
    if (result.ok && isExecMode(result.mode)) {
      this.current = result.mode;
      this.store.set(this.current);
    }
    return result;
  }

  /** Pre-flight a tool call against the current mode without attempting
   * it — the status bar/wizard can grey out or warn before a command
   * even reaches a real tool-call site. Never the only enforcement: the
   * real gate is server-side, at each tool's own call site
   * (the design notes B1). */
  async checkTool(tool: string): Promise<CheckToolResult> {
    return this.sidecar.request<CheckToolResult>('mode/checkTool', { tool });
  }
}
