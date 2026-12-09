// The Inbox side of the ignore patterns (stage S4): turns `jobs.prs.ignore` / `jobs.tickets.ignore` into the feed engine's
// `ignoreEvent`. An event about an ignored pull request or ticket is dropped before it is stored, so it can never be summarised,
// counted unread, toasted, chimed, shown in the bell or offered as a backlog refine. The patterns are read at each poll (a change
// needs no reload). vscode-free.

import type { BoardTicket, FeedEvent, PrSnap } from '../inbox/feedTypes.js';
import type { ViewerCache } from '../viewers/cache.js';
import { ignoreMatcher, prFilterItem, ticketFilterItem, type FilterItem } from '../viewers/filter.js';
import { ticketInput } from '../viewers/ticketActions.js';
import { previewIgnored } from './states.js';

export interface IgnoreSettings {
  prs: readonly string[];
  tickets: readonly string[];
  me: { github?: string; jira?: string };
}

/** The filter item an event's pull request is matched as. A snapshot from before 2.0.0 has no branch or labels: those prefixes then do not match. */
export function prEventItem(e: FeedEvent, pr: PrSnap | undefined): FilterItem {
  const repo = pr?.repo ?? e.item.replace(/#\d+$/, '');
  const number = pr?.number ?? Number(/#(\d+)$/.exec(e.item)?.[1] ?? 0);
  return prFilterItem({ repo, number, title: pr?.title ?? e.title, author: pr?.author ?? e.actor ?? '', headRef: pr?.headRef ?? '', labels: pr?.labels ?? [], draft: false });
}

export function ticketEventItem(e: FeedEvent, t: BoardTicket | undefined): FilterItem {
  return ticketFilterItem({ key: t?.key ?? e.item, summary: t?.summary ?? e.title, status: t?.status ?? '', assignee: t?.assignee ?? null, labels: t?.labels ?? [], ...(t?.components ? { components: t.components } : {}), ...(t?.issuetype ? { type: t.issuetype } : {}), ...(t?.team !== undefined ? { team: t.team } : {}) });
}

export function ignoreEventFor(read: () => IgnoreSettings): (e: FeedEvent, ctx: { pr?: PrSnap; ticket?: BoardTicket }) => boolean {
  return (e, ctx) => {
    const s = read();
    if (e.kind === 'pr') return s.prs.length > 0 && ignoreMatcher(s.prs, { me: s.me.github ?? '' }).matches(prEventItem(e, ctx.pr));
    return s.tickets.length > 0 && ignoreMatcher(s.tickets, { me: s.me.jira ?? '' }).matches(ticketEventItem(e, ctx.ticket));
  };
}

/**
 * The Settings page's preview under an ignore list: how many of the items the viewers last loaded (the disk cache) the patterns
 * would hide, with the same exemptions as the queue. Undefined when nothing has been loaded yet.
 */
export function ignorePreviewFrom(cache: ViewerCache): (list: 'prs' | 'tickets', patterns: string[]) => { count: number; total: number; errors: { pattern: string; error: string }[]; notes?: string[] } | undefined {
  return (list, patterns) => {
    if (list === 'prs') {
      const l = cache.loadPrs()?.listing;
      if (!l) return undefined;
      const rows = l.groups.flatMap((g) => g.rows);
      const r = previewIgnored('prs', patterns, { prs: rows }, l.me);
      return { count: r.count, total: rows.length, errors: r.errors };
    }
    const b = cache.loadBoard()?.board;
    if (!b) return undefined;
    const r = previewIgnored('tickets', patterns, { tickets: b.tickets.map(ticketInput) }, b.me ?? '');
    return { count: r.count, total: b.tickets.length, errors: r.errors, ...(r.notes ? { notes: r.notes } : {}) };
  };
}
