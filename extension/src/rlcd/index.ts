// Production wiring for `J.O.B.S: Local decisions` (the design notes C9).
// The one entry point extension.ts calls.

import * as vscode from 'vscode';
import { RlcdEngine } from './engine.js';
import type { RlcdSidecar } from './ports.js';
import { vsCodeRlcdSettings, vsCodeRlcdUi } from './vscodePorts.js';

export function startRlcdView(context: vscode.ExtensionContext, sidecar: RlcdSidecar): RlcdEngine {
  const engine = new RlcdEngine({
    sidecar,
    ui: vsCodeRlcdUi,
    settings: vsCodeRlcdSettings,
    storagePath: context.globalStorageUri.fsPath,
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.showLocalDecisions', () => {
      engine.show().catch(() => undefined);
    }),
    vscode.commands.registerCommand('jobs.undoLastAutomaticDecision', () => {
      engine.undoLast().catch(() => undefined);
    }),
  );
  return engine;
}

export { RlcdEngine } from './engine.js';
