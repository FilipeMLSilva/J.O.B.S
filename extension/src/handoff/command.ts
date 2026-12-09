// Item 4: `@jobs /handoff <role> <ticket> <goal>`. Parses, hands the work to the role runner through the board, and answers with
// the short entry (never the transcript) and where the transcript is. `vscode`-free.

import type { MasterButton } from '../context/port.js';
import { HandoffBoard, type BoardDeps } from './board.js';
import { openInChatButton } from './chat.js';
import { entryText } from './report.js';
import { parseHandoffArgs, runnerFor, type InvokeTool } from './runners.js';

export type CommandDeps = Omit<BoardDeps, 'runner'>;

export async function runHandoffCommand(deps: CommandDeps, args: string, invokeTool: InvokeTool, opts: { id?: string } = {}): Promise<{ markdown: string; buttons: MasterButton[] }> {
  const parsed = parseHandoffArgs(args);
  if (typeof parsed === 'string') return { markdown: parsed, buttons: [] };
  const board = new HandoffBoard({ ...deps, runner: (role) => runnerFor(role, invokeTool) });
  const r = await board.start({ ...parsed, ...(opts.id ? { id: opts.id } : {}) });
  if (r.how === 'refused') return { markdown: r.message ?? 'That handoff is already running.', buttons: [] };
  const text = r.report ? entryText(r.report) : r.entry.report;
  const head = r.how === 'resumed' ? `Resumed the ${parsed.role} handoff on ${parsed.ticket} (it was still fresh, so it did not start cold; resumed ${r.entry.resumed}x).` : `Handed ${parsed.ticket} to the ${parsed.role} agent.`;
  return {
    markdown: `${head}\n\n**Entry in this chat:** ${text}\n\nThe full transcript stays on disk: \`${r.entry.transcript}\``,
    buttons: [{ command: 'jobs.context.show', title: 'Chat context' }, openInChatButton(r.entry)],
  };
}
