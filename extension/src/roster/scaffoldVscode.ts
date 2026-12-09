// The `vscode` side of the Scaffold Agent chat. Wiring only (never imported by a test; the logic is scaffold.ts).

import * as vscode from 'vscode';
import { askPickText, askText } from '../cockpit/pageAskVscode.js';
import type { OpenPorts } from '../handoff/chat.js';
import { openScaffoldChat, type ScaffoldOutcome } from './scaffold.js';

const openPorts = (): OpenPorts => ({
  exec: (command, ...args) => Promise.resolve(vscode.commands.executeCommand(command, ...args)),
  commands: () => Promise.resolve(vscode.commands.getCommands(true)),
  clipboard: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
  toast: (message) => void vscode.window.showWarningMessage(message),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  trace: (line) => console.log(line),
});

/** The one opener the Agents screen's buttons and the `jobs_scaffoldAgent` tool share. */
export function openScaffoldInEditor(repo: string, action?: string): Promise<ScaffoldOutcome> {
  return openScaffoldChat(openPorts(), { repo, ...(action ? { action } : {}) });
}

/**
 * "New agent" from a button or a command: asks which repo (a pick list when the repos are known, else a box) unless one is given, then opens
 * `Scaffold Agent - <repo>` (with ` - <action>` from a step row). Returns the chat's title, or undefined when the person stopped.
 */
export async function newAgentFlow(repos: readonly string[], action?: string, given?: string): Promise<string | undefined> {
  const list = [...repos].sort();
  const repo = given?.trim() || (list.length > 0 ? await askPickText('', list, { placeholder: 'Which repo is the new agent for?' }) : await askText('', { prompt: 'Which repo is the new agent for?' }));
  if (!repo?.trim()) return undefined;
  const out = await openScaffoldInEditor(repo.trim(), action);
  if (!out.ok) console.log(`[jobs-scaffold] ${out.title}: ${out.error ?? 'not opened'}`);
  return out.title;
}
