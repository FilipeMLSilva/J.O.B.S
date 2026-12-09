// The confirmation branch of `prepareInvocation` (lmtools/register.ts), `vscode`-free so a test drives the same code `vscode.lm` runs before a tool
// that writes: the card, unless the person's own click already consented (`preApproved`) or the setting says so (`skipConfirmation`).

import type { LmToolDef, LmToolDeps } from './core.js';

export interface PreparedConfirm {
  invocationMessage: string;
  confirmationMessages?: { title: string; message: string };
}

export function prepareConfirmed(def: LmToolDef, input: Record<string, unknown>, deps: LmToolDeps, isPending: (kind: 'review' | 'refine' | 'start', key: string) => boolean): PreparedConfirm {
  const invocationMessage = def.invocation?.(input) ?? `J.O.B.S: ${def.name}`;
  // M-5: the person's own click dispatched this very job, and the dispatch is the consent: no second card.
  if (def.preApproved?.(input, isPending)) return { invocationMessage };
  if (def.skipConfirmation?.(deps)) return { invocationMessage };
  if (def.needsConfirmation && !def.needsConfirmation(input)) return { invocationMessage };
  const c = def.confirmation!(input);
  return { invocationMessage, confirmationMessages: { title: c.title, message: c.message } };
}
