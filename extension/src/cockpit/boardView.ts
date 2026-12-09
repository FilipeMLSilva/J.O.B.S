// The cockpit's view of one board ticket: the fields the queue reads, copied from what the Jira board loaded. `vscode`-free, so the copy is
// tested: a field the board adds and this copy drops never reaches the queue (2026-10-27: `offBacklog` was dropped here, so Epics stayed).

import type { TicketInput } from '../queue/states.js';

/** One ticket as the board (inbox/board.ts, through the Ticket Viewer's actions) hands it over. */
export interface RawTicket {
  key: string;
  summary: string;
  status: string;
  assignee: string | null;
  sprint?: boolean | undefined;
  kind?: string;
  url?: string;
  reporter?: string;
  created?: string;
  issuetype?: string;
  labels?: string[];
  components?: string[];
  /** The Jira Team (`null`: the site has the field, the ticket has no team). */
  team?: { id: string; name: string } | null;
  recent?: 'added' | 'updated';
  priority?: string;
  priorityPos?: number;
  priorityCount?: number;
  offBacklog?: boolean;
  /** In a column PO mode's board reads as Ready (Prioritized): Dev's Ready group. */
  ready?: boolean;
}

export function queueTicketOf(t: RawTicket, refined: boolean): TicketInput {
  return {
    key: t.key,
    summary: t.summary,
    status: t.status,
    assignee: t.assignee,
    ...(t.reporter ? { reporter: t.reporter } : {}),
    ...(t.created ? { created: t.created } : {}),
    ...(t.issuetype ? { issuetype: t.issuetype } : {}),
    ...(t.labels ? { labels: t.labels } : {}),
    ...(t.components ? { components: t.components } : {}),
    ...(t.team !== undefined ? { team: t.team } : {}),
    ...(t.priority ? { priority: t.priority } : {}),
    ...(t.priorityPos !== undefined && t.priorityCount !== undefined ? { priorityPos: t.priorityPos, priorityCount: t.priorityCount } : {}),
    sprint: t.sprint === true,
    ...(t.recent ? { recent: t.recent } : {}),
    // The board's "not a row of its planning view" mark (inbox/board.ts markOffBacklog): the queue hides Epics and the like by it.
    ...(t.offBacklog ? { offBacklog: true } : {}),
    ...(t.ready ? { ready: true } : {}),
    refined,
  };
}
