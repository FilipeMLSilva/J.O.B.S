// Production wiring for `J.O.B.S: Export audit` (the design notes D2). The one
// entry point extension.ts calls, like docs/index.ts.

import * as vscode from 'vscode';
import { AuditExportEngine } from './engine.js';
import type { AuditSidecar } from './ports.js';
import { systemAuditClock, vsCodeAuditPrompter } from './vscodePorts.js';

export function startAuditExport(context: vscode.ExtensionContext, sidecar: AuditSidecar): AuditExportEngine {
  const engine = new AuditExportEngine({
    sidecar,
    prompter: vsCodeAuditPrompter,
    clock: systemAuditClock,
    storagePath: context.globalStorageUri.fsPath,
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.exportAudit', () => {
      engine.exportAudit().catch((err: unknown) => {
        console.log(`[jobs-audit] export command failed — ${err instanceof Error ? err.message : String(err)}`);
      });
    }),
  );
  return engine;
}

export { AuditExportEngine } from './engine.js';
