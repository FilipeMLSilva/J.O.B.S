// J1: a `no_coding_agent` decision's recommended option is "Use the local developer agent". Answering it
// does not run anything in the sidecar (`resume` records the answer only); the extension starts the local
// developer agent for the ticket, in pipeline mode (ticket branch, approval before the commit).

import type { Answer, PendingItem } from './types.js';

export const USE_LOCAL_DEVELOPER = 'use_local_developer';

/** The ticket key to hand to the local developer agent, or `undefined` when this answer is not that choice. */
export function localDeveloperTicket(item: PendingItem | undefined, answer: Answer): string | undefined {
  if (!item || answer.kind !== 'chosen') return undefined;
  const option = item.payload.options[answer.option - 1] as { action?: string } | undefined;
  return option?.action === USE_LOCAL_DEVELOPER ? item.ticketId : undefined;
}
