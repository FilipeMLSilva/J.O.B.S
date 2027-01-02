// The `vscode` side of "Configure J.O.B.S" (wiring only, never imported by a test; the logic is configureChat.ts). One command,
// `jobs.configureInChat`, shared by the Settings page button and (once their hosts post it) the Agents screen and the Configuration menu.

import * as vscode from 'vscode';
import { agentForMode } from '../chats/agents.js';
import { chatSwitcher, chatSwitchTarget } from '../chats/switchVscode.js';
import { currentMode } from '../mode/statusBar.js';
import { CONFIGURE_CHAT_TITLE, openConfigureChat, type ConfigureChatPorts } from './configureChat.js';

const exec = (command: string, ...args: unknown[]): Promise<unknown> => Promise.resolve(vscode.commands.executeCommand(command, ...args));

export function helperChatPorts(): ConfigureChatPorts {
  return {
    exec,
    commands: () => Promise.resolve(vscode.commands.getCommands(true)),
    clipboard: (text) => Promise.resolve(vscode.env.clipboard.writeText(text)),
    toast: (message) => void vscode.window.showWarningMessage(message),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    trace: (line) => console.log(line),
    modeAgent: () => agentForMode(currentMode()),
    focus: async (title) => {
      const sw = chatSwitcher();
      return !!sw && (await sw.focus(title, { focusOnly: true, target: chatSwitchTarget() })).ok;
    },
    submit: async (query, agent) => void (await exec('workbench.action.chat.open', { mode: agent, query, isPartialQuery: false })),
  };
}

export function registerConfigureChat(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.configureInChat', async (arg?: { request?: string }) => {
      chatSwitcher()?.expect(CONFIGURE_CHAT_TITLE);
      await openConfigureChat(helperChatPorts(), typeof arg?.request === 'string' ? arg.request : undefined);
    }),
  );
}
