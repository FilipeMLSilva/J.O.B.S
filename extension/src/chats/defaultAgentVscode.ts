// Keeps `chat.newSession.defaultMode` on the agent of the J.O.B.S mode (chats/defaultAgent.ts holds the rule). Never imported by a test.

import * as vscode from 'vscode';
import { modeChanges } from '../mode/modeChanges.js';
import { currentMode } from '../mode/statusBar.js';
import type { ExecMode } from '../wizard/types.js';
import { PO_TOOLS_KEY } from './agents.js';
import { DEFAULT_MODE_SETTING, defaultAgentWrite } from './defaultAgent.js';
import { poTools } from './poTools.js';

async function apply(mode: ExecMode | undefined): Promise<void> {
  const cfg = vscode.workspace.getConfiguration();
  const info = cfg.inspect<string>(DEFAULT_MODE_SETTING);
  if (!info || info.defaultValue === undefined) return; // this VS Code has no such setting
  const value = defaultAgentWrite(info.globalValue, mode);
  if (value !== undefined) await cfg.update(DEFAULT_MODE_SETTING, value, vscode.ConfigurationTarget.Global);
}

export function registerDefaultAgent(context: vscode.ExtensionContext): void {
  const run = (mode: ExecMode | undefined): void => void apply(mode).catch((err: unknown) => console.log(`[jobs-agents] default agent not set: ${err instanceof Error ? err.message : String(err)}`));
  context.subscriptions.push(modeChanges.on(run));
  poTools.wire({ mode: currentMode, set: (v) => void vscode.commands.executeCommand('setContext', PO_TOOLS_KEY, v) });
  context.subscriptions.push(modeChanges.on(() => poTools.update()));
  run(currentMode());
}
