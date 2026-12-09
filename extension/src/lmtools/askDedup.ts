// When is an agent's question "the same one, still open" (followed, never asked twice)? Same item, same question, the same options
// and the same chat. Two chats asking "Proceed?" with different options are two questions: handing one the other's gate would return option ids that mean
// nothing to it. `vscode`-free.

import type { PendingGate } from '../devagent/pipeline/gates.js';

export interface AskSpecKey {
  question: string;
  options: { id: string }[];
}

export function sameOpenQuestion(x: PendingGate, itemKey: string, spec: AskSpecKey, chat: string | undefined): boolean {
  if (x.step !== 'ask' || x.key !== itemKey || x.ask?.question !== spec.question) return false;
  if ((x.ask?.chat ?? undefined) !== (chat ?? undefined)) return false;
  const have = (x.ask?.options ?? []).map((o) => o.id).join('|');
  return have === spec.options.map((o) => o.id).join('|');
}
