// Production wiring for `J.O.B.S: Show plan` (the design notes C3). The one
// entry point extension.ts calls.

import * as vscode from 'vscode';
import { PlanEngine } from './engine.js';
import type { PlanSidecar } from './ports.js';
import { vsCodePlanUi } from './vscodePorts.js';

export function startPlanView(context: vscode.ExtensionContext, sidecar: PlanSidecar): PlanEngine {
  const engine = new PlanEngine({ sidecar, ui: vsCodePlanUi, storagePath: context.globalStorageUri.fsPath });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.showPlan', (ticketId?: unknown) => {
      engine.showPlan(typeof ticketId === 'string' ? ticketId : undefined).catch(() => undefined);
    }),
  );
  return engine;
}

export { PlanEngine } from './engine.js';
