// The ITSM shapes. Pure data, `vscode`-free. A record is what the ServiceNow `task` table gave (with its `task_sla` rows); an item is what
// the queue draws (itsm/model.ts classifies a record into one).

import type { SnowChoice } from '../servicenow/types.js';

/** One `task_sla` row: how far one clock has run. */
export interface ItsmSla {
  /** The SLA definition's name ("Resolution 4h"). */
  name: string;
  /** How much of the clock has run, 0 to 100 and beyond. */
  percentage: number;
  breached: boolean;
  /** When the clock runs out (ms since the epoch), when the row says. */
  plannedEnd?: number;
  /** When the clock was stopped (achieved: "Response met at 11:52"), when the row says (`end_time`). */
  endedAt?: number;
  /** `in_progress`, `paused`, `breached`, `achieved`, `cancelled`, ...: ServiceNow's own `stage`. */
  stage: string;
}

export interface ItsmPerson {
  sysId: string;
  name: string;
}

/** What the `task` table says of one record, normalised. */
export interface ItsmRecord {
  sysId: string;
  /** `INC0012345`. */
  number: string;
  /** The concrete table (`incident`, `sc_req_item`, `sc_task`, `change_request`, ...): `sys_class_name`. */
  table: string;
  /** The class's label as ServiceNow shows it ("Incident"). */
  className: string;
  shortDescription: string;
  state: { value: string; label: string };
  group?: ItsmPerson;
  assignee?: ItsmPerson;
  assignedToMe: boolean;
  /** In one of my assignment groups. */
  inMyGroup: boolean;
  /** On my watch list. */
  watching: boolean;
  openedByMe: boolean;
  /** Why it is On hold (incident `hold_reason`), when the table says. */
  holdReason?: string;
  priority?: string;
  /** `sys_updated_on` and `sys_mod_count`: what changed since the last poll. */
  updatedAt: string;
  modCount: number;
  sla: ItsmSla[];
  url?: string;
}

export interface ItsmSnapshot {
  me: { sysId: string; userName: string; name: string };
  groups: ItsmPerson[];
  records: ItsmRecord[];
  /** The state choices of each table seen, as the instance's form metadata gives them (never hard-coded). */
  choices: Record<string, SnowChoice[]>;
  readAt: number;
}

/** The phases of an ITSM ticket (TODO-2.4.0, "ITSM lifecycle: answers"). `unknown` is a state the instance has that this build has no phase for. */
export type ItsmPhase = 'new' | 'triage' | 'fixing' | 'start-pending' | 'fix-in-review' | 'on-hold' | 'resolved' | 'closed' | 'unknown';

/** What a person must decide on a row, "Needs X". Routing and approval are set by B4 (the lifecycle). */
export type ItsmNeed = 'assignee' | 'triage' | 'start' | 'routing' | 'approval';

export const NEED_LABEL: Readonly<Record<ItsmNeed, string>> = {
  assignee: 'Needs assignee',
  triage: 'Needs triage',
  start: 'Needs start',
  routing: 'Needs routing',
  approval: 'Needs approval',
};

/** What the ITSM agent concluded at the end of Triage (the tool `jobs_itsmTriageResult`); the routing card ranks its options from it. */
export interface ItsmTriage {
  /** The route the agent recommends. */
  verdict: 'defect' | 'reassign' | 'answer' | 'other';
  /** One or two plain sentences: why. */
  reason: string;
  /** For `reassign`: the group it suggests. */
  group?: string;
  /** For `answer`: the reply it would give (becomes the starting text of the resolution notes). */
  reply?: string;
  /** For `answer`: a draft of the resolution notes, a text of its own (never the reply copied). */
  notes?: string;
  /** For `defect`: the cause the investigation found, when it found one (feeds the What-and-Why report). */
  cause?: string;
  at: number;
}

/** The What-and-Why report waiting for approval (B4), and what of it has been published. */
export interface ItsmReport {
  /** The draft the person edits, in the lab's report style. */
  text: string;
  pr: { repo: string; number: number; url?: string; title: string; sha?: string };
  /** The ServiceNow resolution is written and verified. */
  snow?: boolean;
  /** The Jira comment + close is written and verified. */
  jira?: boolean;
}

/** J.O.B.S's own memory of one ITSM ticket (itsm/links.ts): the Jira counterpart and where the lifecycle stands. B4 writes it. */
export interface ItsmLink {
  /** The Jira ticket made for it. */
  jira?: string;
  /** J.O.B.S made the Jira ticket and moved it to In Progress itself: "In Progress" then does not mean the run has started ("Needs start" until Start). */
  made?: boolean;
  /** Triage has run: no longer "Needs triage". */
  triaged?: boolean;
  /** B4: the lifecycle waits on a human at this step. */
  needs?: 'routing' | 'approval';
  /** B4: the triage result the routing card ranks from. */
  triage?: ItsmTriage;
  /** B4: the milestones already posted to the ITSM ticket (`fix-ready`, `pr-opened`, `merged`), so none is posted twice. */
  posted?: string[];
  /** A progress note offered on a card but not yet posted (its milestones and the drafted text), so a reload offers the card again. Cleared when the note is written. */
  pendingProgress?: { kinds: string[]; text: string };
  /** The progress milestones the person chose "Don't post" for: never offered again. */
  dismissed?: string[];
  /** The reply to the caller was posted as a comment (click 1 of Answer, then resolve); the ticket may still be open. Cleared when it is resolved or routed elsewhere. */
  answered?: { at: number; text: string };
  /** B4: the report waiting for approval, or published. */
  report?: ItsmReport;
  at?: number;
}
