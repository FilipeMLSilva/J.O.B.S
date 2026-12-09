// Production wiring: ties the vscode-free DocsReindexEngine to the real
// file watcher, the real timer, and the sidecar's `docs/*` methods, and
// registers the `J.O.B.S: Re-index docs` command (the design notes C10). The
// one entry point extension.ts calls — mirrors record/index.ts's
// startRecordCapture and briefing/index.ts's startBriefing.

import * as vscode from 'vscode';
import { DocsReindexEngine } from './engine.js';
import type { DocsSidecar } from './ports.js';
import { SidecarDocsIndexer } from './sink.js';
import { realScheduler, vsCodeMarkdownWatcher } from './vscodePorts.js';

export function startDocsReindex(context: vscode.ExtensionContext, sidecar: DocsSidecar): DocsReindexEngine {
  const indexer = new SidecarDocsIndexer(
    sidecar,
    context.globalStorageUri.fsPath,
    () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
  );
  const engine = new DocsReindexEngine({
    indexer,
    watcher: vsCodeMarkdownWatcher,
    scheduler: realScheduler,
    log: (message) => console.log(`[jobs-docs] ${message}`),
  });
  engine.start();
  context.subscriptions.push({ dispose: () => engine.dispose() });

  const reindexCommand = vscode.commands.registerCommand('jobs.reindexDocs', () => {
    engine.reindexFullCommand().catch((err: unknown) => {
      console.log(`[jobs-docs] re-index command failed — ${err instanceof Error ? err.message : String(err)}`);
    });
  });
  context.subscriptions.push(reindexCommand);

  return engine;
}

export { DocsReindexEngine } from './engine.js';
