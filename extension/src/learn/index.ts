// Production wiring for E6 (the design notes Stage E): usage recording and
// `J.O.B.S: Learned preferences`. Never imported by a test, same split as
// record/index.ts vs record/capture.ts.

import * as path from 'node:path';
import * as vscode from 'vscode';
import type { SidecarManager } from '../sidecarManager.js';
import { INSTRUCTIONS_FILENAME, probeInstructionsLocation } from '../wizard/globalInstructionsStep.js';
import { VsCodeInstructionsConfigPort } from '../wizard/vscodePorts.js';
import { LearnController, type Choice, type LearnUi } from './controller.js';
import { bindUsageRecorder, noteCommandRun } from './hub.js';
import { observeSidecar, UsageRecorder } from './usage.js';
import { askPick, askPickMany, askText } from '../cockpit/pageAskVscode.js';

const enabled = (): boolean => vscode.workspace.getConfiguration('jobs.learn').get<boolean>('enabled', true);

// Record `jobs.*` command runs. This wraps `registerCommand` once, at import
// time, so it is in place before any command registers; if the host does not
// let the wrapper stick, commands are simply not recorded (LM tools still are).
let commandsWrapped = false;
try {
  const original = vscode.commands.registerCommand.bind(vscode.commands);
  (vscode.commands as { registerCommand: typeof original }).registerCommand = ((id: string, callback: (...args: unknown[]) => unknown, thisArg?: unknown) =>
    original(
      id,
      (...args: unknown[]) => {
        if (id.startsWith('jobs.')) noteCommandRun(id);
        return callback.apply(thisArg, args);
      },
      undefined,
    )) as typeof original;
  commandsWrapped = true;
} catch {
  commandsWrapped = false;
}

class VsCodeLearnUi implements LearnUi {
  pick<T>(title: string, items: Choice<T>[]): Promise<T | undefined> {
    return askPick(title, items);
  }
  pickMany<T>(title: string, items: Choice<T>[]): Promise<T[] | undefined> {
    return askPickMany(title, items);
  }
  input(title: string, value: string): Promise<string | undefined> {
    return askText(title, { value });
  }
  info(message: string): void {
    void vscode.window.showInformationMessage(message);
  }
  warn(message: string): void {
    void vscode.window.showWarningMessage(message);
  }
}

export function registerLearn(context: vscode.ExtensionContext, sidecar: SidecarManager): void {
  const storagePath = context.globalStorageUri.fsPath;
  const repoPaths = () => (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  const recorder = new UsageRecorder(sidecar, storagePath, {
    enabled,
    repo: () => repoPaths()[0],
    now: () => Date.now(),
    log: (m) => console.log(m),
  });
  observeSidecar(sidecar, recorder);
  bindUsageRecorder(recorder);
  context.subscriptions.push({ dispose: () => bindUsageRecorder(undefined) });
  if (!commandsWrapped) console.log('[jobs-learn] command runs are not recorded (the host did not allow wrapping registerCommand); LM tool use is');

  const controller = new LearnController(sidecar, storagePath, new VsCodeLearnUi(), {
    // The same file the wizard's Copilot instructions step installs.
    async globalFile() {
      try {
        const loc = await probeInstructionsLocation(new VsCodeInstructionsConfigPort(storagePath));
        return path.join(loc.dir, INSTRUCTIONS_FILENAME);
      } catch {
        return undefined;
      }
    },
    repoPaths,
    enabled,
  });
  const guarded = (fn: () => Promise<unknown>) => async () => {
    try {
      await fn();
    } catch (err) {
      void vscode.window.showWarningMessage(`J.O.B.S learning: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.learnedPreferences', guarded(() => controller.manage())),
    vscode.commands.registerCommand('jobs.pauseLearning', guarded(() => controller.setPaused(true))),
    vscode.commands.registerCommand('jobs.resumeLearning', guarded(() => controller.setPaused(false))),
  );
}
