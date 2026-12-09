// The chat of an ITSM ticket: "ITSM - <number>", opened with the ticket context (gathered by code) as its first message. 2.4.3
//: the J.O.B.S ITSM agent is retired; the chat opens in J.O.B.S Dev, which has the ITSM tools (the writes are Dev-only and Planner-checked).
// The sequence is the handoff chats' own (new chat, name it, send the opener in the agent), with every VS Code call behind a port so a
// failure becomes a toast with the prompt on the clipboard and a breakage report. Free of `vscode`; panel.ts passes the ports and the chat switcher.

import { resilience } from '../resilience/report.js';
import type { OpenPorts } from '../handoff/chat.js';

/** The agent an ITSM ticket's chat opens in: J.O.B.S Dev (agents/jobs-dev.agent.md, `HANDOFF_AGENT['dev-writer']`): what `chat.open` gets as `mode`. */
export const ITSM_AGENT = 'J.O.B.S Dev';

export const itsmChatTitle = (number: string): string => `ITSM - ${number}`;

/** `ITSM - INC0012345` (any record number, any case) as the number it names. */
export function numberOfItsmTitle(title: string): string | undefined {
  const m = /^ITSM - ([A-Za-z]{2,10}\d{4,12})$/.exec(title.trim());
  return m ? m[1]!.toUpperCase() : undefined;
}

export interface ItsmOpenOutcome {
  ok: boolean;
  title: string;
  naming: 'rename' | 'command' | 'first-line';
  error?: string;
}

/** Opens "ITSM - <number>" in a NEW chat in J.O.B.S Dev, the first message being `query`. */
export async function openItsmChat(ports: OpenPorts, req: { number: string; query: string; modelSelector?: unknown }): Promise<ItsmOpenOutcome> {
  const title = itsmChatTitle(req.number);
  const model = req.modelSelector ? { modelSelector: req.modelSelector } : {};
  let naming: ItsmOpenOutcome['naming'] = 'first-line';
  try {
    await ports.exec('workbench.action.chat.newChat');
    await ports.sleep(300);
    try {
      await ports.exec('workbench.action.chat.open', { query: `/rename ${title}`, ...model });
      naming = 'rename';
      await ports.sleep(400);
    } catch (err) {
      ports.trace(`[jobs-itsm] /rename was refused (${err instanceof Error ? err.message : String(err)}); the opener's first line names the chat`);
    }
    await ports.exec('workbench.action.chat.open', { mode: ITSM_AGENT, query: req.query, ...model });
    ports.trace(`[jobs-itsm] opened "${title}" in its own chat (naming: ${naming}, agent ${ITSM_AGENT})`);
    return { ok: true, title, naming };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await ports.clipboard(req.query);
    } catch {
      // the toast still says what happened
    }
    ports.toast(`J.O.B.S could not open "${title}" in its own chat (${message}). The ticket context is on your clipboard: paste it into a new chat in the J.O.B.S Dev agent.`);
    resilience.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, subject: 'itsm-chat-open', via: 'none', stage: 'itsm-chat', sample: message });
    ports.trace(`[jobs-itsm] could not open "${title}": ${message}`);
    return { ok: false, title, naming, error: message };
  }
}
