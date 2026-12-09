//

import type { QueueItem } from '../queue/states.js';
import { ticketKeyOfPr } from '../viewers/prActions.js';

export interface ChatTarget {
  role?: 'dev' | 'po' | 'review';
  key?: string;
  repo?: string;
  number?: number;
  title?: string;
}

export function chatTargetOf(item: QueueItem, ctx: { mode?: 'dev' | 'po'; pr?: { title: string; headRef: string; mine?: boolean }; ownTicket?: boolean; /** The chat of the item's review (its "Open the review"), not its Dev chat. */ review?: boolean }): ChatTarget | undefined {
  // Ad-hoc work has its own name (`Ad-Hoc #3`), also after it was promoted to a ticket: that chat, never a new Dev chat.
  if (item.chat && (item.kind === 'adhoc' || item.stateId === 'adhoc' || item.kind === 'run')) return { title: item.chat };
  if (item.kind === 'prgroup' && item.ref.key) return { role: ctx.ownTicket ? 'dev' : 'review', key: item.ref.key };
  if (item.kind === 'pr' || (item.kind === 'agent' && item.ref.number !== undefined)) {
    const k = ctx.pr ? ticketKeyOfPr(ctx.pr.title, ctx.pr.headRef) : undefined;
    return { role: ctx.pr?.mine ? 'dev' : 'review', key: k ?? `PR-${item.ref.number}`, ...(item.ref.repo ? { repo: item.ref.repo } : {}), ...(item.ref.number !== undefined ? { number: item.ref.number } : {}) };
  }
  // A ticket's review (its row's agent, or the review the card shows) opens the Review chat
  if (item.ref.key && (ctx.review || item.agent === 'review')) return { role: 'review', key: item.ref.key };
  if (item.ref.key) return { role: ctx.mode === 'po' ? 'po' : 'dev', key: item.ref.key };
  return undefined;
}
