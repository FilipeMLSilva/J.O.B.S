// The `vscode` side of the J.O.B.S Flow chat (wiring only): the command behind "Ask J.O.B.S Flow". The logic is chat.ts.

import * as vscode from 'vscode';
import { chatSwitcher } from '../chats/switchVscode.js';
import { helperChatPorts } from '../wizard/configureChatVscode.js';
import { FLOW_CHAT_TITLE, openFlowChat } from './chat.js';

export function registerFlowChat(context: vscode.ExtensionContext): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.flowInChat', async (flow?: unknown) => {
      chatSwitcher()?.expect(FLOW_CHAT_TITLE);
      await openFlowChat(helperChatPorts(), typeof flow === 'string' ? flow : undefined);
    }),
  );
}
