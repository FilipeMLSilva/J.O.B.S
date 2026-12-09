// The production wiring for the sidecar bridge: the one place that ties
// SidecarManager (vscode-free, unit tested) to `vscode.lm` and to the
// extension's storage directory for the cross-window lock file. Never
// imported by a test — the routing it wires is models/routing.ts.

import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { SidecarLock, sidecarSocketPath } from './lock.js';
import { resolveSidecarCommand } from './sidecarCommand.js';
import { SidecarManager } from './sidecarManager.js';
import { createModelServices } from './models/register.js';
import { GATEKEEPER_MESSAGE, looksLikeGatekeeperBlock } from './firstRun/firstRun.js';
import { offerMacSteps } from './firstRun/index.js';
import { liveBinaryProvider, readLiveBinary } from './expose/liveBinary.js';

/**
 * Expose goes live: the exposed source's own build when live mode is on and one exists, else undefined (the bundled
 * binary). Before the live engine exists this reads the build recorded by an earlier session; afterwards the engine decides.
 */
function liveSidecarBinary(): string | undefined {
  if (process.env.JOBS_CORE_BIN) return undefined; // an explicit binary (the integration tests) always wins
  const provider = liveBinaryProvider();
  if (provider) return provider();
  const cfg = vscode.workspace.getConfiguration('jobs.expose');
  return readLiveBinary({ home: os.homedir(), configuredPath: cfg.get<string>('path', '~/.copilot/jobs'), liveSetting: cfg.get<boolean>('live', true) });
}

export function createSidecarManager(context: vscode.ExtensionContext): SidecarManager {
  let macNoticeShown = false;
  const lockPath = path.join(context.globalStorageUri.fsPath, 'sidecar.lock.json');
  return new SidecarManager({
    resolveCommand: () => {
      const live = liveSidecarBinary();
      return live ? { command: live, args: ['serve'], cwd: context.extensionPath } : resolveSidecarCommand(context.extensionPath);
    },
    modelProvider: createModelServices(context).provider, // Stage I: routed by role (extension/src/models)
    lock: new SidecarLock(lockPath),
    socketPath: sidecarSocketPath(lockPath),
    // Never strips quarantine for the user: only points at the walkthrough's Mac step, once per session.
    onSpawnProblem: (problem) => {
      if (macNoticeShown || !looksLikeGatekeeperBlock(process.platform, problem)) return;
      macNoticeShown = true;
      void offerMacSteps(GATEKEEPER_MESSAGE);
    },
    log: (message) => console.log(`[jobs-bridge] ${message}`),
  });
}
