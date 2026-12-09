// Sample data for the Ticket Viewer's webview harness and tests: invented tickets and people only.

import { fixtureListing } from './fixtures.js';
import type { TicketCard } from './ticketActions.js';
import type { TicketRowView } from './ticketActions.js';
import type { Milestone } from './types.js';

export const FIXTURE_TICKET_BOARD: { me: string | undefined; tickets: TicketRowView[] } = {
  me: 'alice-dev',
  tickets: [
    { key: 'ABC-103', summary: 'Add request logging <i>', status: 'To Do', assignee: null, kind: 'unassigned' },
    { key: 'ABC-110', summary: 'Trim the cache', status: 'In Progress', assignee: 'alice-dev', kind: 'mine-in-progress' },
    { key: 'ABC-101', summary: 'Add a rate limiter', status: 'In Progress', assignee: 'alice-dev', kind: 'in-development' },
    { key: 'ABC-105', summary: 'Rotate the keys', status: 'In Progress', assignee: 'bob-dev', kind: 'other' },
    { key: 'ABC-106', summary: 'Update the docs', status: 'Done', assignee: 'bob-dev', kind: 'done' },
  ],
};

export const FIXTURE_TICKET_CARD: TicketCard = {
  key: 'ABC-103',
  summary: 'Add request logging <i>',
  status: 'To Do',
  assignee: null,
  kind: 'unassigned',
  note: 'Nobody has this and it has not started. One button assigns it to you and starts it, as one approved Jira write. Nothing changes until you press it.',
  actions: [{ id: 'assign-start', label: 'Assign to me & start' }],
  linkedPrs: [],
};

export const FIXTURE_TICKET_CARD_MINE: TicketCard = {
  key: 'ABC-110',
  summary: 'Trim the cache',
  status: 'In Progress',
  assignee: 'alice-dev',
  kind: 'mine-in-progress',
  note: 'Assigned to you and in progress. Choose what to do next.',
  actions: [
    { id: 'start-dev', label: 'Start development' },
    { id: 'refine', label: 'Refine' },
    { id: 'open-jira', label: 'Open in Jira' },
    { id: 'linked-prs', label: 'View linked PRs' },
  ],
  linkedPrs: [fixtureListing().groups[0]!.rows[0]!],
};

export const FIXTURE_ASSIGN_MILESTONES: Milestone[] = [
  { id: 'transitions', label: 'Transitions detected', state: 'done', note: 'In Progress' },
  { id: 'awaiting_approval', label: 'Waiting for your approval', state: 'running' },
  { id: 'assigned', label: 'Assigned to you', state: 'pending' },
  { id: 'started', label: 'Moved to In Progress', state: 'pending' },
];
