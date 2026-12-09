// Wiring for staleness.ts (never imported by a test). Checks when the window
// regains focus and when the wizard opens; notifies once per installed build.

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { askButtons } from './cockpit/pageAskVscode.js';
import { RELOAD_NOTICE, noticeDecision, staleReason, type BuildStamp } from './staleness.js';

const SEEN_KEY = 'jobs.stale.seenActivation';

function stampOf(dir: string): BuildStamp | undefined {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: string };
    const built = fs.statSync(path.join(dir, 'dist', 'extension.js')).mtimeMs;
    return { version: String(pkg.version), path: dir, builtAt: Math.round(built) };
  } catch {
    return undefined;
  }
}

export function startStaleCheck(context: vscode.ExtensionContext): () => void {
  const running = stampOf(context.extensionPath);
  let told = '';
  // First activation ever on this machine/profile: the extension was just installed, so say nothing.
  let first = context.globalState.get<boolean>(SEEN_KEY) !== true;
  if (first) void context.globalState.update(SEEN_KEY, true);
  const check = (): void => {
    if (!running) return;
    // After a reinstall the registry points at the new folder; the old one may be gone.
    const current = vscode.extensions.getExtension(context.extension.id);
    const reason = staleReason(running, current ? stampOf(current.extensionPath) : undefined);
    const decision = noticeDecision(reason, told, first);
    first = false;
    told = decision.told;
    if (!decision.show || !reason) return;
    void askButtons(`${RELOAD_NOTICE} (${reason}).`, ['Reload Window'], { toast: true }).then((choice) => {
      if (choice === 'Reload Window') void vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
  };
  context.subscriptions.push(
    vscode.window.onDidChangeWindowState((s) => {
      if (s.focused) check();
    }),
    vscode.extensions.onDidChange(check),
  );
  return check;
}
