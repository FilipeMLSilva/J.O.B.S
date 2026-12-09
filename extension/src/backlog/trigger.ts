// The trigger: which `ticket_added` events of the Inbox are "a new ticket in the backlog". The Inbox's board already tells us
// whether a ticket is in an open sprint (`sprint`), its status and its issue type; this reads those and rewrites the event, so the
// toast service raises ONE toast for it ("New in backlog: KEY title", with the quick action Refine in PO mode) instead of the
// plain "New on the board" one. Everything else passes through untouched. Pure; free of `vscode`.

import type { Board, StoredEvent } from '../inbox/feedTypes.js';

const DONE_RE = /^(done|closed|resolved|complete|completed|released|won't do|cancell?ed)$/i;

/** `jobs.backlog.refineTypes`: an empty list means every issue type. */
export interface BacklogSettings {
  refineTypes: string[];
}

export function readBacklogSettings(get: (key: string) => unknown): BacklogSettings {
  const raw = get('backlog.refineTypes');
  const types = Array.isArray(raw) ? raw.filter((t): t is string => typeof t === 'string' && t.trim().length > 0).map((t) => t.trim()) : [];
  return { refineTypes: types };
}

export const backlogText = (key: string, title: string): string => `New in backlog: ${key}${title ? ` ${title}` : ''}`;

export interface MarkOptions {
  settings: BacklogSettings;
  /** A ticket that already has a record is not offered again. */
  known?: (key: string) => boolean;
}

/** The events with every new backlog ticket marked (`backlog: true`, the "New in backlog" sentence). */
export function markBacklog(events: readonly StoredEvent[], board: Board | undefined, options: MarkOptions): StoredEvent[] {
  if (!board) return [...events];
  const wanted = options.settings.refineTypes.map((t) => t.toLowerCase());
  return events.map((e) => {
    if (e.kind !== 'ticket' || e.type !== 'ticket_added') return e;
    const t = board.tickets.find((x) => x.key === e.item);
    if (!t || t.sprint || t.offBacklog || DONE_RE.test(t.status.trim())) return e;
    if (wanted.length > 0 && !(t.issuetype && wanted.includes(t.issuetype.toLowerCase()))) return e;
    if (options.known?.(e.item)) return e;
    return { ...e, backlog: true, summary: backlogText(e.item, e.title) };
  });
}
