// The PO tracker model (the LEFT column of the PO cockpit). Free of `vscode`. Exactly three groups, named like Dev's, every item keyed by
// a ticket (a draft number, "Ticket #7" or "Batch #3", for what is not created yet); a ticket is in ONE group:
//   Needs you  every PO Needs decision item + the important changes: Pending, blocked, developer question, changed by someone, comments, flag,
//              gap, refused create, stale.          Sort: priority, then longest waiting.
//   Running    PO-side progress under way: creations ("Ticket #7" / "Batch #3", in chat or panel), researching, drafting, ad-hoc PO work.   Sort: most recent.
//   Watching   every backlog ticket the PO can see on the configured boards, minus what is in Needs you or Running.   Sort: priority, then most recently updated.

import type { DecisionInput } from '../../queue/states.js';
import type { BackwardMove } from './movedBack.js';
import type { TrackerPill } from './pill.js';

export type TrackerGroup = 'needs-you' | 'running' | 'watching';
export const TRACKER_GROUPS: readonly TrackerGroup[] = ['needs-you', 'running', 'watching'];
export const TRACKER_GROUP_LABEL: Readonly<Record<TrackerGroup, string>> = { 'needs-you': 'Needs you', running: 'Running', watching: 'Watching' };

// `needs-input`: an agent working for the PO (a refinement, a draft, ad-hoc PO work) asked the person and waits for the answer.
export const NEEDS_YOU_KINDS = ['pending', 'blocked', 'developer-question', 'changed', 'priority-changed', 'comment', 'flag', 'gap', 'decision', 'draft-ready', 'needs-refinement', 'refused-create', 'stale', 'moved-back', 'incomplete', 'refined', 'needs-input'] as const;
export type NeedsYouKind = (typeof NEEDS_YOU_KINDS)[number];
export type AgentWorkKind = 'researching' | 'drafting';
export type CreationItemKind = 'ticket' | 'batch';
export type RunningKind = AgentWorkKind | 'creating-ticket' | 'creating-batch' | 'adhoc' | 'queued';
export type TrackerKind = NeedsYouKind | RunningKind | 'watching';

/** The state tones the cockpit already draws (red / yellow = amber / blue / grey). */
export type TrackerTone = 'red' | 'yellow' | 'blue' | 'green' | 'grey';

export interface TrackerItem {
  /** Stable: `<group>:<key>`. */
  id: string;
  group: TrackerGroup;
  kind: TrackerKind;
  /** The ticket key, or the draft number ("Ticket #7", "Batch #3") of what is not created yet. */
  key: string;
  project: string;
  title: string;
  /** One of the 13 pills (pill.ts). The specifics are in `detail`. */
  pill: TrackerPill;
  tone: TrackerTone;
  /** One plain line: "3 days untouched", "G. Hopper changed the description". */
  detail: string;
  /** Smaller = more urgent (Jira priority position, 0..1; 2 = none). Only the Needs you sort reads it. */
  priority: number;
  /** When it began to wait (ms). Needs you: the longest waiting first. */
  since: number;
  /** When it last moved (ms). The other groups: most recent first. */
  updatedAt: number;
  /** Other reasons the same ticket needs the person (one row per ticket, the most urgent reason leads). */
  also?: NeedsYouKind[];
  /** A batch carries its draft items (an expandable group): one Running row for the whole batch. */
  children?: TrackerItem[];
  /** A story that moved backwards: who moved it, from -> to, when, and the reason nearest to the move (the decision card leads with all of it). */
  movedBack?: BackwardMove & { /** A blocker is linked or the ticket is flagged: the pill is Unblock. */ blocked?: boolean; /** The ticket that blocks it, to open. */ blockerKey?: string };
  /** `incomplete`: what the ticket lacks, in plain words (the card leads with it). */
  missing?: string[];
  /** A Needs decision item: the question itself, on the same decision type as Dev's (single choice, or checkboxes). */
  decision?: DecisionInput;
}

export interface TrackerView {
  needsYou: TrackerItem[];
  running: TrackerItem[];
  watching: TrackerItem[];
  /** Needs you, for the badge and the bell. */
  needYouCount: number;
  /** Watching, for the collapsed header's count. */
  watchingCount: number;
  /** No project is picked in `jobs.po.projects`: nothing to track yet. */
  needsSetup: boolean;
}

// ---- Jira side, normalised ----------------------------------------------------------------------------------

export interface TrackerComment {
  id: string;
  author: string;
  byMe: boolean;
  at: number;
  mentionsMe: boolean;
  body: string;
}

export interface TrackerLink {
  /** `blocks` (this ticket blocks `key`) or `blocked-by` (`key` blocks this ticket). */
  relation: 'blocks' | 'blocked-by';
  key: string;
  status: string;
  /** Jira's status category of the other ticket: `done` means it no longer blocks. */
  statusCategory?: string;
}

export interface TrackerIssue {
  key: string;
  project: string;
  summary: string;
  status: string;
  statusCategory?: string;
  priority?: string;
  /** 0..1 (smaller = more urgent), from Jira's own priority order when known. */
  priorityRank: number;
  /** The issue type name ("Story", "Epic"), for the Hide settings. */
  issueType?: string;
  labels: string[];
  flagged: boolean;
  reporter: string;
  reporterIsMe: boolean;
  /** Someone is assigned (a developer picked it up). */
  assigned?: boolean;
  comments: TrackerComment[];
  links: TrackerLink[];
  /** Backward moves by others in the last two weeks, oldest first, each with its nearest reason. */
  moves?: BackwardMove[];
  /** The PO's own latest comment or change: a move before it has been dealt with. */
  lastMineAt?: number;
  /** Changes by others to the text fields and labels, from the changelog. */
  changes: import('../actions/types.js').PoChange[];
  createdAt: number;
  updatedAt: number;
  /** Finish (Watching read only): what the ticket holds, for the Definition of Ready of a ticket made outside J.O.B.S. */
  text?: import('../../research/po/types.js').PoTicketText;
  /** The description carries J.O.B.S's provenance marker: the ticket was written through J.O.B.S. */
  viaJobs?: boolean;
}

// ---- the other sources -------------------------------------------------------------------------------------

/** What the work ledger knows about an agent J.O.B.S dispatched for the PO. */
export interface AgentRunRecord {
  id: string;
  /** A ticket key, a draft number, or an ad-hoc PO work's name. */
  key: string;
  role: AgentWorkKind | 'adhoc';
  title: string;
  status: 'running' | 'waiting' | 'done' | 'failed';
  startedAt: number;
  updatedAt: number;
  /** The question it waits on the person for (its own jobsAsk, or its chat asking). */
  asking?: string;
}

export type CreationStatus = 'chat' | 'drafting' | 'gaps' | 'review' | 'created' | 'refused' | 'abandoned';

/** A ticket or a batch being created in chat or in the panel. */
export interface CreationRecord {
  /** "Ticket #7" or "Batch #3". */
  number: string;
  kind: CreationItemKind;
  title: string;
  project: string;
  status: CreationStatus;
  /** A batch's item count. */
  count?: number;
  /** Questions the PO still has to answer. */
  gapsOpen?: number;
  /** The most questions this draft has had open at once (kept, so "Gap 1 of 2" can say which of the two it is on). Only ever grows. */
  gapsTotal?: number;
  /** Why Jira refused, when status is `refused`. */
  refusedReason?: string;
  /** Once created: the real ticket key (a batch has none of its own). */
  createdKey?: string;
  startedAt: number;
  updatedAt: number;
}
