// Wires the terminal guard (install.ts) to the editor: installs or refreshes it once setup is complete and when `jobs.rules.warn` changes, and raises
// ONE Needs you note when it cannot be confirmed (never a claim of protection that is not loaded).

import * as os from 'node:os';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { hardlines } from '../hardlines/index.js';
import { notifyService } from '../notify/register.js';
import { GUARD_FILE, GUARD_RULE, installTerminalGuard, type GuardMode, type GuardReport } from './install.js';

const NOTE_KEY = 'jobs.terminalGuard.lastNote';

/** Enforce unless the person put the rule in `jobs.rules.warn`. */
export function terminalGuardMode(): GuardMode {
  return hardlines.warnedRules().has('terminal-guard-hook') ? 'warn' : 'enforce';
}

/** Installs or refreshes the guard and reports. Called by the Setup Wizard's completion and at activation once setup is complete. */
export function syncTerminalGuard(context: vscode.ExtensionContext): GuardReport {
  const useHooks = vscode.workspace.getConfiguration().inspect<boolean>('chat.useHooks')?.globalValue;
  const report = installTerminalGuard({ home: os.homedir(), hookSource: nodePath.join(context.extensionPath, 'hooks', GUARD_FILE), mode: terminalGuardMode(), chatUseHooks: useHooks });
  for (const l of report.lines) console.log(`[jobs-guard] ${GUARD_RULE}: ${l}`);
  const last = context.globalState.get<string>(NOTE_KEY);
  if (report.needsYou) {
    if (last !== report.needsYou) {
      void context.globalState.update(NOTE_KEY, report.needsYou);
      notifyService()?.raise({ type: 'followup', item: 'terminal-guard', title: 'Terminal guard', text: report.needsYou, tone: 'needs_you' });
    }
  } else if (last) void context.globalState.update(NOTE_KEY, undefined);
  return report;
}

/** Keeps the hook's mode in step with `jobs.rules.warn`. */
export function watchTerminalGuardMode(context: vscode.ExtensionContext, setupCompleted: () => boolean): void {
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if ((e.affectsConfiguration('jobs.rules.warn') || e.affectsConfiguration('chat.useHooks')) && setupCompleted()) syncTerminalGuard(context);
    }),
  );
}
