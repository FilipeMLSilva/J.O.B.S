// The consent of a tool whose only question is the chat's confirmation card. A call WITHOUT an invocation token comes from a
// background chat (J.O.B.S serves a chat nobody has open): VS Code has no chat to show the card in, so nothing would ask. Fail closed: such a call asks on
// the cockpit card (what exactly will be done, bound to the item), and only a click there lets it run. `vscode`-free.

import { ticketOfInput, type LmToolDef, type LmToolDeps } from './core.js';

export type AskOnCockpit = (title: string, detail: string, yes: string, key?: string) => Promise<boolean>;

/** Undefined: the tool may run. Else the text to return instead (the person did not allow it). */
export async function outwardConsent(def: LmToolDef, input: Record<string, unknown>, deps: LmToolDeps, o: { present: boolean; ask: AskOnCockpit }): Promise<string | undefined> {
  if (!def.outward || def.outward === 'own-card' || o.present || !def.confirmation) return undefined;
  // autonomous mode answers the question for the person (the same setting that skips the chat card)
  if (def.skipConfirmation?.(deps)) return undefined;
  const c = def.confirmation(input);
  const key = ticketOfInput(input);
  const yes = await o.ask(c.title, c.message, 'Allow', key).catch(() => false);
  return yes ? undefined : `Not allowed: nobody has this chat open, so J.O.B.S asked on its card in the cockpit and the person did not allow it. Nothing was done. Do not try it another way.`;
}
