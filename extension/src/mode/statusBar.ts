// Production wiring for the Dev/PO mode toggle: ties the vscode-free
// ModeEngine to a real status bar item, the command palette, and
// `context.workspaceState` (per-workspace persistence, the design notes
// P2). Never imported by a test — same split as decide/panel.ts vs
// decide/engine.ts.
//
// "One toggle, visible at all times in the status bar ... plus the wizard
// and the command palette" (the design notes's Mode gate section): this
// file is the status bar + command-palette half; the wizard's own step
// (wizard/modeStep.ts) sets the workspace's *default* mode, separately.

import * as vscode from 'vscode';
import type { ExecMode } from '../wizard/types.js';
import { notifyService } from '../notify/register.js';
import { ModeEngine, nextMode } from './engine.js';
import { modeChanges } from './modeChanges.js';
import type { ModeSidecar } from './ports.js';

let engine: ModeEngine | undefined;

class WorkspaceModeStore {
  constructor(private readonly context: vscode.ExtensionContext) {}

  get(): ExecMode | undefined {
    const value = this.context.workspaceState.get<string>('jobs.mode');
    return value === 'dev' || value === 'po' ? value : undefined;
  }

  set(mode: ExecMode): void {
    void this.context.workspaceState.update('jobs.mode', mode);
  }
}

/** Build (once) the `ModeEngine` this extension host shares between the
 * status bar and the toggle command, and pull the sidecar's own current
 * mode once at startup. */
export function getModeEngine(context: vscode.ExtensionContext, sidecar: ModeSidecar): ModeEngine {
  if (!engine) {
    engine = new ModeEngine(sidecar, new WorkspaceModeStore(context));
  }
  return engine;
}

/** M-3: the mode item is gone (the cockpit's top bar shows the mode). Kept as a no-op so the call in extension.ts still
 * compiles until the orchestrator removes it; `jobs.toggleMode` stays on the palette and in the cockpit. */
export function createModeStatusBarItem(_context: vscode.ExtensionContext): void {
  void _context;
}

/** The mode this window is in, once the engine exists (the notification service holds the other mode's entries). */
export function currentMode(): ExecMode | undefined {
  return engine?.mode;
}

/** Reads the sidecar's own view of the mode — call
 * once the sidecar is ready, so a window that attaches to an
 * already-running sidecar (Kink #17: two windows share one sidecar) shows
 * its real mode rather than this window's own last-known default. */
export async function refreshModeStatusBar(): Promise<void> {
  if (!engine) return;
  try {
    const before = engine.mode;
    await engine.init();
    if (engine.mode !== before) modeChanges.emit(engine.mode); // another window switched the shared sidecar's mode
  } catch (err) {
    console.log(`[jobs-mode] refresh failed — ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** `jobs.toggleMode`: switches at once, no quick pick. The cockpit's Dev/PO
 * segment passes the mode it names; the palette, with no argument, switches to the other one. It is the person's own switch,
 * so pending "Needs you" items do not hold it (only a running task does); each Dev/PO write still checks the mode it runs in.
 * A refusal still shows its pointer, per B1/P2. */
export async function runToggleModeCommand(target?: unknown): Promise<void> {
  if (!engine) return;
  const current = engine.mode;
  const next = nextMode(current, target);
  if (next === current) {
    return;
  }

  const result = await engine.setMode(next, { byPerson: true });
  if (result.ok) {
    notifyService()?.modeChanged(); // the bell now shows this mode's entries
    modeChanges.emit(next); // the new mode's refresh starts now, the old one stops (inbox/panel.ts, cockpit/panel.ts, po/actions/register.ts)
    return;
  }

  vscode.window.showWarningMessage(`J.O.B.S: couldn't switch mode — ${result.message ?? result.reason ?? 'refused'}`);
}
