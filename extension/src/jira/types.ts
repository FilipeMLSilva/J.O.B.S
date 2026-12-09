// What the Jira client returns and what the rest of J.O.B.S asks of it. Pure data and one port, vscode-free.
//
// Issues are handed over RAW (the nested REST v2 shape: `{ key, fields: { summary, status: {name}, ... } }`, plus a `url` the client
// adds) because `live/issueShape.ts`, `inbox/board.ts` and `viewers/ticketFinder.ts` already read that shape. The one thing the client
// changes is the description: Jira wiki markup is turned into Markdown on the way in (and Markdown into wiki on the way out), so every
// other part of J.O.B.S keeps working in Markdown.

import type { JiraAttachment, JiraResearchContext } from './research.js';

export type JiraRawIssue = Record<string, unknown>;

export interface JiraTransition {
  id: string;
  name: string;
  /** The status the transition leads to, when Jira says. */
  to?: string;
  /** That status's id (the board's columns list status ids). */
  toId?: string;
}

export interface JiraUser {
  /** Data Center login name: what assignment takes (`{name}`). */
  name: string;
  displayName: string;
  email?: string;
  key?: string;
}

export interface JiraServerInfo {
  version: string;
  /** `Server` for Data Center and Server, `Cloud` for Cloud. */
  deploymentType: string;
  baseUrl?: string;
}

export interface JiraProject {
  key: string;
  name: string;
}

/** One entry of Jira's priority scheme (`GET /rest/api/2/priority`). The list comes back in the scheme's own order, highest first. */
export interface JiraPriority {
  id: string;
  name: string;
}

/** an agile board of a project (`/rest/agile/1.0/board`). */
export interface JiraBoardRef {
  id: number;
  name: string;
  /** `scrum` or `kanban`. */
  type: string;
}

/** what a board shows: its saved filter, and the statuses mapped to its columns (its backlog and its swimlanes). */
export interface JiraBoardConfig {
  filterId: string;
  statusIds: string[];
  /** The columns in board order, each with the statuses mapped to it (the board says where a status sits: "In Test" under In Review). */
  columns?: { name: string; statusIds: string[] }[];
}

export interface JiraField {
  id: string;
  name: string;
  custom: boolean;
  /** `schema.type` (`string`, `array`, ...). */
  type?: string;
  /** `schema.custom`: the plugin type key of a custom field (`com.okapya.jira.checklist:checklist`, ...). */
  plugin?: string;
}

export interface JiraSearchQuery {
  jql: string;
  /** Field names; empty means "all fields". */
  fields?: readonly string[];
  startAt?: number;
  maxResults?: number;
}

export interface JiraSearchPage {
  startAt: number;
  maxResults: number;
  total: number;
  issues: JiraRawIssue[];
}

/** Every write names the run it belongs to: the provenance marker ("Written by J.O.B.S - run <id>") needs it. */
export interface JiraWrite {
  runId: string;
}

export interface JiraReadPort {
  /** The configured address, without a trailing slash; '' when none is set. */
  /** With `at` (a ticket key, a project key, a board), the address of the instance it belongs to. */
  baseUrl(at?: string | number): string;
  serverInfo(): Promise<JiraServerInfo>;
  myself(): Promise<JiraUser>;
  projects(): Promise<JiraProject[]>;
  fields(): Promise<JiraField[]>;
  /** M6: the site's priorities in Jira's own order (highest first), read once and remembered. Optional: a host that cannot read them falls back to the priority NAME. */
  priorities?(): Promise<JiraPriority[]>;
  /** S2: the components a project defines (`GET /project/KEY/components`), for the Create picker. Read only. Optional. */
  projectComponents?(projectKey: string): Promise<string[]>;
  /** the project's agile boards, and one board's configuration. Optional: without them the board is the whole project. */
  boards?(projectKey: string): Promise<JiraBoardRef[]>;
  boardConfig?(boardId: number): Promise<JiraBoardConfig>;
  /** Every status with its category (`new`, `indeterminate`, `done`), read once: the PO boards map their columns with it. */
  statuses?(): Promise<{ id: string; name: string; category: string }[]>;
  /** the keys on a board's backlog section (Jira Software's planning view, below its sprints), up to `maxTotal`. */
  boardBacklog?(boardId: number, maxTotal?: number): Promise<string[]>;
  /** One page. A long JQL goes by POST. */
  search(query: JiraSearchQuery): Promise<JiraSearchPage>;
  /** Pages until `maxTotal` (default 200) or the end. */
  searchAll(query: JiraSearchQuery, maxTotal?: number): Promise<JiraRawIssue[]>;
  issue(key: string, fields?: readonly string[]): Promise<JiraRawIssue>;
  transitions(key: string): Promise<JiraTransition[]>;
  /** The latest comments (newest first), links, sub-tasks and attachment metadata of one ticket, from ONE issue GET. Never writes. */
  researchContext(key: string, opts?: { maxComments?: number }): Promise<JiraResearchContext>;
  /** An attachment's text, downloaded ONLY when it is text-like and at most `maxBytes`; undefined (nothing fetched) otherwise. */
  attachmentText(att: JiraAttachment, maxBytes?: number): Promise<string | undefined>;
}

/** What a new ticket carries. `fields` are extra custom text fields by id; `meta` are the system fields a PO ticket names (priority, labels, components). */
export interface JiraCreateInput {
  projectKey: string;
  summary: string;
  description: string;
  issueType?: string;
  fields?: Record<string, string>;
  /** Custom fields set to a plain value, NOT converted like text (an epic link is the epic's key: markup would escape its hyphen). Keys are `customfield_<n>`. */
  rawFields?: Record<string, string>;
  /** Custom fields set to a JSON value, sent exactly as given (an Okapya checklist's items, an Advanced Roadmaps team id). Keys are `customfield_<n>`. */
  jsonFields?: Record<string, unknown>;
  meta?: { priority?: string; labels?: readonly string[]; components?: readonly string[] };
}

export interface JiraPort extends JiraReadPort {
  /** Moves a ticket. By id, or by NAME resolved against this ticket's own transitions (an unknown name throws `UnknownTransitionError`). */
  transition(key: string, to: { id: string } | { name: string }, write: JiraWrite & { comment?: string; resolution?: string }): Promise<JiraTransition>;
  /** Data Center takes the login name (`{name}`). */
  assign(key: string, user: string, write: JiraWrite): Promise<void>;
  /** a board's active sprints (Jira Software). Optional: a host without the agile API has none. */
  activeSprints?(boardId: number): Promise<{ id: number; name: string }[]>;
  /** moves tickets into a sprint (a field change with no text, so no marker; the run id is checked like `assign`). */
  moveToSprint?(sprintId: number, keys: readonly string[], write: JiraWrite): Promise<void>;
  /** The ticket's change history (`expand=changelog`), for Revert & Let Go. Optional: a host without it cannot revert. */
  history?(key: string): Promise<unknown>;
  /** Takes tickets out of their sprint, back to the backlog (Jira Software). A field change with no text, so no marker. */
  moveToBacklog?(keys: readonly string[], write: JiraWrite): Promise<void>;
  /**
   * S0: a field change with no text (labels, components, an epic link), so no marker; the run id is checked like `assign`. `update` is Jira's
   * own verbs per field (`labels: [{ add: 'x' }, { remove: 'y' }]`), `set` plain field values. Optional: a host without it cannot change fields.
   */
  /** S0: the emoji ids Jira's comment reactions offer (INTERNAL endpoint, unsupported; see jira/reactions.ts). Optional. */
  reactionEmojis?(): Promise<string[]>;
  /** S0: add a reaction to a comment. BEST-GUESS request, NOT VERIFIED LIVE (jira/reactions.ts). Optional. */
  addReaction?(commentId: string, emoji: string, write: JiraWrite): Promise<void>;
  updateFields?(key: string, change: { update?: Record<string, unknown[]>; set?: Record<string, unknown> }, write: JiraWrite): Promise<void>;
  /** Clears the assignee (the cockpit's Undo of "Assign to me"). */
  unassign(key: string, write: JiraWrite): Promise<void>;
  comment(key: string, text: string, write: JiraWrite): Promise<void>;
  /** Files attached to the ticket (a run's proof: screenshots, videos, reports). Optional: a host without it cannot attach. */
  attach?(key: string, files: readonly { name: string; data: Uint8Array; mime?: string }[], write: JiraWrite): Promise<{ id: string; name: string }[]>;
  /** Links two tickets. `Relates` (default, the Link duplicates switch) never closes or blocks anything. `Duplicate`: `from` DUPLICATES `to` ("duplicates" / "is duplicated by"), used only by Close as duplicate. */
  linkIssues(from: string, to: string, write: JiraWrite, type?: 'Relates' | 'Duplicate'): Promise<void>;
  /** The names of the resolutions this Jira has ("Done", "Duplicate", ...). Optional: a host that cannot list them says nothing. */
  resolutions?(): Promise<string[]>;
  /** Summary and/or description. A description is required: it carries the marker. */
  editIssue(key: string, change: { summary?: string; description: string }, write: JiraWrite): Promise<void>;
  /** `fields`: 2.2.2, extra custom text fields by id (`customfield_<n>`, Markdown like the description; the marker stays on the description). */
  create(input: JiraCreateInput, write: JiraWrite): Promise<{ key: string; id: string }>;
  /** S2: a new component of a project (needs the project admin right: Jira refuses otherwise, and the client says so in words). Optional. */
  createComponent?(projectKey: string, name: string, write: JiraWrite): Promise<{ name: string }>;
  worklog(key: string, input: { timeSpent: string; comment: string; started?: string }, write: JiraWrite): Promise<void>;
}
