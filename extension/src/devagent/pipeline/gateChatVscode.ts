// "Answer in chat" (Stage Q): the editor side. Switches to the item's Dev chat (`Dev - KEY`, created if missing) through `jobs.openItemChat`, then
// offers a short prompt naming the pending question (`workbench.action.chat.open` with `isPartialQuery`, so it is filled in, not sent). The
// switch API itself takes no query, so the prefill is best effort; the question is always readable from `jobsHandoffContext`. Never imported by a test.

import * as vscode from 'vscode';
import { DEV_AGENT, PO_AGENT } from '../../chats/agents.js';
import { admitPrompt, notePromptSent } from '../../chats/chatActivityVscode.js';
import { gateChatPrompt, gateCheckPrompt, type PendingGate } from './gates.js';

/** "Check in chat": the Dev chat opens and is SENT the decision, so its agent shows the options and its recommendation. */
/** Undefined: sent. A string: why it was not sent (to show the person). */
export async function openGateCheck(gate: PendingGate): Promise<string | undefined> {
  await vscode.commands.executeCommand('jobs.openItemChat', { role: 'dev', key: gate.key });
  try {
    // The decision goes into the chat once; a chat already asking the person (or holding this same decision) is only shown
    const query = gateCheckPrompt(gate);
    const held = await admitPrompt(`Dev - ${gate.key}`, query);
    if (held) return held;
    await vscode.commands.executeCommand('workbench.action.chat.open', { mode: DEV_AGENT, query, isPartialQuery: false });
    notePromptSent(`Dev - ${gate.key}`, query);
  } catch (err) {
    console.log(`[jobs-gates] the decision could not be sent to the chat: ${err instanceof Error ? err.message : String(err)}`);
  }
  return undefined;
}

export async function openGateChat(gate: PendingGate): Promise<void> {
  await vscode.commands.executeCommand('jobs.openItemChat', { role: 'dev', key: gate.key });
  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', { mode: DEV_AGENT, query: gateChatPrompt(gate), isPartialQuery: true });
  } catch (err) {
    console.log(`[jobs-gates] the chat could not be prefilled: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * An option that needs the person's own words: the item's chat opens with a line naming the question and the option, in its box and NOT sent; the
 * person writes their words after it. An agent's own question opens the chat that asked it; a pipeline question the ticket's Dev chat.
 */
export async function openWordsChat(gate: PendingGate, prompt: string): Promise<void> {
  const title = gate.ask?.chat;
  if (title) await vscode.commands.executeCommand('jobs.openItemChat', { title });
  else await vscode.commands.executeCommand('jobs.openItemChat', { role: 'dev', key: gate.key });
  try {
    await vscode.commands.executeCommand('workbench.action.chat.open', { mode: title?.startsWith('PO - ') ? PO_AGENT : DEV_AGENT, query: prompt, isPartialQuery: true });
  } catch (err) {
    console.log(`[jobs-gates] the chat could not be prefilled: ${err instanceof Error ? err.message : String(err)}`);
  }
}
