// Which action the header of MY pull request offers, so the estimate line names the right kind (the user: the estimate shows on Address, Checks and
// Touch-up too, not only Start / Triage / Review / Refine). Pure; `StateId` is the queue's state of the row.
//   comments or changes waiting on me   -> Address comments
//   its pipelines failed                -> Fix the checks
//   anything else                        -> Touch-up (what "Open in chat" runs when the ticket's Dev chat is gone)

import type { ActionKind } from './spend.js';

export function ownPrActionKind(stateId: string): Extract<ActionKind, 'address' | 'checks' | 'touchup'> {
  if (stateId === 'comments-to-address' || stateId === 'changes-requested') return 'address';
  if (stateId === 'ci-failed') return 'checks';
  return 'touchup';
}
