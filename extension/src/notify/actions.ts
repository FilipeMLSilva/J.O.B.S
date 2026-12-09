// Which item a notification opens and which quick action it carries. Since 2.2.0 the PRs Viewer and Ticket Viewer screens are gone: these command ids
// are kept as entries that land on the item in the cockpit (viewers/panel.ts), so an old toast, link or history row still works. This file knows
// them only by command id and argument shape:
//   jobs.prs.open {repo, number}   jobs.tickets.open {key}   jobs.prs.dispatchReview {repo, number}   jobs.prs.recheck {repo, number}
// If one is not registered, the toast action says "not available yet" (service.ts) and nothing else happens.
// Free of `vscode`.

import type { FeedEvent } from '../inbox/feedTypes.js';
import type { NotifyAction, NotifyTarget, NotifyType } from './types.js';

export const CMD_PRS_OPEN = 'jobs.prs.open';
export const CMD_TICKETS_OPEN = 'jobs.tickets.open';
export const CMD_PRS_DISPATCH_REVIEW = 'jobs.prs.dispatchReview';
export const CMD_PRS_RECHECK = 'jobs.prs.recheck';
export const CMD_BACKLOG_REFINE = 'jobs.backlog.refine';

/** `host/owner/name#12` -> `{ repo: 'host/owner/name', number: 12 }`. */
export function parsePrItem(item: string): { repo: string; number: number } | undefined {
  const m = /^(.+)#(\d+)$/.exec(item);
  return m ? { repo: m[1]!, number: Number(m[2]) } : undefined;
}

export function prTarget(item: string): NotifyTarget | undefined {
  const pr = parsePrItem(item);
  return pr ? { command: CMD_PRS_OPEN, args: pr, kind: 'pr', item } : undefined;
}

export function ticketTarget(key: string): NotifyTarget {
  return { command: CMD_TICKETS_OPEN, args: { key }, kind: 'ticket', item: key };
}

/** Importance when events of one item are merged into one toast: the first listed leads. */
const RANK: readonly NotifyType[] = [
  'run_stopped',
  'changes_requested',
  'review_requested',
  'ci_failed',
  'comment_addressed',
  'mentioned',
  'approved',
  'merged',
  'closed',
  'new_commits',
  'new_comment',
  'ci_passed',
  'assigned',
  'status_changed',
  'ticket_added',
];

export function leadType(types: readonly NotifyType[]): NotifyType {
  return [...types].sort((a, b) => rank(a) - rank(b))[0] ?? 'new_comment';
}

function rank(t: NotifyType): number {
  const i = RANK.indexOf(t);
  return i < 0 ? RANK.length : i;
}

/** Where an Inbox event leads. */
export function targetFor(e: Pick<FeedEvent, 'kind' | 'item'>): NotifyTarget | undefined {
  return e.kind === 'ticket' ? ticketTarget(e.item) : prTarget(e.item);
}

/** The quick action an event type earns, if any (at most one: the toast also carries "Open"). */
export function quickActionFor(type: NotifyType, item: string): NotifyAction | undefined {
  const pr = parsePrItem(item);
  if (!pr) return undefined;
  if (type === 'review_requested') {
    return {
      id: 'dispatch-review',
      label: 'Dispatch Review',
      command: CMD_PRS_DISPATCH_REVIEW,
      args: pr,
      background: true,
      followUp: { normal: `Review draft ready for #${pr.number}: approve to post`, autonomous: `Review sent for #${pr.number}` },
    };
  }
  if (type === 'comment_addressed') {
    return {
      id: 'recheck',
      label: 'Re-check',
      command: CMD_PRS_RECHECK,
      args: pr,
      background: true,
      followUp: { normal: `Re-check draft ready for #${pr.number}: approve to post`, autonomous: `Re-check sent for #${pr.number}` },
    };
  }
  return undefined;
}

/** The one Refine; the mode decides (Dev: the technical refinement in the Dev chat; PO: the PO refinement in the PO chat). */
export const CMD_TICKET_REFINE = 'jobs.ticket.refine';

/**
 * "New in backlog" (`backlog/trigger.ts` marked the event): the quick action is Refine. no more "Refine in PO mode" for a developer;
 * it runs in the ticket's own chat in the background, so the bell's Open in chat shows its whole history.
 */
export function refineActionFor(key: string): NotifyAction {
  return { id: 'refine', label: 'Refine', command: CMD_TICKET_REFINE, args: { key }, background: true };
}

/** Human names for the bell's rows and the settings. */
export const TYPE_LABEL: Readonly<Record<NotifyType, string>> = {
  review_requested: 'Review requested',
  changes_requested: 'Changes requested',
  approved: 'Approved',
  comment_addressed: 'Your comment was addressed',
  new_comment: 'New comment',
  mentioned: 'Mentioned',
  new_commits: 'New commits',
  ci_failed: 'CI failed',
  ci_passed: 'CI passed',
  merged: 'Merged',
  closed: 'Closed',
  assigned: 'Assigned',
  status_changed: 'Ticket moved',
  ticket_added: 'New on the board',
  completion: 'A phase is done',
  run_stopped: 'A run stopped',
  followup: 'Background work finished',
  autonomous: 'Autonomous action',
};

// ---- Stage J item 12: open the handoff behind an entry in its own chat ----------------------------------

export const CMD_OPEN_HANDOFF = 'jobs.openHandoff';
export const CHAT_BUTTON = 'open-chat';

/**
 * The "Open in chat" button of a bell row. A pull request leads to its Review chat, a ticket to its Dev chat (the PO chat when the entry
 * offers the PO-mode refine). Only the bell row carries it: the toast stays as it was. Undefined for entries about neither.
 */
export function chatButtonFor(entry: { target?: NotifyTarget | undefined; actions: readonly NotifyAction[] }): { label: string; args: unknown } | undefined {
  const t = entry.target;
  if (!t) return undefined;
  if (t.kind === 'pr') {
    const pr = parsePrItem(t.item);
    return pr ? { label: 'Open in chat (Review)', args: { repo: pr.repo, number: pr.number } } : undefined;
  }
  if (t.kind === 'ticket') {
    const po = entry.actions.some((a) => a.id === 'refine-po'); // an entry kept from before 2.5.5 (its Refine was the PO one)
    return { label: po ? 'Open in chat (PO)' : 'Open in chat (Dev)', args: { role: po ? 'po' : 'dev', key: t.item } };
  }
  return undefined;
}

/**
 * the background in-depth review finished: the notice that tells the person (the old path's follow-up words). `Dispatch Review` itself answers
 * `background` (started), so this is the ONLY place the finish is announced. Autonomous mode posts on its own and says so after the post; nothing is raised here then.
 */
export function reviewDoneNotice(key: string, o: { automatic: boolean; keyless: boolean }): { type: 'followup'; text: string; tone: 'needs_you'; item: string; target?: NotifyTarget } | undefined {
  if (o.automatic) return undefined;
  return { type: 'followup', text: `Review draft ready for ${key}: validate and post it from its card`, tone: 'needs_you', item: key, ...(o.keyless ? {} : { target: ticketTarget(key) }) };
}
