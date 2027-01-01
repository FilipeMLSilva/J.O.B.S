// Production wiring: ties the vscode-free RecordCapture (capture.ts) to the
// real vscode event sources (vscodeSources.ts) and to the sidecar's
// `record/*` methods over the bridge. The one entry point extension.ts
// calls (the design notes, milestone B3) — mirrors bridge.ts's
// createSidecarManager for the sidecar connection itself.

import * as vscode from 'vscode';
import { RecordCapture } from './capture.js';
import { pauseMark } from './pauseMark.js';
import { SidecarRecordSink, type RecordSidecar } from './sink.js';
import { vsCodeFileEvents, vsCodeGitEvents, vsCodeTerminalEvents } from './vscodeSources.js';

export function startRecordCapture(context: vscode.ExtensionContext, sidecar: RecordSidecar): RecordCapture {
  const sink = new SidecarRecordSink(sidecar);
  const capture = new RecordCapture({
    sink,
    held: pauseMark(context.globalStorageUri.fsPath, (message) => console.log(`[jobs-record] ${message}`)),
    fileEvents: vsCodeFileEvents,
    gitEvents: vsCodeGitEvents,
    terminalEvents: vsCodeTerminalEvents,
    log: (message) => console.log(`[jobs-record] ${message}`),
  });

  // The extension's own global storage directory — survives a VSIX update
  // (Kink #19) the same way the sidecar lock file does.
  sink.init(context.globalStorageUri.fsPath).catch((err: unknown) => {
    console.log(
      `[jobs-record] failed to initialize record store — ${err instanceof Error ? err.message : String(err)}`,
    );
  });

  capture.start();
  context.subscriptions.push({ dispose: () => capture.dispose() });
  return capture;
}

export { RecordCapture } from './capture.js';
export { containsProbableSecret, maskSecrets } from './masking.js';
export type { RecordSidecar } from './sink.js';
