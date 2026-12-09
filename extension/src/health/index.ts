// Production wiring for `J.O.B.S: Health report` (the design notes D6). The one
// entry point extension.ts calls, like audit/index.ts.

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getModelServices } from '../models/register.js';
import { modelsStatus } from '../models/status.js';
import { lastStartup } from '../startup.js';
import { HealthEngine } from './engine.js';
import type { HealthSidecar } from './ports.js';
import { vsCodeHealthPrompter, vsCodeHealthRepos } from './vscodePorts.js';

/**
 * This window's extension host log. An extension's own log folder (`context.logUri`) sits next to `exthost.log`, so it is one level up.
 * The newest 2 MB only. Never throws: `undefined` when the file is not there.
 */
export function readExthostLog(extensionLogDir: string): string | undefined {
  try {
    const file = path.join(path.dirname(extensionLogDir), 'exthost.log');
    const size = fs.statSync(file).size;
    const max = 2_000_000;
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(size, max));
      fs.readSync(fd, buf, 0, buf.length, Math.max(0, size - max));
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function startHealth(context: vscode.ExtensionContext, sidecar: HealthSidecar): HealthEngine {
  const engine = new HealthEngine({
    sidecar,
    prompter: vsCodeHealthPrompter,
    repos: vsCodeHealthRepos,
    storagePath: context.globalStorageUri.fsPath,
    startup: () => lastStartup(context.globalStorageUri.fsPath),
    exthostLog: () => readExthostLog(context.logUri.fsPath),
    models: async () => {
      await getModelServices()?.probe();
      return modelsStatus();
    },
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.healthReport', () => {
      engine.report().catch((err: unknown) => {
        console.log(`[jobs-health] report command failed — ${err instanceof Error ? err.message : String(err)}`);
      });
    }),
  );
  return engine;
}

export { HealthEngine } from './engine.js';
