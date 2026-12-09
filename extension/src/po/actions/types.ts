// The shapes of the PO action registry (po/actions/registry.ts). Free of `vscode`.
//
// Every PO action is ONE entry here: an id, a title, a typed parameter list, whether it writes to Jira, the plain-language
// confirmation text, and a handler over ports. The VS Code command (`jobs.po.<id>`), the chat tool (`jobsPo<Id>`) and the
// panel's act dispatcher are three doors onto the same entry, so they cannot drift (tested in registry.test.ts).

import type { PendingHub } from '../pending/hub.js';
import type { DecisionInput } from '../../queue/states.js';
import type { ExecMode } from '../../wizard/types.js';

export const PO_ACTION_IDS = [
  'focus',
  'acknowledge',
  // Leave it (a Needs you item as it is, and no more reminders)
  'leaveIt',
  'quickReply',
  'recordDecision',
  'answerGap',
  'keepChange',
  'revertChange',
  // Classification's Priority picker
  'setPriority',
  // Jira's flag (Impediment)
  'setFlag',
  'setEpic',
  'setLabels',
  'setComponents',
  'tagRefineByDevs',
  'markRefined',
  'markBacklogReady',
  'writeResearch',
  'createBatch',
  'createDraft',
  'openInJira',
  'openInChat',
  // Create, single ticket
  'newTicket',
  'fillSection',
  'acceptSuggestion',
  'confirmWhatWhy',
  'proposeSection',
  'addItem',
  'markEdgeCase',
  'markNoEdgeCases',
  'removeItem',
  'classify',
  'createEpic',
  'createComponent',
  'discardDraft',
  'saveDraft',
  // The Plans team of a draft or a ticket
  'setTeam',
  // Batch
  'newBatch',
  'setBatchType',
  'batchShared',
  'dropTicket',
  'standardiseBatch',
  'discardBatch',
  // Board + lifecycle
  'openBoard',
  'moveTicket',
  'untagRefineByDevs',
  'closeTicket',
  'dispatchDraft',
  // The research run (the engine is research/po/; S5b puts it in every flow)
  'researchRun',
  'researchAnswerNow',
  'researchStop',
  // The Definition of Ready and the person's decisions on research
  'checkReadiness',
  'overruleFinding',
  'overruleGroup',
  'skipResearch',
  // Finish (B4)
  'researchRerun',
  'acceptFix',
  'researchBatch',
  'setPoAutonomy',
  'undoAutonomousAct',
  // Chat first (po/pending)
  'focusSet',
  'stageForSet',
  'pendingChanges',
] as const;

export type PoActionId = (typeof PO_ACTION_IDS)[number];

/** 'write' reaches Jira (consent, PO mode, kill switch); 'local' changes only J.O.B.S's own PO state (PO mode); 'nav' moves the screen. */
export type PoActionKind = 'write' | 'local' | 'nav';

export type ParamType = 'string' | 'string[]' | 'boolean';

export interface ParamSpec {
  type: ParamType;
  required?: boolean;
  /** Plain language: it becomes the tool's input description. */
  description: string;
  /** A string's longest accepted length (default 2000). */
  maxLength?: number;
  /** A fixed set of accepted strings. */
  oneOf?: readonly string[];
  /** A `key` that may also be a draft number ("Ticket #7"): only for what navigates, never for what writes. */
  draftOk?: boolean;
}

export type PoParams = Record<string, unknown>;

/** Where a call came from. `panel` and `chat` (a tool) are the two doors the person acts through; `command` is the palette or another command. */
export type PoOrigin = 'panel' | 'command' | 'tool' | 'autonomy';

/** finish: what an autonomy switch may ever do through the registry: ONE action (Create when confirmed). Everything else is the person's. Enforced in `registry.invoke` and tested for every action. */
export const AUTONOMY_ACTIONS: ReadonlySet<string> = new Set(['createDraft']);
/** ... and through the ONE writer: a plain "relates to" link (Link duplicates) and the creation of a ticket from a confirmed draft. Every other op (the intent, an answer, an epic or a label, a close, another person's text) is refused. */
export const AUTONOMY_OPS: ReadonlySet<string> = new Set(['link', 'createTicket']);

/** The person's yes to ONE write, for exactly the text they were shown. `tool-confirmation` is VS Code's "J.O.B.S wants to ... Allow?". */
export interface PoConsent {
  via: 'panel-click' | 'tool-confirmation' | 'command-confirmed' | 'autonomy';
  /** The confirmation text shown; must equal the action's own text for these parameters. */
  text: string;
}

export interface PoCall {
  origin: PoOrigin;
  consent?: PoConsent;
}

export type PoRefusal = 'unknown-action' | 'invalid' | 'dev-mode' | 'kill-switch' | 'no-consent' | 'failed' | 'nothing-found';

export type PoResult =
  | { ok: true; id: PoActionId; message: string; data?: Record<string, unknown> }
  | { ok: false; id: PoActionId | string; refusal: PoRefusal; message: string };

export interface PoActionDef {
  id: PoActionId;
  title: string;
  kind: PoActionKind;
  /** Plain language, for the tool's model description and the command palette. */
  description: string;
  params: Readonly<Record<string, ParamSpec>>;
  /** The question VS Code (or the panel) puts to the person before a write, in plain language. */
  confirm(p: PoParams): string;
  /**
   * The confirmation text when it depends on what the ports hold (a draft's title and classification): the registry asks THIS when it is present, for the
   * question and for the check that the person said yes to exactly that, so a yes given to one state of a draft cannot be used for another.
   */
  describe?(p: PoParams, ports: PoActionPorts): string;
  /**
   * A local action that ALSO writes to Jira for some parameters (acknowledge with `reactInJira`): then every door asks the person first, for exactly
   * `confirm(p)`. The local part (the record) never waits for that yes; only the Jira part does.
   */
  consentWhen?(p: PoParams): boolean;
  handler(p: PoParams, ctx: PoHandlerContext): Promise<PoHandled>;
}

/** What a handler answers: a plain sentence for the person, optional data, and the line the chat shows when the panel acted. */
export interface PoHandled {
  message: string;
  data?: Record<string, unknown>;
  /** "You kept G. Hopper's change in the panel". */
  echo: string;
  /** The ticket the panel should show as just filled by the chat. */
  key?: string;
  /** The tab or area that changed, for the live "Filled from chat" tag. */
  filled?: string;
}

export interface PoHandlerContext {
  ports: PoActionPorts;
  call: PoCall;
}

// ---- ports ----------------------------------------------------------------------------------------------------

export interface PoGatePort {
  mode(): Promise<ExecMode>;
  /** The kill switch is on. */
  stopped(): Promise<boolean>;
}

/** The lifecycle labels, configurable (`jobs.po.lifecycle.*`). */
export interface PoLifecycleConfig {
  mode: 'labels' | 'statuses';
  refineByDevs: string;
  /** '' = no PO check stage (the default). */
  poCheck: string;
  /** The statuses (lower case) of the watched boards' Ready (Prioritized) columns: a ticket there is Ready. Absent: none known. */
  readyStatuses?: readonly string[];
  backlogReady: string;
}

export type PoRestorableField = 'description';

/** A write the approval-gated writer performs. Text never comes from a model path into the person's intent: there is no such op. */
export type PoWriteOp =
  | { kind: 'comment'; key: string; text: string }
  /** "relates to" between two tickets. Never closes, never a duplicate link. */
  | { kind: 'link'; key: string; to: string }
  /** Finish (Mark backlog ready): put the "PO Research" section into the description, replacing an earlier one and leaving every other line as it was. The person's yes names the section. */
  | { kind: 'researchSection'; key: string; section: string }
  | { kind: 'restore'; key: string; field: PoRestorableField; text: string }
  | { kind: 'labels'; key: string; add: readonly string[]; remove: readonly string[] }
  | { kind: 'components'; key: string; add: readonly string[]; remove: readonly string[] }
  | { kind: 'epic'; key: string; epic: string | null }
  | { kind: 'priority'; key: string; priority: string }
  /** The Plans team (Advanced Roadmaps) of an existing ticket; null takes it off. */
  | { kind: 'team'; key: string; team: { id: string; name: string } | null }
  | { kind: 'flag'; key: string; on: boolean }
  /** A native Jira reaction (thumbs) on a comment. Adds no text, so it can never carry an intent. BEST-GUESS request, NOT VERIFIED LIVE (jira/reactions.ts). */
  | { kind: 'reaction'; key: string; commentId: string; reaction: 'up' | 'down' }
  | { kind: 'lifecycle'; key: string; add: readonly string[]; remove: readonly string[]; mode: 'labels' | 'statuses' }
  /** Close a ticket as done, or as a duplicate of another (a comment names it). The writer re-checks nothing about work in flight: the action did, at write time. */
  | { kind: 'close'; key: string; how: 'done' | 'duplicate'; duplicateOf?: string }
  /** ONE new ticket, from a draft. `key` is the draft id; `batchId` goes on the ticket as a label. Always to the backlog. */
  | {
      kind: 'createTicket';
      key: string;
      project: string;
      summary: string;
      /** The description WITHOUT the acceptance criteria (they go to Jira's Acceptance Criteria field, else into the description). */
      description: string;
      issueType?: string;
      batchId?: string;
      criteria?: readonly string[];
      priority?: string;
      epic?: string;
      labels?: readonly string[];
      components?: readonly string[];
      /** The Plans team's id the person picked; null = they said no team. Absent: the project's team, when one is known (jira/team.ts). */
      team?: string | null;
      /** The Create was interrupted by a reload once: look for the ticket first, and adopt it instead of writing a second one. */
      resumed?: boolean;
      /** Fields the person said to leave out of the form after Jira refused them; their text goes into the description instead. */
      without?: readonly string[];
    }
  /**
   * UPDATE an existing (unfinished) ticket from the person's draft: summary and description (the criteria in a section of it), nothing else. `key` is the EXISTING ticket,
   * `draftId` the draft. A fresh read of the description right before the write; `basedOn` (the description the draft was opened from) makes it refuse when someone edited it meanwhile.
   * Never an autonomy switch's act, and never the intent on its own: the description is the draft's, whose What and Why the person confirmed.
   */
  | { kind: 'updateTicket'; key: string; draftId: string; summary: string; description: string; criteria?: readonly string[]; basedOn?: string }
  /** A new epic (an Epic ticket of the project), made when the person picks "New epic..." and agrees. One Jira write, through the same create path. */
  | { kind: 'createEpic'; key: string; project: string; name: string }
  /** A new component of a project; Jira refuses it without the project admin right, and the refusal comes back in plain words. */
  | { kind: 'createComponent'; key: string; project: string; name: string };

export type PoWriteOutcome = { kind: 'written'; summary: string; createdKey?: string; /** What the create screen refused and was left out. */ leftOut?: string[]; /** The ticket already existed (a Create that was interrupted), so nothing was written. */ adopted?: boolean } | { kind: 'refused'; reason: string } | { kind: 'failed'; message: string };

/** The one approval-gated writer (the provenance marker lives in the Jira client it wraps). */
export interface PoWriter {
  /** `exception`: the token of an ALLOWANCE (hardlines/registry.ts `dispute-story-in-dev`), held only by the code path the allowance names. */
  apply(op: PoWriteOp, consent: PoConsent, exception?: PoAllowance): Promise<PoWriteOutcome>;
}

/** The one allowance there is: the dispute settle path may create ONE follow-up story in Dev mode (see `DISPUTE_STORY_ALLOWANCE` in jiraWriter.ts). */
export interface PoAllowance {
  readonly allowance: 'dispute-story-in-dev' | 'dev-action-jira-write';
}

/** A change someone else made to a ticket, as the tracker lists it. */
export interface PoChange {
  id: string;
  key: string;
  field: string;
  by: string;
  before: string;
  after: string;
  at: number;
}

export interface PoChangePort {
  get(key: string, changeId: string): Promise<PoChange | undefined>;
}

export interface PoDecision {
  id: string;
  key: string;
  /** What was decided, in the person's words. */
  text: string;
  at: number;
  /** `reply` when recorded together with a comment. */
  from: 'decision' | 'reply';
}

export type GapAnswerKind = 'yes' | 'no' | 'research' | 'typed';

/** The phases of a refinement, in order. J.O.B.S writes each one at the call site that does it (`po/engine.ts`); nothing is read back from chat text. */
export const REFINE_PHASES = [
  { id: 'read', label: 'Read the story' },
  { id: 'draft', label: 'Draft' },
  { id: 'edge', label: 'Edge cases' },
  { id: 'accs', label: 'ACCs' },
  { id: 'consent', label: 'Consent to write' },
] as const;
export type RefinePhaseId = (typeof REFINE_PHASES)[number]['id'];

/** The last word on one phase of a ticket's refinement. A phase never noted has not started. */
export interface RefinePhase {
  id: RefinePhaseId;
  status: 'running' | 'done' | 'failed';
  detail?: string;
  at: number;
}

/** One move of a refinement from a phase to another (the shape of the cockpit's `TrailMove`, kept local so po/ does not import the ledger). */
export interface RefineMove {
  from: string;
  to: string;
  back: boolean;
  at: number;
}

/** J.O.B.S's own PO state: what survives a restart and what the tracker reads. Persisted by `PoLocalState` over a memento. */
export interface PoStatePort {
  /** J.O.B.S reports a refinement phase of a ticket. A phase that ends (done, failed) is also an Activity line of the ticket. */
  noteRefinePhase(key: string, id: RefinePhaseId, status: RefinePhase['status'], detail?: string): void;
  refinePhases(key: string): RefinePhase[];
  /** The moves between a ticket's refinement phases, in order (ruling 6: the trail on every process's tab). */
  refineTrail(key: string): RefineMove[];
  addDecision(key: string, text: string, from: PoDecision['from']): PoDecision;
  decisions(key: string): PoDecision[];
  keepChange(key: string, changeId: string): void;
  changeKept(key: string, changeId: string): boolean;
  answerGap(draftId: string, gapId: string, kind: GapAnswerKind, text?: string, items?: readonly string[]): void;
  gapAnswer(draftId: string, gapId: string): { kind: GapAnswerKind; text?: string; items?: string[] } | undefined;
  /**
   * The open PO decisions: the SAME decision type as Dev's (single choice, or checkboxes), with the PO kinds. Raised by the sources, resolved by the
   * action that answers them; the tracker lists them under Needs you and the chat reads them through the `focus` tool.
   */
  openDecision(d: DecisionInput): void;
  openDecisions(key?: string): DecisionInput[];
  /** True when it was open. */
  resolveDecision(id: string): boolean;
  /** A line about something the person did in the panel. It stays in the item's own history; the chat reads it through a tool call when asked, nothing is pushed into Copilot. */
  recordActivity(key: string, text: string): void;
  /** The PO's thumbs up / down on an item: kept in its history, and what was waiting at that moment no longer needs them. No comment is posted. */
  acknowledge(key: string, reaction: 'up' | 'down'): void;
  /** When the item was last acknowledged (ms), or undefined. */
  acknowledgedAt(key: string): number | undefined;
  /** Leave it: the item leaves Needs you as it is. The reasons it had stay quiet; something new (a comment, a question, a move back, a change) brings it back. */
  leave(key: string, kinds: readonly string[]): void;
  /** Undoes Leave it; false when it was not left. */
  unleave(key: string): boolean;
  leftOf(key: string): { at: number; kinds: string[] } | undefined;
  activity(key: string, limit?: number): { text: string; at: number }[];
}

/** A draft ticket that is not in Jira yet: a "Ticket #7" on its own, or one item (also a "Ticket #n") of a "Batch #3". */
export type DraftStatus = 'ready' | 'gap' | 'created' | 'dropped' | 'merged' | 'refused';

export interface BatchDraft {
  id: string;
  /** The batch it belongs to; absent for a single draft. */
  batchId?: string;
  project: string;
  summary: string;
  description: string;
  issueType?: string;
  status: DraftStatus;
  createdKey?: string;
  /** An EXISTING ticket this draft was opened from; Create updates it (the writer's `updateTicket`) and makes no new ticket. */
  updates?: string;
  /** That ticket's description when the draft was opened (see `updateTicket.basedOn`). */
  updatesBase?: string;
  refusedReason?: string;
  updatedAt: number;
  /** What a single "Ticket #n" draft of the Create template carries besides its summary and description. */
  criteria?: string[];
  priority?: string;
  /** The epic's ticket key. */
  epic?: string;
  /** The labels the new ticket carries, the PO lifecycle label included. */
  labels?: string[];
  components?: string[];
  /** The Plans team the person picked (its id, and its name for the question); null = no team. Absent: the project's own, when one is known. */
  team?: string | null;
  teamName?: string;
  /** The content of the draft as the person last saw it, so a yes given to one state is not used for another. */
  fingerprint?: string;
  /** A Create of this draft was interrupted (a reload mid-write): the writer looks for the ticket in Jira before it writes. */
  resumed?: boolean;
  /** True for a single Create-template ticket (not a batch item). */
  ticket?: boolean;
  /** What is still missing, in plain sentences (a ticket draft only). */
  gaps?: string[];
  /** The most gaps the draft has had open at once (the tracker record keeps it): the Board says "Gaps 1 of 2". */
  gapsTotal?: number;
}

/** A draft that still needs the person: not created, dropped or merged. */
export const draftIsOpen = (d: Pick<BatchDraft, 'status'>): boolean => d.status === 'ready' || d.status === 'gap' || d.status === 'refused';

export interface PoDraftPort {
  /** The items of a batch, in order. */
  items(batchId: string): BatchDraft[];
  draft(id: string): BatchDraft | undefined;
  /** Takes the draft for ONE write; false when it is already created or being created (so a second run, or a double click, cannot create it twice). */
  claim(id: string): boolean;
  markCreated(id: string, ticketKey: string): void;
  markRefused(id: string, reason: string): void;
}

/**
 * The research engine as the actions see it (research/po/service.ts). Starting returns at once: the run goes on whether or not the panel is open.
 * Research is READ-ONLY (hardline 3): it never writes to Jira, never closes or links anything; its worktree and clone are temporary and removed.
 */
export interface PoResearchPort {
  /** `silent`: an autonomous start (Research first): never asks the person anything; what would need a question is simply not started. */
  start(key: string, o?: { silent?: boolean; fresh?: boolean }): Promise<{ started: boolean; message: string }>;
  answerNow(key: string): Promise<string>;
  stop(key: string): Promise<string>;
  /** The Definition of Ready of a ticket or draft, from the research on its CURRENT text and what the person decided. */
  readiness?(key: string): Promise<import('../../research/po/readiness.js').Readiness>;
  /** The "PO Research" section for the description (about twelve lines, direction not how-tos); undefined when there is nothing to say. */
  section?(key: string): string | undefined;
  /** The research on a ticket as plain text for the chat's `focus` tool: status, findings with ids, what the person decided. */
  summary?(key: string): string | undefined;
  /** Overrules one finding with the person's written reason. `blocker` says it was a blocker (then Refine by Devs is added by the action). */
  overrule?(key: string, findingId: string, reason: string, by: string, o?: { before?(blocker: boolean): Promise<string | undefined> }): Promise<{ ok: boolean; message: string; blocker: boolean }>;
  /** The research as plain lines for a model that proposes a section (Create, Standardise): verified findings that stand, as data. undefined when nothing was researched. */
  digest?(key: string): string | undefined;
  /** Findings that apply to several tickets, grouped ("applies to N"): asked once, not once per ticket. */
  groups?(keys: readonly string[]): { kind: string; severity: string; title: string; keys: string[]; /** Per ticket, the id of its own finding of this group (so one overrule can be recorded on each). */ findingIds: Record<string, string> }[];
  /** One finding of the run (the live one, or the one kept across a reload). */
  finding?(key: string, findingId: string): import('../../research/po/types.js').Finding | undefined;
  /** True when the person overruled a blocker of this ticket or draft (a draft gets the Refine by Devs tag when it is created). */
  hasOverruledBlocker?(key: string): boolean;
  /** Skips research with the person's written reason (recorded on the ticket and shown to the developers). */
  skip?(key: string, reason: string, by: string): Promise<string>;
}

/** The PO autonomy switches as the actions, the page and the chat see them. */
export interface PoAutonomyPort {
  /** The person's setting for a switch, or its default; false for every switch while Stop all is on. */
  isOn(id: string): boolean;
  set(id: string, on: boolean): Promise<string>;
  undo(logId: string): { ok: boolean; message: string };
}

export interface PoViewPort {
  focus(key: string): Promise<void>;
  /** Opens the ticket in the browser; answers the address. */
  openInJira(key: string): Promise<string>;
  /** Opens (or names) the ticket's PO chat: "PO - <KEY>". */
  openInChat(key: string): Promise<string>;
  /** After a draft is created: its chat (if one exists) becomes "PO - <KEY>". Never makes a chat. A note (in words) when the rename failed. */
  renameChat?(draftNo: string, key: string): Promise<{ renamed: boolean; note?: string }>;
  /** Opens the Board of a project (the first configured one when none is named). Answers what was opened, in words. */
  openBoard?(project?: string): Promise<string>;
}

/**
 * Hardline 3: whether a ticket's work is in flight (In Progress, In Review, a branch with commits, an open pull request, an active J.O.B.S run). Read only. It is asked when the
 * menu opens AND again, fresh, at write time: a change in between refuses the write.
 */
export interface PoCloseGuardPort {
  /** `started`: the ticket's work is in flight (a status, a branch, a pull request or a run said so), as against a lookup that failed. */
  check(key: string): Promise<{ ok: true } | { ok: false; why: string; started?: true }>;
}

/** Where a "Dispatch agent: draft from..." gets its text: pasted (the text itself), a Jira ticket, or a Confluence page. Read only. */
export interface PoSourcePort {
  read(source: 'text' | 'ticket' | 'page', ref: string): Promise<{ ok: boolean; message: string; text?: string; label?: string }>;
}

export type PoEvent =
  /** A panel action was recorded in the item's history (the cockpit may redraw it). Never a chat message. */
  | { type: 'activity'; text: string; key?: string; at: number }
  | { type: 'filled-from-chat'; key?: string; area?: string; text: string; at: number }
  | { type: 'focus'; key: string; at: number }
  /** Open the Board (of a project, or the first configured one). */
  | { type: 'board'; project?: string; at: number };

export interface PoEventPort {
  emit(event: PoEvent): void;
}

/**
 * Jira's native comment reactions. They exist on Data Center since 8.18 as INTERNAL endpoints Atlassian does not support, and the ADD request is
 * not documented: it is a best guess that has NOT been verified against any instance (jira/reactions.ts). An acknowledgement is ALWAYS recorded in
 * J.O.B.S; this port only decides whether the reaction may also be tried in Jira. Adding one IS a Jira write: it goes through the one approval-gated
 * writer, with the person's consent for exactly the acknowledge text.
 */
export interface PoReactionPort {
  /** True only when the emojis read worked and lists this reaction's emoji. Probed once per session; any failure is `false` and is not retried. */
  available(reaction: 'up' | 'down'): Promise<boolean>;
  /** Sends the reaction. Only the writer calls this, with a run id. Throws with Jira's own words when Jira does not take it. */
  add(commentId: string, reaction: 'up' | 'down', write: { runId: string }): Promise<void>;
}

/** What the Create actions need: the single-ticket drafts, the project's lists, and the model that proposes. */
export interface PoTicketPort {
  /** A new draft under the next number, in `project` (default: the first configured project). */
  start(project?: string, from?: { updates?: string; updatesBase?: string; adhoc?: string }): TicketDraftView;
  get(id: string): TicketDraftView | undefined;
  /** A change the PERSON made (typed, accepted, picked, marked). The only door onto What and Why, and it takes a person's event. */
  person(id: string, event: unknown): TicketDraftView;
  /** Asks the model to propose one section from What and Why; What and Why come back only as a suggestion beside the person's own text. */
  propose(id: string, section: string): Promise<{ ok: boolean; message: string }>;
  /** Fill the gaps: proposes every empty section in turn (What and Why only as suggestions, and the rest only after the person confirmed them). */
  proposeGaps?(id: string): Promise<{ ok: boolean; message: string }>;
  /** The project's priorities, epics, labels and components, read-only. */
  lists(project: string): Promise<ProjectLists>;
  /** Where a draft stands, in plain words for the chat to read (the `focus` tool): the person's words, what waits beside them, what is left. */
  summary(id: string): string | undefined;
  projects(): string[];
  /** Deletes a ticket draft on this machine (never a created ticket, never a batch's line); nothing in Jira is touched. */
  discard?(id: string): { ok: boolean; message: string };
  /** The open draft that edits this ticket, if any (one per ticket). */
  editing?(key: string): TicketDraftView | undefined;
  /** A draft pre-filled from the ticket as it is now; its Create updates the ticket (refused when Jira's description is no longer `base`). Local only. */
  startEdit?(key: string, seed: EditSeed): TicketDraftView;
}

/** What an Edit draft starts from: the ticket's own words (Markdown), as the PO page read them. */
export interface EditSeed {
  project: string;
  title: string;
  what: string;
  why: string;
  edge: readonly { text: string; state: string }[];
  accs: readonly string[];
  /** The description as Jira stores it now (the write's check that nobody changed it meanwhile). */
  base: string;
  priority?: string;
  labels?: readonly string[];
  components?: readonly string[];
}

export interface ProjectLists {
  priorities: string[];
  epics: { key: string; summary: string }[];
  labels: string[];
  components: string[];
  /** The Plans team: the site's Team field, the team the project's tickets get (absent: none found), and the teams in use. Absent: the site has no Team field. */
  team?: { field: string; project?: { id: string; name: string; source: string; from?: string }; known: { id: string; name: string }[] };
  /** Plain words about a list that could not be read ("Labels could not be read: ..."). */
  problems: string[];
}

/** A draft as the actions read it (the shape is model.ts `TicketDraft`; the actions only look, they never import the store). */
export interface TicketDraftView {
  id: string;
  project: string;
  title: string;
  what: string;
  why: string;
  suggestions: { what?: string; why?: string };
  intentConfirmed: boolean;
  edgeCases: { text: string; state: string }[];
  accs: { text: string }[];
  classification: { priority?: { value: string; inferred: boolean }; epic?: { key: string; summary?: string }; labels: string[]; components: string[]; team?: { id: string; name: string } | { none: true } };
  status: string;
  createdKey?: string;
  /** The ITSM ticket the draft was made from (Create story). */
  itsm?: string;
}

/** A batch as the actions read it (the shape is batch/service.ts `BatchViewData`; the actions only look). */
export interface BatchInfo {
  id: string;
  project: string;
  label: string;
  lines: number;
  ready: number;
  gap: number;
  created: number;
  open: boolean;
  issueType?: string;
}

/** What the Batch actions need: start a batch from a pasted list, the person's answers, Standardise (one model call per ticket) and Discard. */
export interface PoBatchPort {
  projects(): string[];
  /** What the list would become (count, repeats), or the refusal in words (over the cap, empty). Writes nothing. */
  plan(text: string): { ok: boolean; message: string; lines?: number; merged?: number };
  start(a: { text: string; project?: string; label?: string; from?: string }): Promise<{ ok: boolean; message: string; batchId?: string }>;
  info(batchId: string): BatchInfo | undefined;
  setType(batchId: string, type: string, ids?: readonly string[]): { ok: boolean; message: string };
  answer(batchId: string, gapId: string, text: string, ids: readonly string[], origin?: 'panel' | 'chat'): { ok: boolean; message: string };
  setShared(batchId: string, field: 'epic' | 'labels' | 'components', values: readonly string[], epicSummary?: string): { ok: boolean; message: string };
  drop(draftId: string, dropped: boolean): { ok: boolean; message: string };
  discard(batchId: string): { ok: boolean; message: string; removed?: number };
  standardisePlan(batchId: string): { calls: number; tickets: number; message: string };
  standardise(batchId: string): Promise<{ ok: boolean; message: string; calls: number }>;
  summary(batchId: string): string | undefined;
}

export interface PoActionPorts {
  gate: PoGatePort;
  drafts: PoDraftPort;
  /** batches. Absent in a rig that does not test them. */
  batches?: PoBatchPort;
  /** The close safeguard and the sources of a dispatched draft. Absent in a rig that does not test them (a close is then refused). */
  guard?: PoCloseGuardPort;
  sources?: PoSourcePort;
  /** The research engine. Absent in a rig that does not test it (the actions then say so in words). */
  research?: PoResearchPort;
  /** finish: the six PO autonomy switches and their log. */
  autonomy?: PoAutonomyPort;
  /** Absent in a rig that only tests batches and replies. */
  tickets?: PoTicketPort;
  reactions?: PoReactionPort;
  writer: PoWriter;
  state: PoStatePort;
  changes: PoChangePort;
  view: PoViewPort;
  events: PoEventPort;
  lifecycle: () => PoLifecycleConfig;
  /** Where Mark as Ready moves a ticket (the board's Ready column); undefined: no watched board knows it (the Backlog ready mark stands in). */
  readyMove?: (key: string) => { already: true } | { already: false; to: string } | undefined;
  now: () => number;
  /** Where a trace line goes (never the text of a comment). */
  trace?: (line: string) => void;
  /** Pending changes and the set in focus (po/pending/hub.ts). Absent: the chat-first actions say so. */
  pending?: Pick<PendingHub, 'showSet' | 'stageMany' | 'list' | 'set' | 'progress' | 'said'>;
}

/**
 * The human-intent port. An intent is written by a person only: typed, or the person's own chat messages quoted. It is a SEPARATE port, it is
 * deliberately not part of `PoActionPorts`, and no action, command or tool is built over it, so no model path and no autonomy can reach it.
 * (intent.test.ts pins all three.)
 */
export interface HumanIntentPort {
  record(key: string, text: string, source: 'typed' | 'chat-quote'): void;
}
