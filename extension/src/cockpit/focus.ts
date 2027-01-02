// The Focus pane: the selected item, drawn from plain data. Pure of the editor (`vscode`-free).
//   - the lifecycle bar of a running ticket: Setup, Write, Commit, Hooks, Tests, Checker, Push, PR;
//   - the pending decision, drawn LARGE (size = how much it needs you);
//   - a backlog or unstarted ticket shows the STORY first (stage A's `TicketStory`): summary, type, status, reporter, description, the
//     acceptance criteria tagged with their source, "Before you start" hints, and the ONE button that changes in place
//     ("Assign to me" -> "Start", `startControl.ts`), plus "Double-check before starting" with "Start anyway";
//   - tabs for the rest: Activity, Criteria, Diff, Tests, Pull request.
// `buildFocus` turns what the panel gathered into a `FocusModel`; `renderFocus` turns that into HTML. No border anywhere, colour only for
// state (the tone tokens), VS Code theme tokens for everything else.

import { busyLine } from '../ui/busy.js';
import { renderTicketText } from './markdown.js';
import type { DoubleCheckResult } from '../acceptance/doubleCheck.js';
import type { StartHint, TicketStory } from '../acceptance/story.js';
import { rewindTargets } from './rewind.js';
import { renderInline, renderMarkdown } from './markdown.js';
import { OLD_INSTALL_GATE, PIPELINE_STAGES, type QueueItem, type Tone } from '../queue/states.js';
import type { Milestone, PrRow, PrStatus } from '../viewers/types.js';
import { ticketKeyOfPr } from '../viewers/prActions.js';
import { CHAT_JOB_STEPS, chatStepId, REVIEW_STEPS, reviewStepId, type ChangeFile, type PhaseStatus, type RunStep, type StepPhase, type TrailMove, type WorkRecord } from './ledger.js';
import type { CriterionMark, CriterionProof, MarkBy, MarkState } from '../acceptance/marks.js';
import type { EstimateLine, StartView } from './startControl.js';
import { creditsText, creditsTone, creditsUsd, type ItemCredits } from '../budget/chatCredits.js';
import type { MergeView } from './mergeControl.js';
import { NO_FURTHER_CHANGE, type PendingGate } from '../devagent/pipeline/gates.js';
import { disputePickData, gateRefData, stepsBehindGate } from './gateApprove.js';
import { inCurrentOrder, notReached, openSteps, openStepsLine, type OpenStep } from './stepDone.js';
import { updateRef } from './updateMain.js';
import { GATE_PRIMARY, REFUSE_LABEL, REVISE_LABEL } from '../devagent/pipeline/gateOptions.js';
import type { ItsmFocusInput } from '../itsm/focusInput.js';
import type { SlaCard } from '../itsm/slaCard.js';
import { choiceOfButtons, choiceOfQuestion, isNavAct, questionOfShown, WORDS_ACTS, type ChoiceView } from './choice.js';
import { refineBar } from '../backlog/refineRun.js';

export type TabId = 'activity' | 'progress' | 'criteria' | 'diff' | 'tests' | 'pr';
export const TABS: readonly { id: TabId; label: string }[] = [
  { id: 'activity', label: 'Activity' },
  { id: 'progress', label: 'Progress' },
  { id: 'criteria', label: 'Criteria' },
  { id: 'diff', label: 'Diff' },
  { id: 'tests', label: 'Tests' },
  { id: 'pr', label: 'Pull request' },
];

export interface FocusAction {
  id: string;
  label: string;
  primary?: boolean;
  /** Extra data the page echoes back (a lifecycle item id, a tab). */
  data?: string;
  disabled?: boolean;
  title?: string;
  /** a button in a state colour (Approve green, Request Changes red); filled when it is also the primary one. */
  tone?: Tone;
  /** The act is under way: the button shows the pressed spinner (ui/pressFeedback.ts), is not pressable, and its label is the "-ing…" verb. */
  busy?: boolean;
}

/** One changed file of a commit question: the path and its +/- line counts (the decision card draws them as rows). */
export interface DecisionFile {
  path: string;
  add: string;
  del: string;
}

export interface FocusDecision {
  title: string;
  /** The card's small label; "Needs you" when absent (2026-10-23: a branch someone else develops says whose it is). */
  label?: string;
  text: string;
  /** The small uppercase line under the question ("One question for every repo in this ticket"). */
  sub?: string;
  /** The files of a commit question, when the gate carries them. */
  files?: DecisionFile[];
  /** A line under the files or buttons ("Hooks and repo tests run after the commit..."). */
  foot?: string;
  /** A drafted note or result, shown under the question. */
  detail?: string;
  /** `detail` is Markdown (the plan), drawn formatted. */
  detailMd?: boolean;
  /** the card's colour when it is not the item's own (the person's collapsed item: red, blue, yellow or green by its state). */
  tone?: Tone;
  /** the options of a choice (the repositories, each with its evidence); `lead`: the one J.O.B.S's evidence ranks first. */
  options?: { name: string; note: string; lead?: boolean }[];
  /** an editable text in the card (the drafted review of the Verdict card); `key` keeps the person's edits across a redraw. */
  editor?: { id: string; key: string; text: string; label: string; /** The text box takes the cursor when the card opens. */ autofocus?: boolean };
  /** The answers as a choice (radio buttons or a checklist) with Apply, drawn instead of `buttons` (which stay the card's actions, for the row's menu). */
  choice?: ChoiceView;
  /** With a choice, the links drawn under Apply (the chat, a tab, the plan in a tab). */
  links?: FocusAction[];
  buttons: FocusAction[];
}

export interface BarStage {
  name: string;
  /** Grey `todo`, yellow `waiting` (Needs you), blue `current`, green `done`, red `failed`. */
  state: 'done' | 'current' | 'todo' | 'failed' | 'waiting';
  /** The run step it stands for (a pipeline run's bar). */
  id?: string;
  /** Clicking it goes back to this step; the hover text says what that undoes. */
  rewind?: string;
}

export interface TabRow {
  /** A clock time ("14:06") shown in a fixed mono column (the Activity tab). */
  t?: string;
  text: string;
  sub?: string;
  tone?: Tone;
  /** A small chip: a criterion's source, a check's conclusion. */
  chip?: string;
  /** Caveat 4: a criterion drawn as a checkbox (active work, a review). `idx` is its place in the list; a click toggles your own mark. */
  check?: { idx: number; state: MarkState | 'none'; by?: MarkBy; note?: string };
  /** a changed file: +added in green, -removed in red; a click (`diff-file` with `data`) opens its changes in an editor.
   * `busy`, this file is being opened (pressed spinner); `disabled`, another one is (one at a time). */
  file?: { added: number; removed: number; data: string; busy?: boolean; disabled?: boolean };
  /** The whole text (an ITSM comment or work note), shown on hover; the row shows one line of it. */
  full?: string;
  /** The one button that clears this row (Update with main on a branch behind its base, Resolve the conflicts). */
  action?: FocusAction;
}

export interface TabBody {
  rows: TabRow[];
  /** rows grouped under a collapsible header each (the Diff tab of a ticket with several repositories / pull requests). */
  groups?: TabGroup[];
  empty: string;
  note?: string;
  actions?: FocusAction[];
  /** Work under way in this tab (a change being fetched and opened): one busy line at its top. */
  busy?: string;
  /** The Merge button, and Move to Done after it, under the conditions. */
  merge?: MergeView;
}

export interface TabGroup {
  /** Stable across redraws: the page keeps a group open by it. */
  id: string;
  title: string;
  sub?: string;
  /** The Diff tab's totals. */
  added?: number;
  removed?: number;
  /** The Tests tab's state of the pull request ("Passed", "Not passed"...), in its tone. */
  chip?: string;
  tone?: Tone;
  rows: TabRow[];
}

/** The Progress tab. A chip per step of the run, and the phase rows of the selected one. */
export interface ProgressChip {
  id: string;
  label: string;
  /** "3/3": done of total phases; absent when the step has no phases. */
  count?: string;
  selected: boolean;
  /** The run is at this step. */
  current: boolean;
  tone: Tone;
}

export interface ProgressRow {
  label: string;
  status: PhaseStatus;
  /** "Done", "Running", "Sent back · round 1". */
  pill: string;
  /** "widget-api · Sonnet · 14:07". */
  detail: string;
  /** Where and who ("widget-api · Sonnet"), on its own line. */
  meta?: string;
  /** What the phase said, as the person reads it (rendered as prose, never one mono blob). */
  text?: string;
  /** One part of the step's writer team ("Part 1 of 3"), drawn under the step's own phase. */
  part?: { n: number; of: number };
  /** The step's own phase holds its writer team's parts, drawn inside it, one line each. */
  parts?: ProgressRow[];
  /** A part's files, by name ("ServiceUserForm.tsx"). */
  files?: string;
  /** The full repository, for the meta line's tooltip. */
  repoFull?: string;
  tone: Tone;
}

/** One move of the run's trail: "Checks to Development". Red a move back, green forward, blue the move in progress. No glyphs: the background says it. */
export interface TrailChip {
  label: string;
  tone: Tone;
  /** The run came to this step by going back (drawn with a back arrow before it). */
  back?: boolean;
  /** The run started again here (a resume, a rewind): a marker, not a step. */
  restart?: boolean;
  /** The hover: when, and for a loop how many rounds. */
  title?: string;
}

/** The run's state in one line, above its flow. */
export interface FlowHealth {
  text: string;
  tone: Tone;
}

export interface ProgressView {
  /** The run's flow: the steps it went through, in order, a back-and-forth folded into one "A ⇄ B ×n" chip. */
  trail: TrailChip[];
  /** progressing, regressing, looping, waiting or stopped. */
  health?: FlowHealth;
  steps: ProgressChip[];
  selected: string;
  phases: ProgressRow[];
  /** Why the selected step shows no phases, or that they are an earlier run's. */
  note?: string;
}

export interface StoryBlock {
  summary: string;
  type: string;
  status: string;
  reporter: string;
  description: string;
  url?: string;
  criteriaHeadline: string;
  criteriaCaution?: string;
  criteria: { text: string; chip: string; done?: boolean; trust: 'ticket' | 'proposed' | 'inferred' }[];
  /** "Propose criteria" (none written) and "Confirm these criteria" (proposed or inferred lists only). */
  criteriaActions: FocusAction[];
  hints: StartHint[];
}

export interface DoubleCheckBlock {
  /** "3 open questions" (large, yellow) or "Clear to start" (small, green). */
  label: string;
  large: boolean;
  tone: 'yellow' | 'green';
  questions: string[];
  areas: string[];
  files: string[];
  testPlan: string[];
  degraded?: string;
  fromCache?: boolean;
  canPostQuestions: boolean;
}

/** The header card's lines: the UPPERCASE meta, and (a ticket with a run) the branch and the worktree line. */
export interface FocusHead {
  meta: string;
  branch?: string;
  worktree?: string;
}

export interface FocusModel {
  id: string;
  kind: QueueItem['kind'];
  key: string;
  title: string;
  state: string;
  tone: Tone;
  token: string;
  person: string;
  meta: string;
  reason: string;
  head: FocusHead;
  /** "Criteria 3/4" on the tab: done / total, when the criteria carry done marks; else just the count. */
  criteriaCount?: { done: number; total: number; marked: boolean };
  bar?: BarStage[];
  decision?: FocusDecision;
  story?: StoryBlock;
  start?: StartView;
  /** B3: the estimate of the action the header offers when it is not the Start control's (Review, Refine, Address...). */
  estimate?: EstimateLine;
  /** What the item has cost so far (its chats plus J.O.B.S's own calls), at the header's top right. */
  credits?: ItemCredits;
  doubleCheck?: DoubleCheckBlock;
  /** The double-check has not run; the button offers it. */
  doubleCheckOffer?: { running: boolean };
  tab: TabId;
  tabs?: Record<TabId, TabBody>;
  /** A ticket with a run: the Progress tab. */
  progress?: ProgressView;
  actions: FocusAction[];
  chat?: { title: string; recorded: boolean };
  busy?: string;
  message?: string;
  url?: string;
  /** C2: the Merge panel (statuses, the Merge button, then Move to Done). */
  merge?: MergeView;
  /** An ITSM item (the key is the ITSM number). */
  itsm?: ItsmFocusModel;
}

/** B2b: what an ITSM item adds to the ticket focus. `bare`: no Jira counterpart, so the ITSM ticket is the story and has its own Activity card. */
export interface ItsmFocusModel {
  number: string;
  bare: boolean;
  /** The key of the Jira ticket whose focus this is (its pipeline chat is `Dev - <jira>`); absent when bare. */
  jira?: string;
  sla?: SlaCard;
  /** The Activity rows (newest first). */
  activity: TabRow[];
  /** The ghost buttons under the tabs. */
  actions: FocusAction[];
}

// ------------------------------------------------------------------------------------------------------------------- the builder

export interface FocusInput {
  item: QueueItem;
  /** The item is this repository's documentation ticket: its card carries Run full documentation (the one way the full documentation starts) and its settings. */
  docsRepo?: string;
  /** How many items need refinement now (the needs-refinement card offers "Mark all as refined" when there are several). */
  refinementCount?: number;
  tab?: TabId;
  /** The step the Progress tab shows (default: the one the run is at). */
  progressStep?: string;
  story?: TicketStory;
  doubleCheck?: DoubleCheckResult;
  doubleCheckRunning?: boolean;
  start?: StartView;
  estimate?: EstimateLine;
  /** What the focused item has cost so far; read only for the focused item. */
  credits?: ItemCredits;
  /** B3: what the ticket spent when it was delivered (Move to PR / Closed): ONE Activity line each, local only, never sent to a ticket system. */
  spent?: readonly { at: number; text: string }[];
  /** The newest build of this extension that ran (an Activity line, chip Build). */
  build?: { at: number; text: string };
  pr?: PrRow;
  prStatus?: PrStatus;
  prMilestones?: readonly Milestone[];
  record?: WorkRecord;
  /** The Jira lifecycle question this item is, when it is one. */
  lifecycle?: { id: string; kind: 'order-start' | 'offer-review' | 'decide-done'; text: string; comment?: string; commentSource?: 'model' | 'template' };
  handoff?: { status: string; report: string; milestones: readonly { name: string; at: number; note: string }[]; chatTitle?: string };
  chat?: { title: string; recorded: boolean };
  /** Lines that describe the branch's changes (a pull request's diff summary). */
  diffLines?: readonly string[];
  /** the files of the pull request (each PR of a group), with their added and removed lines; `pr` is `repo#number`. */
  diffFiles?: readonly { pr: string; repo: string; path: string; added: number; removed: number }[];
  /** the diffs are being read. */
  diffLoading?: boolean;
  /** How many run journals the item's ticket has (devagent/pipeline/runJournal.ts): the Activity tab offers the full record of the latest. */
  journals?: number;
  /** A change is being opened (fetched, a worktree made): `key` is the file's `repo#n|path` (`repo#n|*` for the full diff), `text` what it does now. */
  diffOpening?: { key: string; text: string };
  /** the ticket this item belongs to, when it is not the person's: it can be joined (pair programming, the owner keeps it) or taken over
   * as a whole (assigned to the person, every repository with its PRs and branches). `joined`: already joined. */
  /** `branchJoined`: a PR's own branch was joined (fix 82: a PR is joined or taken over as its branch). */
  whole?: { key: string; joined: boolean; branchJoined?: boolean };
  /** a `branch` item's own facts: its commits (newest first), its page on GitHub, and the ticket's assignee. Its files are `diffFiles`. */
  branchView?: { commits: readonly { sha: string; message: string; author?: string; at?: string }[]; url?: string; assignee?: string | null };
  /** the ticket's branches on GitHub with changes (one per repository); they are this ticket, not rows of their own. */
  branches?: readonly { repo: string; branch: string; ahead: number; author?: string; at?: string; base?: string; url?: string }[];
  /** the ticket is the person's own (assigned, taken over, or every pull request theirs): its collapsed item is their work. */
  ownTicket?: boolean;
  /** The ticket's title for a pull request opened from its branch (`[KEY] - title`). */
  ticketTitle?: string;
  /** A pending review post waiting for approval on this PR. */
  pendingPost?: boolean;
  /** The plan waiting for approval (`plan-KEY.md`), shown in the decision card: nobody approves what they cannot read. */
  planText?: string;
  /** Revert wiped the ticket and it waits for Let Go (the same button, its second click). */
  reverted?: boolean;
  /** The PR's ticket is being reviewed in its own chat (`Review - KEY`, all the ticket's PRs): this PR needs no review of its own. */
  ticketReview?: {
    key: string;
    chat: string;
    running: boolean;
    /** The in-depth review runs (or ran) in the background (review/deepReview.ts): where it is, or why it stopped. */
    background?: { status: 'running' | 'done' | 'stopped'; step: string; reason?: string };
  };
  /** the drafted text (review or re-check), edited in the Verdict card. */
  draft?: { body: string; kind: 'review-post' | 'recheck-post' };
  /** the pull request is the person's own: nothing to review; its comments are addressed (in the Dev chat). */
  ownPr?: boolean;
  /** Address comments on the person's own PR: its plan drafting, the plan to edit and approve, or running in the chat. */
  address?: { phase: 'drafting' | 'plan' | 'running'; plan?: string; chat: string; withYou?: boolean };
  /** the pipeline question this item waits on (the oldest), for its options and its buttons. */
  gate?: Pick<PendingGate, 'step' | 'repos' | 'title'> & Partial<Pick<PendingGate, 'message' | 'gateId' | 'runId' | 'dispute' | 'ask' | 'key' | 'openedAt' | 'checklist'>>;
  /** J.O.B.S's verdict on that draft, and why. */
  proposedVerdict?: { verdict: 'approve' | 'request-changes'; why: string };
  /** a ticket's PR group: each PR's listing row and, once read, its live status (by `repo#number`). */
  groupRows?: readonly PrRow[];
  groupStatus?: Readonly<Record<string, PrStatus>>;
  groupTimeline?: readonly TimelineEvent[];
  /** Caveat 4: each criterion's mark (yours, else the checker's or the reviewer's), in the story's order. */
  marks?: readonly (CriterionMark | undefined)[];
  /** Caveat 4: the item is active work or a review, so the criteria are a checklist. */
  checklist?: boolean;
  mode?: 'dev' | 'po';
  merge?: MergeView;
  /** B2b: the item is an ITSM item (itsm/focusInput.ts). */
  itsm?: ItsmFocusInput;
  busy?: string;
  message?: string;
  now: number;
}

const clipText = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Old stage names and gate steps, as the step of the new bar they belong to. */
const BAR_ALIAS: Readonly<Record<string, string>> = { setup: 'planning', write: 'development', commit: 'commit-push', 'git-commit': 'commit-push', push: 'commit-push', hooks: 'checks', checker: 'checks', 'docs-commit': 'docs', repo: 'planning' };

type BarRecord = Pick<WorkRecord, 'kind' | 'stage' | 'status' | 'gate'> & Partial<Pick<WorkRecord, 'steps' | 'liveCheck' | 'progress' | 'confirmedSteps' | 'backFrom'>>;

/** Which of the run's steps it is at: a waiting run is at its gate's step, any other at its stage. */
function barKeyOf(record: BarRecord): string {
  const g = normStep(record.status === 'waiting' ? record.gate : undefined);
  const key = (GATE_STEP[g] ?? '') || normStep(record.stage);
  return BAR_ALIAS[key] ?? key;
}

/** The stage bar for a running ticket: everything before the current stage is done. A failed run marks the current one failed; a gate marks it waiting.
 *  Drawn from the run's own steps (Stage M: 10 with Self-Review, or 9 without Validation) when the record has them, else from PIPELINE_STAGES. */
const REVIEW_DUE: ReadonlySet<string> = new Set(['needs-review', 're-review', 'dispatched', 'agent-ready']);

/** A pull request, a ticket's PR group, or a review agent row: an item that is reviewed, not built. */
export function isReviewItem(item: Pick<QueueItem, 'kind' | 'agent'>): boolean {
  return item.kind === 'pr' || item.kind === 'prgroup' || (item.kind === 'agent' && item.agent === 'review');
}

/**
 * the bar of a reviewable item is the review's own steps, not the Dev pipeline's: description and criteria, checking out the repos,
 * the code (quality, intent, edge cases), the verdict, then the person's validation and post. It moves with the review agent's J.O.B.S calls
 * (`reviewStep`); when the agent has finished it waits at "Validate & post"; once every PR has its review posted every step is done. An item no
 * review has started on has no bar.
 */
/**
 * `lastCommitAt`: the newest commit of the PRs that need a review. A review that ended before it (new commits, so a re-review), or one
 * already posted while a PR needs a review again, no longer counts: the steps start over.
 */
export function reviewBarOf(item: QueueItem, record: WorkRecord | undefined, lastCommitAt?: number): BarStage[] | undefined {
  const prs = item.kind === 'prgroup' ? (item.children ?? []).filter((c) => c.kind === 'pr' || (c.kind === 'agent' && c.ref.number !== undefined)) : [item];
  const names: string[] = [...REVIEW_STEPS];
  names[1] = prs.length > 1 ? 'Check out all involved repos' : 'Check out the repo';
  const due = prs.some((p) => REVIEW_DUE.has(p.stateId));
  const rec = record && record.kind === 'agent' && record.agent === 'review' ? record : undefined;
  const all = (state: BarStage['state']): BarStage[] => names.map((name) => ({ name, state }));
  const at = (cur: number, state: BarStage['state']): BarStage[] => names.map((name, n) => ({ name, state: n < cur ? 'done' : n === cur ? state : 'todo' }));
  const step = Math.min(rec?.reviewStep ?? 0, names.length - 1);
  // A review that is running, or
  // asking the person, shows its own step, whatever state its pull requests are in
  if (rec && !rec.finished && rec.status === 'running') return at(step, 'current');
  if (rec && !rec.finished && rec.status === 'waiting' && rec.gate && rec.gate !== 'stopped') return at(step, 'waiting');
  if (due && rec && rec.status !== 'running' && (rec.responded || (lastCommitAt !== undefined && lastCommitAt > rec.updatedAt))) return all('todo');
  if (!due && (rec || prs.some((p) => p.stateId === 'reviewed' || p.stateId === 'ready-to-merge'))) return all('done');
  if (!rec) return undefined;
  if (rec.status === 'failed' || rec.gate === 'stopped') return at(step, 'failed');
  if (rec.status === 'running') return at(step, 'current');
  return at(names.length - 1, 'waiting');
}

/** The newest commit of the item's PRs that need a review (the PR itself, or the group's due rows). */
function dueCommitAt(i: FocusInput): number | undefined {
  const rows = i.item.kind === 'prgroup' ? (i.groupRows ?? []).filter((r) => !r.state || REVIEW_DUE.has(r.state.id)) : i.pr ? [i.pr] : [];
  const times = rows.map((r) => Date.parse(r.lastCommitAt ?? '')).filter(Number.isFinite);
  return times.length ? Math.max(...times) : undefined;
}

/**
 * The bar of a run. 2.5.0 (D3): grey (not reached this round), yellow (Needs you), blue (working), green (done), red (failed). A step behind the run is
 * green only if nothing in it is open (D4: open items draw yellow until confirmed): a failure returns the run to Development and the steps from there on read grey again, so a step is never left behind as "not done" (the 2.4.4
 * yellow step, and the amber "sent back", are gone). The step the run just went back from is red for one render (`WorkRecord.backFrom`).
 */
export function barOf(record: BarRecord | undefined): BarStage[] | undefined {
  return rawBarOf(inCurrentOrder(record));
}



function rawBarOf(record: BarRecord | undefined): BarStage[] | undefined {
  if (!record || record.kind === 'adhoc') return undefined;
  const names: string[] = record.steps?.length ? record.steps.map((s) => s.label) : [...PIPELINE_STAGES];
  const want = barKeyOf(record);
  const alt = want === 'docs' ? 'documentation' : want === 'documentation' ? 'docs' : want;
  const ids: string[] = record.steps?.length ? record.steps.map((s) => s.id) : [];
  const norm = names.map((n) => normStep(n));
  let at = ids.findIndex((k) => k === want || k === alt);
  if (at < 0) at = norm.findIndex((k) => k === want || k === alt);
  // . the Validation question is the end of Checks
  if (at < 0 && (want === 'validation' || want === 'hitl')) {
    for (const k of ['checks', 'self-review']) {
      const i = ids.findIndex((x) => x === k) >= 0 ? ids.findIndex((x) => x === k) : norm.findIndex((x) => x === k);
      if (i >= 0) {
        at = i;
        break;
      }
    }
  }
  // and a stage the bar does not know falls back to the stage the run recorded, never to the first step
  if (at < 0 && want !== normStep(record.stage)) {
    const st = normStep(record.stage);
    at = ids.findIndex((k) => k === st);
    if (at < 0) at = norm.findIndex((k) => k === st);
  }
  const idAt = (i: number): { id?: string } => {
    const id = ids[i] ?? STEP_IDS[norm[i]!];
    return id ? { id } : {};
  };
  if (at < 0) return names.map((name, i) => ({ name, ...idAt(i), state: i === 0 && record.status === 'running' ? 'current' : 'todo' }));
  // Blue is what works now, yellow what waits (on the person or another step). While a live action is checked, the run's step
  // waits (yellow) and Planning, the tech lead checking it, works (blue).
  const plan = record.liveCheck ? norm.findIndex((k, i) => (ids[i] ?? k) === 'planning') : -1;
  if (plan >= 0 && plan < at) {
    return names.map((name, i) => ({ name, ...idAt(i), state: i === plan ? 'current' : i === at ? 'waiting' : i < at ? 'done' : 'todo' }));
  }
  // A step behind the run with OPEN items is yellow (Needs you) until the person confirms it; never green.
  const open = new Set(openSteps(record, record.status === 'done' ? undefined : at).map((o) => o.id));
  const isOpen = (i: number): boolean => open.has(ids[i] ?? STEP_IDS[norm[i]!] ?? '');
  return names.map((name, i) => ({
    name,
    ...idAt(i),
    state: i < at ? (isOpen(i) ? 'waiting' : 'done') : i > at ? (record.backFrom && (ids[i] ?? STEP_IDS[norm[i]!]) === record.backFrom ? 'failed' : isOpen(i) ? 'waiting' : 'todo') : record.status === 'failed' ? 'failed' : record.status === 'waiting' ? 'waiting' : record.status === 'done' ? 'done' : 'current',
  }));
}

const STEP_IDS: Readonly<Record<string, RunStep['id']>> = { research: 'research', planning: 'planning', development: 'development', 'self-review': 'self-review', validation: 'validation', tests: 'tests', checks: 'checks', documentation: 'docs', docs: 'docs', 'commit-push': 'commit-push', pr: 'pr' };

const PHASE_PILL: Readonly<Record<PhaseStatus, string>> = { queued: 'Queued', running: 'Running', done: 'Done', failed: 'Failed', 'sent-back': 'Sent back', redone: 'Redone' };
const PHASE_TONE: Readonly<Record<PhaseStatus, Tone>> = { queued: 'grey', running: 'blue', done: 'green', failed: 'red', 'sent-back': 'yellow', redone: 'grey' };

/**
 * The one Progress component. A kind supplies its source (`progressSourceOf`): the chips it draws, each chip's state, and its rows by chip id;
 * `progressOf` is the one builder of the view (chips, counts, rows, trail). M4b (chat jobs) and M4c (PO) add a kind by adding a branch to `progressSourceOf`.
 * `all`: every chip is drawn (a review's five steps); else only the steps that reported phases, the current one and the one viewed (a run's).
 */
export interface ProgressSource {
  list: { id: string; label: string }[];
  states: BarStage['state'][];
  phasesOf: (id: string) => readonly StepPhase[];
  all: boolean;
}

/** A run's source: its steps (else the stage list) and the bar's states. */
function runSource(record: WorkRecord): ProgressSource | undefined {
  const bar = barOf(record);
  if (!bar) return undefined;
  // the bar's order (an older run redrawn in today's): the chips line up with it
  const steps = inCurrentOrder(record)!.steps;
  const list: { id: string; label: string }[] = steps?.length ? steps.map((s) => ({ id: s.id, label: s.label })) : PIPELINE_STAGES.map((l) => ({ id: STEP_IDS[normStep(l)] ?? normStep(l), label: l }));
  return { list, states: bar.map((b) => b.state), phasesOf: (id) => record.progress?.find((p) => p.step === id)?.phases ?? [], all: false };
}

/**
 * A review's source: the five REVIEW_STEPS. The rows are the review agent's J.O.B.S calls (`WorkLedger.noteReviewStep`), each stored on its step; their
 * state follows the review: earlier steps done, the step at work running (its last row), a stopped review's last row failed.
 */
function reviewSource(record: WorkRecord): ProgressSource {
  const last = REVIEW_STEPS.length - 1;
  const cur = Math.min(record.reviewStep ?? 0, last);
  const stopped = record.status === 'failed' || record.gate === 'stopped';
  const states: BarStage['state'][] = REVIEW_STEPS.map((_, n) => (record.responded || n < cur ? 'done' : n > cur ? 'todo' : stopped ? 'failed' : record.status === 'running' ? 'current' : 'waiting'));
  const phasesOf = (id: string): readonly StepPhase[] => {
    const n = REVIEW_STEPS.findIndex((_, k) => reviewStepId(k) === id);
    const rows = record.progress?.find((p) => p.step === id)?.phases ?? [];
    return rows.map((p, k): StepPhase => {
      const open = !record.responded && n === cur && k === rows.length - 1;
      return { ...p, status: open ? (stopped ? 'failed' : record.status === 'running' ? 'running' : 'done') : 'done' };
    });
  };
  return { list: REVIEW_STEPS.map((label, n) => ({ id: reviewStepId(n), label })), states, phasesOf, all: true };
}

/**
 * A chat job's source (Address comments, Fix pipelines): Checks, Commit, Push, Reply, all always drawn. The rows are J.O.B.S's own tool
 * calls (`WorkLedger.noteChatJobStep`), stored with their state; the chip the last call wrote on is the one at work, the ones before it are done.
 */
function chatJobSource(record: WorkRecord): ProgressSource {
  const cur = Math.max(0, CHAT_JOB_STEPS.findIndex((s) => s.id === record.chatStep));
  const rowsOf = (id: string): readonly StepPhase[] => record.progress?.find((p) => p.step === id)?.phases ?? [];
  const states: BarStage['state'][] = CHAT_JOB_STEPS.map((s, n) => {
    // A plan or an addressing that was never recorded (a job from before them) is not shown as done
    if (n < cur) return (s.id === 'plan' || s.id === 'address') && !rowsOf(chatStepId(s.id)).length ? 'todo' : 'done';
    if (n > cur) return 'todo';
    const rows = rowsOf(chatStepId(s.id));
    const last = rows.at(-1)?.status;
    // A failure not redone since (a check's lint, before its suites passed) keeps the chip failed
    return last === 'failed' || rows.some((p) => p.status === 'failed') ? 'failed' : last === 'running' || record.status === 'running' ? 'current' : 'done';
  });
  return { list: CHAT_JOB_STEPS.map((s) => ({ id: chatStepId(s.id), label: s.label })), states, phasesOf: rowsOf, all: true };
}

/** A refinement's source: its six stages, always drawn, in the states of its bar; the rows are its stage lines (`WorkLedger.refineStage`). */
function refineSource(record: WorkRecord): ProgressSource {
  const bar = refineBar(record.refine!, !!record.asks?.length);
  return { list: bar.map((b) => ({ id: b.id, label: b.name })), states: bar.map((b) => b.state), phasesOf: (id) => record.progress?.find((p) => p.step === id)?.phases ?? [], all: true };
}

const isChatJob = (record: WorkRecord | undefined): record is WorkRecord => record?.kind === 'agent' && (record.agent === 'address' || record.agent === 'fix' || record.agent === 'touchup');

/**
 * A chat job's bar is its own steps (Checks, Commit, Push,
 * Reply), in the same states as its Progress tab. It drew the Dev pipeline's stages instead, stuck at Research, while the job moved on.
 */
export function chatJobBarOf(record: WorkRecord): BarStage[] {
  const src = chatJobSource(record);
  return src.list.map((s, n) => ({ name: s.label, id: s.id, state: src.states[n]! }));
}

/** The per-kind source of the Progress tab; a kind with none has no tab. */
function progressSourceOf(record: WorkRecord): ProgressSource | undefined {
  if (record.kind === 'run') return runSource(record);
  if (record.kind === 'agent' && record.agent === 'review') return reviewSource(record);
  if (record.kind === 'agent' && record.refine) return refineSource(record);
  if (isChatJob(record)) return chatJobSource(record);
  return undefined;
}

/** The step's own phase that its parts belong to ("Write the change", "Write the unit and E2E tests", a chat job's "Address the approved items"). */
function parentOf(phases: readonly StepPhase[]): StepPhase | undefined {
  return phases.find((p) => !p.writer && /^(write|address$)/.test(p.id));
}

/**
 * The items of a step, as the person counts them. A phase whose work is split into parts is their header, not
 * an item of its own: its parts are.
 */
export function countOf(phases: readonly StepPhase[]): string {
  const parent = phases.some((p) => p.writer) ? parentOf(phases) : undefined;
  const items = phases.filter((p) => p !== parent);
  return `${items.filter((p) => p.status === 'done' || p.status === 'redone').length}/${items.length}`;
}

/** "1 file: src/app/components/ServiceUserForm.tsx" -> "ServiceUserForm.tsx"; three names at most, then "+n". */
function filesOfDetail(detail: string | undefined): string | undefined {
  const m = /^\d+ files?: (.+)$/.exec(detail?.trim().split(/\r?\n/)[0] ?? '');
  if (!m) return undefined;
  const names = m[1]!.split(/,\s*/).map((f) => f.trim().split('/').pop()!).filter(Boolean);
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ');
}

/** The Progress tab of a process: its source's chips (the current one selected unless `selected` names another), the rows of the selected chip, and the trail. */
export function progressOf(record: WorkRecord | undefined, selected?: string): ProgressView | undefined {
  // Caveat 4: Progress shows once a step has reported its phases; a kind with no source, or no rows yet, has nothing to show there.
  if (!record || !record.progress?.some((p) => p.phases.length > 0)) return undefined;
  const src = progressSourceOf(record);
  if (!src) return undefined;
  const { list, states: bar, phasesOf } = src;
  let cur = bar.findIndex((b) => b === 'current' || b === 'waiting' || b === 'failed');
  if (cur < 0) cur = bar.findIndex((b) => b === 'todo') < 0 ? list.length - 1 : 0;
  const chosen = list.some((s) => s.id === selected) ? (selected as string) : list[cur]!.id;
  // A chip for each step that has reported phases, the one the process is at and the one being viewed (the design shows the steps that have something to show).
  // Every step the run has passed has its chip, green when done
  const steps: ProgressChip[] = list.flatMap((s, n) => (src.all || phasesOf(s.id).length || n <= cur || s.id === chosen ? [{ s, n }] : [])).map(({ s, n }) => {
    const ph = phasesOf(s.id);
    const b = bar[n];
    return {
      id: s.id,
      label: s.label,
      ...(ph.length ? { count: countOf(ph) } : {}),
      selected: s.id === chosen,
      current: n === cur,
      tone: b === 'waiting' ? 'yellow' : b === 'failed' ? 'red' : b === 'current' ? 'blue' : b === 'done' ? 'green' : 'grey',
    };
  });
  const listed = phasesOf(chosen);
  const parts = listed.filter((p) => p.writer);
  const shortRepo = (r: string): string => r.split('/').filter(Boolean).pop() ?? r;
  const rowOf = (p: StepPhase): ProgressRow => ({
    label: p.label,
    ...(p.writer ? { part: { n: parts.indexOf(p) + 1, of: parts.length } } : {}),
    ...(p.repo && shortRepo(p.repo) !== p.repo ? { repoFull: p.repo } : {}),
    status: p.status,
    pill: p.status === 'sent-back' && p.round ? `Sent back · round ${p.round}` : PHASE_PILL[p.status],
    detail: [p.repo, p.writer, p.detail].filter(Boolean).join(' · '),
    // The repository's own name (the host and owner are in its tooltip); a team part's writer role says nothing the row does not
    ...(p.repo || (p.writer && p.writer !== 'dev') ? { meta: [p.repo ? shortRepo(p.repo) : '', p.writer && p.writer !== 'dev' ? p.writer : ''].filter(Boolean).join(' · ') } : {}),
    ...(p.detail ? { text: p.detail } : {}),
    tone: PHASE_TONE[p.status],
  });
  // The parts sit inside the step's own phase, one line
  // each (number, files, goal), the repository named once when they share it
  const parent = parts.length ? parentOf(listed) : undefined;
  const repos = new Set(parts.map((p) => p.repo ?? ''));
  const shared = repos.size === 1 ? [...repos][0] : undefined;
  const partRow = (p: StepPhase): ProgressRow => {
    const r = rowOf(p);
    const files = filesOfDetail(p.detail);
    const { meta: _meta, repoFull: _full, ...rest } = r;
    // after its file line, what the part said (a chat job's item: what was done)
    const said = files ? p.detail!.trim().split(/\r?\n/).slice(1).join('\n').trim() : p.detail;
    return { ...rest, ...(files ? { files } : {}), ...(!shared && r.meta ? { meta: r.meta } : {}), text: said || undefined };
  };
  const phases: ProgressRow[] = [];
  for (const p of listed) {
    if (p.writer && parent) continue;
    if (p === parent) {
      const row = rowOf(p);
      // its parts name their files: the header keeps only what it says beyond the file list
      const said = p.detail?.replace(/^\d+ files?: [^\n]*?\.(\s+|$)/, '').trim();
      const { text: _text, ...head } = row;
      phases.push({ ...head, detail: said ?? '', ...(said ? { text: said } : {}), ...(shared ? { meta: shortRepo(shared), ...(shortRepo(shared) !== shared ? { repoFull: shared } : {}) } : {}), parts: parts.map(partRow) });
      continue;
    }
    phases.push(rowOf(p));
  }
  const { trail, health } = flowOf(record.trail ?? [], list.map((s) => s.label), record.status);
  const at = list.findIndex((x) => x.id === chosen);
  const earlier = record.progress?.find((p) => p.step === chosen)?.earlier === true;
  const note = phases.length
    ? earlier
      ? 'From an earlier run of this ticket: this run did not redo the step.'
      : undefined
    : bar[at] === 'done'
      ? 'Done. Its details could not be retrieved: it ran before this run started (a resume or a rewind), and its phases were not kept.'
      : undefined;
  return { trail, ...(health ? { health } : {}), steps, selected: chosen, phases, ...(note ? { note } : {}) };
}

/** A back-and-forth this many rounds long, with no step past it, is a loop to look at. */
const LOOPING_ROUNDS = 3;

/**
 * The run's moves as ONE flow. Each step it reached is a
 * chip in order (green passed, blue at work, yellow waiting for you, red stopped); a step reached by going back has a back arrow and is yellow; a run of
 * back-and-forth between two steps is one "A ⇄ B ×n" chip; a restart is a grey marker. Above it, one line: progressing, regressing (back behind the furthest step
 * reached), looping, waiting for you, stopped or done, counted from the last restart. `order`: the step labels in pipeline order.
 */
export function flowOf(moves: readonly TrailMove[], order: readonly string[], status: WorkRecord['status']): { trail: TrailChip[]; health?: FlowHealth } {
  if (!moves.length) return { trail: [] };
  type Visit = { step: string; back: boolean; at: number; restart?: boolean };
  const visits: Visit[] = [{ step: moves[0]!.from, back: false, at: moves[0]!.at }];
  for (const m of moves) visits.push(m.restart ? { step: m.to, back: false, at: m.at, restart: true } : { step: m.to, back: m.back, at: m.at });
  // Each step is ONE chip in pipeline order; a step run again counts its
  // rounds (×n) instead of adding chips, the steps behind the current one that will run again are grey, and a restart is said on its step's hover
  const rank0 = (s: string): number => {
    const r = order.indexOf(s);
    return r < 0 ? Number.MAX_SAFE_INTEGER : r;
  };
  const chips: { step: string; rounds: number; first: number; last: number; restarts: number[]; seq: number }[] = [];
  let cur = '';
  visits.forEach((v, n) => {
    const c = chips.find((x) => x.step === v.step);
    if (c) {
      c.rounds++;
      c.last = v.at;
      if (v.restart) c.restarts.push(v.at);
    } else chips.push({ step: v.step, rounds: 1, first: v.at, last: v.at, restarts: v.restart ? [v.at] : [], seq: n });
    cur = v.step;
  });
  chips.sort((a, b) => rank0(a.step) - rank0(b.step) || a.seq - b.seq);
  const at0 = chips.findIndex((c) => c.step === cur);
  const trail: TrailChip[] = chips.map((c, n) => {
    const when = c.rounds > 1 ? `${c.rounds} rounds, ${clock(c.first)} to ${clock(c.last)}` : clock(c.first);
    const again = c.restarts.length ? `; started again here at ${c.restarts.map(clock).join(', ')}` : '';
    const ahead = n > at0 ? '; it ran before and runs again once the steps before it pass' : '';
    return { label: c.rounds > 1 ? `${c.step} ×${c.rounds}` : c.step, tone: n > at0 ? 'grey' : c.rounds >= LOOPING_ROUNDS + 1 ? 'yellow' : 'green', title: `${when}${again}${ahead}` };
  });
  const lastChip = trail[at0]!;
  lastChip.tone = status === 'running' ? 'blue' : status === 'waiting' ? 'yellow' : status === 'failed' ? 'red' : 'green';
  // the health, from the last restart on
  const since = visits.slice(Math.max(0, visits.map((v) => v.restart === true).lastIndexOf(true)));
  const rank = (s: string): number => order.indexOf(s);
  const at = since[since.length - 1]!.step;
  const furthest = since.reduce((best, v) => (rank(v.step) > rank(best) ? v.step : best), since[0]!.step);
  const backs = since.filter((v) => v.back);
  let tail = 0;
  for (let k = since.length - 1; k >= 2 && since[k]!.step === since[k - 2]!.step && since[k]!.step !== since[k - 1]!.step; k--) if (since[k]!.back || since[k - 1]!.back) tail++;
  const loopRounds = Math.ceil(tail / 2);
  const stepOf = rank(at) >= 0 ? ` (step ${rank(at) + 1} of ${order.length})` : '';
  const health: FlowHealth =
    status === 'failed'
      ? { text: `Stopped at ${at}`, tone: 'red' }
      : status === 'done'
        ? { text: `Done${backs.length ? `, after ${backs.length} move(s) back` : ''}`, tone: 'green' }
        : loopRounds >= LOOPING_ROUNDS
          ? { text: `Looping: ${since[since.length - 2]!.step} ⇄ ${at} ${loopRounds} times. J.O.B.S stops and asks you if it does not settle`, tone: 'red' }
          : status === 'waiting'
            ? { text: `Waiting for you at ${at}${rank(at) < rank(furthest) ? ` (it had reached ${furthest})` : ''}`, tone: 'yellow' }
            : tail > 0 && rank(at) < rank(since[since.length - 2]!.step)
              ? { text: `Reworking: back at ${at} for ${since[since.length - 2]!.step} (round ${loopRounds || 1})${rank(furthest) > rank(since[since.length - 2]!.step) ? `; it had reached ${furthest}` : ''}`, tone: 'yellow' }
            : rank(at) < rank(furthest)
              ? { text: `Regressing: back at ${at} after reaching ${furthest} (${backs.length} move(s) back since ${clock(backs[0]?.at ?? since[0]!.at)})`, tone: 'yellow' }
              : { text: `Progressing: at ${at}${stepOf}${backs.length ? `, ${backs.length} move(s) back on the way` : ''}`, tone: 'green' };
  return { trail, health };
}

function storyBlock(s: TicketStory): StoryBlock {
  const tag = s.criteria.tag;
  const trust = tag?.trust ?? 'ticket';
  return {
    summary: s.summary,
    type: s.type,
    status: s.status,
    reporter: s.reporter,
    description: s.description,
    ...(s.url ? { url: s.url } : {}),
    criteriaHeadline: s.criteria.headline,
    ...(s.criteria.caution ? { criteriaCaution: s.criteria.caution } : {}),
    criteria: s.criteria.rows.map((r) => ({ text: r.text, chip: tag?.label ?? '', ...(r.done !== undefined ? { done: r.done } : {}), trust })),
    criteriaActions: [...(s.criteria.actions.propose ? [{ id: 'propose-criteria', label: 'Propose criteria' }] : []), ...(s.criteria.actions.needsConfirmation ? [{ id: 'confirm-criteria', label: 'Confirm these criteria' }] : [])],
    hints: s.beforeYouStart,
  };
}

function doubleCheckBlock(d: DoubleCheckResult): DoubleCheckBlock {
  const questions = d.findings.map((f) => f.text);
  return {
    label: d.summary.label,
    large: d.summary.weight === 'large',
    tone: d.summary.tone === 'warn' ? 'yellow' : 'green',
    questions,
    areas: d.preview.areas,
    files: d.preview.files,
    testPlan: d.testPlan.map((t) => t.line),
    ...(d.degraded ? { degraded: d.degraded } : {}),
    ...(d.fromCache ? { fromCache: true } : {}),
    canPostQuestions: questions.length > 0 && d.questionsComment.trim() !== '',
  };
}

const MARK_BY: Readonly<Record<MarkBy, string>> = { checker: 'Checker', reviewer: 'Reviewer', you: 'You', proof: 'Verified' };
/** Whose proof, said plainly: J.O.B.S's code, an AI (with evidence J.O.B.S checked), or a person. */
const PROOF_CHIP: Readonly<Record<CriterionProof['by'], string>> = { jobs: 'Proven by J.O.B.S', ai: 'AI-verified', person: 'Human-verified' };
const markLabel = (m: CriterionMark): string => (m.by === 'proof' && m.proof ? PROOF_CHIP[m.proof.by] : MARK_BY[m.by]);

function criteriaTab(s: TicketStory | undefined, dc: DoubleCheckResult | undefined, marks?: readonly (CriterionMark | undefined)[], checklist = false): TabBody {
  if (!s) return { rows: [], empty: 'The criteria load with the ticket.' };
  const c = s.criteria;
  const rows: TabRow[] = c.rows.map((r, idx) => {
    const m = marks?.[idx];
    // A mark (yours or an agent's) beats the ticket's own checklist tick; with neither the box is empty.
    const state: MarkState | 'none' = m ? m.state : r.done === true ? 'met' : r.done === false ? 'not' : 'none';
    return {
    text: r.text,
    chip: checklist && m ? markLabel(m) : (c.tag?.label ?? ''),
    ...(checklist ? { check: { idx, state, ...(m ? { by: m.by } : {}), ...(m?.note ? { note: m.note } : {}) } } : {}),
    ...(state !== 'none' ? { tone: state === 'met' ? 'green' : state === 'partial' ? 'yellow' : checklist ? 'red' : 'grey' } : {}),
    ...(r.testLine || r.untestable || r.questions.length
      ? { sub: [m?.note ? `${markLabel(m)}: ${m.note}` : '', r.testLine ? `Test: ${r.testLine}` : '', r.untestable ? `Hard to test: ${r.untestable}` : '', ...r.questions.map((q) => `Question: ${q}`)].filter(Boolean).join('  ·  ') }
      : m?.note ? { sub: `${markLabel(m)}: ${m.note}` } : {}),
    };
  });
  for (const q of c.generalQuestions) rows.push({ text: q, chip: 'Question', tone: 'yellow' });
  void dc;
  return {
    rows,
    empty: 'No acceptance criteria are written on this ticket.',
    note: [c.headline, c.caution].filter(Boolean).join('. '),
    // Proposed (AI) or code-inferred criteria are not the ticket's own: the checker uses them only once the person confirms them here.
    actions: [...(c.actions.propose ? [{ id: 'propose-criteria', label: 'Propose criteria' }] : []), ...(c.actions.needsConfirmation ? [{ id: 'confirm-criteria', label: 'Confirm these criteria' }] : [])],
  };
}

const clock = (at: number): string => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const ago = (now: number, at: number): string => {
  const m = Math.max(0, Math.round((now - at) / 60000));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};

/** one event of a ticket group's timeline: when (absent: now) and what. */
export interface TimelineEvent {
  at?: number;
  text: string;
  tone?: Tone;
  /** The whole text behind the line (an ITSM comment or work note), for the hover. */
  full?: string;
}

/** A ledger log line ("14:05 [jobs-x] text") as an event: its clock time on the day of `ref` (the record's last change). */
export function logEvent(line: string, ref: number): TimelineEvent {
  const plain = line.replace(/^\[jobs-[a-z]+\]\s*/, '');
  const m = /^(\d{1,2}):(\d{2})\s+(.*)$/.exec(plain);
  // The row is clipped, the hover keeps the whole line
  const said = (t: string): TimelineEvent => {
    const whole = t.replace(/^\[jobs-[a-z]+\]\s*/, '');
    const text = clipText(whole, 160);
    return { text, ...(text !== whole ? { full: whole } : {}) };
  };
  if (!m) return { at: ref, ...said(plain) };
  const d = new Date(ref);
  d.setHours(Number(m[1]), Number(m[2]), 0, 0);
  return { at: d.getTime(), ...said(m[3]!) };
}

/** "14:05" today, "21 Oct" on an earlier day. */
function stampOf(at: number, now: number): string {
  const d = new Date(at);
  const n = new Date(now);
  if (d.toDateString() === n.toDateString()) return clock(at);
  return `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })}`;
}

/** A branch's commits, newest first. */
function branchActivity(i: FocusInput): TabBody {
  const rows: TabRow[] = (i.branchView?.commits ?? []).map((c) => ({ t: c.at ? stampOf(Date.parse(c.at), i.now) : '', text: `${c.message}`, sub: [c.sha, c.author].filter(Boolean).join(' · ') }));
  return { rows, empty: 'Its commits are read with the next refresh.' };
}

/** A log line that starts the run again elsewhere (a rewind, a re-plan, a move back): where a "Rewound" group ends. */
const REWIND_LINE = /^(?:\d{1,2}:\d{2}\s+)?(?:\[jobs-[a-z]+\]\s*)?(?:rewind: back to ([\w-]+)|replan: \S+ sent back to ([\w &-]+?)(?: from| \(|:|$)|moved: .+? to ([\w &-]+?) \(back\))/;

/** The log split at each rewind: the lines since the last one, and each earlier stretch with what it was rewound to. Pure. */
export function logSegments(lines: readonly string[]): { current: string[]; earlier: { label: string; lines: string[] }[] } {
  const earlier: { label: string; lines: string[] }[] = [];
  let cur: string[] = [];
  for (const l of lines) {
    const m = REWIND_LINE.exec(l);
    if (m && cur.length) {
      earlier.push({ label: `Rewound to ${(m[1] ?? m[2] ?? m[3] ?? 'an earlier step').replace(/^docs$/, 'Documentation')}`, lines: cur });
      cur = [];
    }
    cur.push(l);
  }
  return { current: cur, earlier };
}

/** A line's tag and tone from what it says. */
export function logTag(text: string): { chip?: string; tone?: Tone } {
  if (/^(?:rewind|replan|resume):|\(back\)$|^replaced\b/.test(text)) return { chip: 'Rewound', tone: 'yellow' };
  if (/waits for the machine|waits? its turn|queued behind/i.test(text)) return { chip: 'Queued', tone: 'blue' };
  if (/\b(failed|refused|stopped|could not|not verified|rejected|declined|blocking)\b|exited with code [1-9]/i.test(text)) return { chip: 'Failed', tone: 'red' };
  if (/^step \w|^conductor: \S+ starts|\bruns? (?:now|again)\b|running/i.test(text)) return { chip: 'Running', tone: 'blue' };
  if (/\bdone\b|\bpassed\b|\bpushed\b|\bopened\b|\bcommitted\b|\bdelivered\b|\bapproved\b|no new error/i.test(text)) return { chip: 'Done', tone: 'green' };
  if (/needs you|waiting for you|asks? you/i.test(text)) return { chip: 'Needs you', tone: 'yellow' };
  return {};
}

const tagged = (e: TimelineEvent & { chip?: string }): TimelineEvent & { chip?: string } => (e.chip || e.tone ? e : { ...e, ...logTag(e.text) });

function activityTab(i: FocusInput): TabBody {
  if (i.item.kind === 'branch') return branchActivity(i);
  // One column: every row is "time, text", the most recent at the top (2026-10-22). A line with no time of its own takes the moment the item last changed (or now).
  const when = i.record?.updatedAt ?? i.now;
  const ev: (TimelineEvent & { chip?: string })[] = [];
  for (const m of (i.prMilestones ?? []).filter((x) => x.state !== 'pending')) ev.push({ at: i.now, text: m.note ? `${m.label}: ${m.note}` : m.label, tone: m.state === 'failed' ? 'red' : m.state === 'done' ? 'green' : m.state === 'running' ? 'blue' : 'grey' });
  for (const m of (i.handoff?.milestones ?? []).slice(-12)) ev.push({ at: m.at, text: m.note ? `${m.name}: ${m.note}` : m.name });
  if (i.handoff?.report) ev.push({ at: when, text: `Handoff ${i.handoff.status}: ${clipText(i.handoff.report, 300)}`, full: `Handoff ${i.handoff.status}: ${i.handoff.report}` });
  // The whole log, each line tagged by what it says; what happened
  // before each rewind is its own collapsible "Rewound" group
  const segs = logSegments((i.record?.log ?? '').split('\n').filter(Boolean));
  for (const l of segs.current.slice(-200)) ev.push(tagged(logEvent(l, when)));
  for (const d of (i.record?.decisions ?? []).slice(-6)) ev.push({ at: when, text: d, chip: 'Decision' });
  if (i.pr && i.pr.changed.length) ev.push({ at: i.now, text: `Changed since you looked: ${i.pr.changed.join(', ')}`, tone: 'yellow' });
  if (i.pr && i.pr.attention.length) for (const a of i.pr.attention) ev.push({ at: i.now, text: a, tone: 'yellow' });
  // a ticket's group shows the timeline of all its pull requests (opened, commits, your reviews, drafts, posts) with the review's own.
  for (const g of i.groupTimeline ?? []) ev.push({ ...g, at: g.at ?? i.now });
  for (const sp of i.spent ?? []) ev.push({ at: sp.at, text: sp.text, chip: 'Spend' });
  if (i.build) ev.push({ at: i.build.at, text: i.build.text, chip: 'Build' });
  // An ITSM item's own lines (what changed on the ticket, what you did) and its journal.
  for (const g of i.itsm?.activity ?? []) ev.push({ ...g, at: g.at ?? i.now });
  const rows: TabRow[] = ev
    .map((e, n) => ({ e, n }))
    .sort((a, b) => (b.e.at ?? i.now) - (a.e.at ?? i.now) || b.n - a.n)
    .map(({ e }) => ({ t: stampOf(e.at ?? i.now, i.now), text: e.text, ...(e.tone ? { tone: e.tone } : {}), ...(e.chip ? { chip: e.chip } : {}), ...(e.full ? { full: e.full } : e.text.length > LONG_ROW ? { full: e.text } : {}) }));
  const groups: TabGroup[] = segs.earlier
    .map((g, n) => {
      const evs = g.lines.map((l) => tagged(logEvent(l, when)));
      const at = evs[evs.length - 1]?.at ?? when;
      return {
        id: `rewound:${n}`,
        title: `${g.label} · ${stampOf(at, i.now)}`,
        sub: `${evs.length} line${evs.length === 1 ? '' : 's'} before it${evs.some((e) => e.tone === 'red') ? `, ${evs.filter((e) => e.tone === 'red').length} failed` : ''}`,
        chip: 'Rewound',
        tone: 'yellow' as Tone,
        rows: evs.reverse().map((e) => ({ t: stampOf(e.at ?? i.now, i.now), text: e.text, ...(e.tone ? { tone: e.tone } : {}), ...(e.chip ? { chip: e.chip } : {}), ...(e.full ? { full: e.full } : e.text.length > LONG_ROW ? { full: e.text } : {}) })),
      };
    })
    .reverse();
  const journal: FocusAction[] = i.journals ? [{ id: 'journal-open', label: 'Open the full run record', title: `Every step, command (exit code, time, output), tool call and question of the latest run, from its journal (${i.journals} run${i.journals === 1 ? '' : 's'} recorded), with its integrity check` }] : [];
  return { rows, ...(groups.length ? { groups } : {}), empty: 'Nothing has happened on this item yet.', ...(journal.length ? { actions: journal } : {}) };
}

/** An Activity line longer than this shows whole on hover. */
const LONG_ROW = 110;

/** B2b: the Activity rows of an ITSM item (its log and journal) for the card a bare ITSM ticket has instead of tabs. */
function itsmRows(i: FocusInput): TabRow[] {
  const lines: { at: number; n: number; row: TabRow }[] = [];
  (i.itsm?.activity ?? []).forEach((e, n) => lines.push({ at: e.at ?? i.now, n, row: { t: stampOf(e.at ?? i.now, i.now), text: e.text, ...(e.tone ? { tone: e.tone } : {}), ...(e.full ? { full: e.full } : {}) } }));
  // B4 M5(f): what the ticket spent when it was resolved: ONE Activity line (local only, never sent to ServiceNow), the same chip as a Jira ticket's.
  (i.spent ?? []).forEach((sp, n) => lines.push({ at: sp.at, n: 1000 + n, row: { t: stampOf(sp.at, i.now), text: sp.text, chip: 'Spend' } }));
  return lines.sort((a, b) => b.at - a.at || a.n - b.n).map((l) => l.row);
}

function testsTab(i: FocusInput): TabBody {
  const rows: TabRow[] = [];
  // only passing and not passing checks (and those still running); skipped and neutral ones are left out.
  if (i.prStatus) for (const c of i.prStatus.checks.filter((k) => isShownCheck(k.conclusion))) rows.push({ text: c.name, chip: c.conclusion ?? ((c as { expected?: boolean }).expected ? 'waiting to start' : 'running'), tone: checkTone(c.conclusion) });
  else if (i.pr) {
    for (const f of i.pr.failingChecks) rows.push({ text: f, chip: 'failing', tone: 'red' });
    if (i.pr.failingChecks.length === 0) rows.push({ text: i.pr.ci === 'passing' ? 'All checks pass' : i.pr.ci === 'pending' ? 'Checks are still running or waiting to start' : i.pr.ci === 'none' ? 'No checks are configured' : 'Checks failed', tone: i.pr.ci === 'passing' ? 'green' : i.pr.ci === 'pending' ? 'blue' : i.pr.ci === 'failing' ? 'red' : 'grey' });
  }
  // Any Activity line with "check" in it was listed here (a chat job's "the worktree is guarded", a
  // stale "the failing pipelines go to Dev"). Only the results of the suites and checks J.O.B.S ran itself, in their own group, tagged by outcome.
  const when = i.record?.updatedAt ?? i.now;
  const local = (i.record?.log ?? '').split('\n').filter((l) => LOCAL_RESULT.test(l)).slice(-12).map((l) => tagged(logEvent(l, when))).reverse();
  const plan = i.doubleCheck?.testPlan ?? [];
  for (const t of plan) rows.push({ text: t.line, chip: 'Planned' });
  const groups: TabGroup[] = local.length
    ? [{ id: 'tests:local', title: 'Run here by J.O.B.S', sub: `${local.length} result${local.length === 1 ? '' : 's'}${local.some((e) => e.tone === 'red') ? `, ${local.filter((e) => e.tone === 'red').length} failed` : ''}`, rows: local.map((e) => ({ t: stampOf(e.at ?? i.now, i.now), text: e.text, ...(e.tone ? { tone: e.tone } : {}), ...(e.chip ? { chip: e.chip } : {}) })) }]
    : [];
  return { rows, ...(groups.length ? { groups } : {}), empty: 'No test results yet.' };
}

/** An Activity line that is a result of a suite or check J.O.B.S ran here (its pipeline's Tests and Checks steps). */
const LOCAL_RESULT = /\[jobs-devagent\] (?:phase (?:tests|checks): .*\b(?:done|failed|passed)\b|checks?: .*\b(?:passed|failed|could not run|errors?)\b)/i;

function prTab(i: FocusInput): TabBody {
  const pr = i.pr;
  if (i.item.kind === 'branch' && i.item.branch) {
    const b = i.item.branch;
    return { rows: [{ text: b.name, chip: 'No pull request yet', tone: 'blue', sub: [b.repo.split('/').slice(-2).join('/'), b.author ? `last commit by ${b.author}` : ''].filter(Boolean).join(' · ') }], empty: '', note: 'This branch has no pull request yet.' };
  }
  if (!pr && i.branches?.length) {
    const repos = new Set(i.branches.map((b) => b.repo)).size;
    return {
      rows: i.branches.map((b) => ({ text: b.branch, chip: 'No pull request yet', tone: 'blue' as Tone, sub: [b.repo.replace(/^[^/]+\/(?=[^/]+\/[^/]+$)/, ''), b.author ? `last commit by ${b.author}` : ''].filter(Boolean).join(' · ') })),
      empty: '',
      note: `No pull request yet. ${i.branches.length} branch${i.branches.length === 1 ? '' : 'es'} with changes name${i.branches.length === 1 ? 's' : ''} this ticket${repos > 1 ? `, in ${repos} repositories` : ''}: the ticket is picked up.`,
    };
  }
  if (!pr) return { rows: [], empty: i.story ? 'No pull request names this ticket yet.' : 'This item has no pull request.' };
  const head: TabRow = { text: `#${pr.number} ${pr.title}`, sub: `${pr.repo} · ${pr.author} · ${pr.ageDays} d`, tone: 'grey' };
  // A pull request that can be
  // merged from here lists every merge condition, each with the button that clears it, and the Merge button under them
  if (i.merge) {
    const merged = !['idle', 'checking', 'merging'].includes(i.merge.phase);
    return { rows: merged ? [head] : [head, ...mergeRows(i, i.merge)], empty: '', merge: i.merge };
  }
  return { rows: [head, ...mergeConditions(pr, i.prStatus)], empty: '' };
}

/** The Merge panel's conditions as Pull request rows: green when it holds, blue while under way, red when it blocks, with the button that clears it. */
function mergeRows(i: FocusInput, v: MergeView): TabRow[] {
  const pr = i.pr!;
  const own = ownPr(i) || pr.mine;
  const data = { data: updateRef(pr.repo, pr.number, pr.headSha) };
  const status = (pr.mergeStatus ?? pr.merge).toLowerCase();
  const behind = (i.prStatus?.behindBy ?? pr.behindBy ?? 0) > 0 || status === 'behind';
  const conflicts = pr.merge === 'conflicts' || status === 'dirty' || status === 'conflicts' || pr.mergeable === false;
  return v.checks.map((c): TabRow => {
    const row: TabRow = c.ok ? { text: c.text, tone: 'green' } : c.pending ? { text: c.text, tone: 'blue', chip: 'Running' } : { text: c.text, tone: 'red', chip: BLOCKS };
    if (c.ok || !own) return row;
    if (c.id === 'branch' && behind && !conflicts) return { ...row, action: { id: 'pr-update-main', label: 'Update with main', primary: true, ...data, title: 'GitHub merges the base branch into this branch (a merge commit, never a rebase or a force push). If it cannot because of conflicts, an agent resolves them in the Dev chat.' } };
    if (c.id === 'conflicts' && conflicts) return { ...row, action: { id: 'pr-resolve-conflicts', label: 'Resolve the conflicts', primary: true, ...data, title: 'After you confirm, an agent merges the base into the branch in its own worktree, resolves each conflict keeping both sides, runs the checks and pushes the merge. A real decision between the two sides is asked.' } };
    return row;
  });
}

const BLOCKS = 'Blocks the merge';

/**
 * one row per merge condition (checks, review, merge), never a state and then its blocker again: green when it passes, red when it
 * blocks the merge, grey when nothing decided it yet. The live status, once read, wins over the listing. A merge blocked only by the
 * conditions above has no row of its own.
 */
export function mergeConditions(pr: PrRow, status?: PrStatus): TabRow[] {
  const ci = status?.ci ?? pr.ci;
  const merge = status?.merge ?? pr.merge;
  const blockers = status?.blockers;
  const failing = status ? status.checks.filter((c) => c.conclusion !== null && !['success', 'neutral', 'skipped'].includes(c.conclusion)).map((c) => c.name) : pr.failingChecks;
  const red = (text: string): TabRow => ({ text, chip: BLOCKS, tone: 'red' });
  const checks: TabRow =
    ci === 'passing' ? { text: 'Checks: passing', tone: 'green' }
    : ci === 'failing' ? red(`Checks: failing${failing.length ? ` (${failing.join(', ')})` : ''}`)
    : ci === 'pending' ? { text: 'Checks: still running', tone: 'grey' }
    : { text: 'Checks: none', tone: 'grey' };
  const waiting = pr.pendingReviewers.length ? `waiting for ${pr.pendingReviewers.join(', ')}` : 'no approving review yet';
  // Without a review the merge is blocked: the live status says so; the listing alone leaves it grey (untouched).
  const review: TabRow =
    pr.review === 'approved' ? { text: 'Review: approved', tone: 'green' }
    : pr.review === 'changes_requested' ? red(`Review: changes requested${pr.pendingReviewers.length ? `; ${waiting}` : ''}`)
    : blockers?.some((b) => /no approving review|waiting for review/.test(b)) ? red(`Review: ${waiting}`)
    : { text: `Review: ${waiting}`, tone: 'grey' };
  const draft = pr.draft || blockers?.includes('it is a draft');
  const aboveBlocks = ci !== 'passing' && ci !== 'none' ? true : pr.review !== 'approved';
  const mergeRow: TabRow | undefined =
    draft ? undefined
    : merge === 'clean' ? { text: 'Merge: up to date, no conflicts', tone: 'green' }
    : merge === 'conflicts' ? red('Merge: conflicts with the base branch')
    : merge === 'behind' ? red('Merge: the branch is behind its base')
    : merge === 'blocked' ? (aboveBlocks || (blockers && blockers.length && !blockers.includes('branch protection blocks the merge')) ? undefined : red('Merge: branch protection blocks it'))
    : { text: 'Merge: not known yet', tone: 'grey' };
  return mergeRow ? [checks, review, mergeRow] : [checks, review];
}

function diffTab(i: FocusInput): TabBody {
  if (i.diffFiles && i.diffFiles.length > 0) {
    const several = new Set(i.diffFiles.map((f) => f.pr)).size > 1;
    // While one change opens, its row spins and every other is disabled
    const opening = i.diffOpening;
    const rowOf = (f: (typeof i.diffFiles)[number]): TabRow => {
      const data = `${f.pr}|${f.path}`;
      return { text: f.path, file: { added: f.added, removed: f.removed, data, ...(opening?.key === data ? { busy: true } : opening ? { disabled: true } : {}) } };
    };
    const groups: TabGroup[] | undefined = several
      ? [...new Set(i.diffFiles.map((f) => f.pr))].map((pr) => {
          const files = i.diffFiles!.filter((f) => f.pr === pr);
          const repo = files[0]!.repo;
          const n = pr.slice(pr.lastIndexOf('#') + 1);
          const row = (i.groupRows ?? []).find((r) => `${r.repo}#${r.number}` === pr);
          return {
            id: `diff:${pr}`,
            title: `${repo.split('/').slice(-2).join('/')}${/^\d+$/.test(n) ? `#${n}` : ` · ${n}`}`,
            ...(row ? { sub: row.title } : {}),
            added: files.reduce((a, f) => a + f.added, 0),
            removed: files.reduce((a, f) => a + f.removed, 0),
            rows: files.map(rowOf),
          };
        })
      : undefined;
    const rows: TabRow[] = several ? [] : i.diffFiles.map(rowOf);
    const added = i.diffFiles.reduce((n, f) => n + f.added, 0);
    const removed = i.diffFiles.reduce((n, f) => n + f.removed, 0);
    return {
      rows,
      ...(groups ? { groups } : {}),
      empty: '',
      note: `${i.diffFiles.length} file${i.diffFiles.length === 1 ? '' : 's'} changed, +${added} -${removed}${several ? ` in ${new Set(i.diffFiles.map((f) => f.pr)).size} pull requests` : ''}. ${several ? 'Open a pull request to list its files; click' : 'Click'} a file to see its changes.`,
      ...(i.pr ? { actions: [{ id: 'open-diff', label: opening?.key.endsWith('|*') ? 'Opening the full diff…' : 'Open the full diff', ...(opening?.key.endsWith('|*') ? { busy: true } : opening ? { disabled: true } : {}) }] } : {}),
      ...(opening ? { busy: opening.text } : {}),
    };
  }
  if (i.diffLoading) return { rows: [], empty: '', busy: 'Reading the changed files' };
  const rows: TabRow[] = (i.diffLines ?? []).map((l) => ({ text: l }));
  if (i.record?.branch) rows.unshift({ text: `Branch ${i.record.branch}`, chip: 'Branch' });
  const fullBusy = i.diffOpening?.key.endsWith('|*') === true;
  const actions: FocusAction[] = i.pr ? [{ id: 'open-diff', label: fullBusy ? 'Opening the full diff…' : 'Open the full diff', primary: true, ...(fullBusy ? { busy: true } : {}) }] : [{ id: 'open-scm', label: 'Open Source Control' }];
  return { rows, empty: i.pr ? 'Press "Open the full diff" to read it in an editor.' : 'No changes are recorded for this item.', actions, ...(i.diffOpening ? { busy: i.diffOpening.text } : {}) };
}

const VALIDATION_NEXT = 'Tick each criterion you checked: the tests ticked the ones they proved. Next: the docs, then Commit & Push; nothing is committed before you approve it.';

/** The gate's step id, from the ledger's gate (a step id, or the generic 'decision'/'hitl') or else the stage the run is at. */
const GATE_STEP: Readonly<Record<string, string>> = {
  planning: 'planning',
  validation: 'validation',
  hitl: 'validation',
  'commit-push': 'commit-push',
  'commit-and-push': 'commit-push',
  'git-commit': 'git-commit',
  commit: 'git-commit',
  push: 'push',
  pr: 'pr',
  'pull-request': 'pr',
  docs: 'docs',
  'docs-commit': 'docs',
  repo: 'repo',
  live: 'live',
  tests: 'tests',
  'self-review': 'self-review',
  'steps-open': 'steps-open',
  'own-question': 'own-question',
};
const normStep = (s: string | undefined): string => (s ?? '').toLowerCase().replace(/&/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

export function gateStepOf(record: Pick<WorkRecord, 'gate' | 'stage'>): string | undefined {
  return GATE_STEP[normStep(record.gate)] ?? GATE_STEP[normStep(record.stage)];
}

// The answers of a question are one table with the chat's (devagent/pipeline/gateOptions.ts)

/** The ONE button that confirms the steps whose progress is still open as done, as they are (the open steps up to where the run is). */
function confirmButton(record: WorkRecord): FocusAction[] {
  const at =
    record.status === 'done'
      ? undefined
      : (() => {
          const bar = barOf(record);
          const n = bar?.findIndex((b) => b.state === 'current' || b.state === 'waiting' || b.state === 'failed') ?? -1;
          return n < 0 ? undefined : n;
        })();
  const open = openSteps(record, at);
  if (!open.length) return [];
  const names = open.map((x) => x.label);
  return [{ id: 'step-confirm', label: names.length === 1 ? `Confirm ${names[0]} done` : `Confirm ${names.length} steps done`, data: open.map((x) => x.id).join(' '), title: `Counts as done, as they are: ${openStepsLine(open)}` }];
}

/** What a send-back starts with: the fixes the open phases name, else "fix what is still open". */
function fixText(open: readonly OpenStep[], line: string): string {
  if (!open.length) return '';
  const fixes = [...new Set(open.flatMap((s) => s.open.map((p) => p.fix?.trim()).filter((f): f is string => !!f)))];
  return fixes.length ? fixes.join('\n\n') : `Fix what is still open: ${line}.`;
}

const GATE_TEXT_ID = 'gate-text';

/**
 * What a Send back should say to fix the steps still open behind the question (the Self-Review findings, else the open steps): it was the card's
 * text box, it is now the start of the person's words in the chat (they edit it there). Empty: nothing is open.
 */
export function sendBackText(record: (Pick<WorkRecord, 'steps' | 'progress' | 'confirmedSteps'> & Partial<Pick<WorkRecord, 'kind' | 'status' | 'stage'>>) | undefined, gateStep: string | undefined): string {
  const open = stepsBehindGate(record, gateStep);
  return fixText(open, open.length ? openStepsLine(open) : '');
}

/** The label of the decision card's primary button: the gate's action (the design's "Looks good"), "Approve" when the step is not known. */
export function gatePrimaryLabel(step: string | undefined): string {
  return (step && GATE_PRIMARY[step]) || 'Approve';
}

function decisionFiles(files: readonly ChangeFile[] | undefined): { rows: DecisionFile[]; repos: number } | undefined {
  if (!files?.length) return undefined;
  const repos = new Set(files.map((f) => f.repo ?? '')).size;
  return { repos, rows: files.map((f) => ({ path: repos > 1 && f.repo ? `${f.repo}: ${f.path}` : f.path, add: `+${f.added}`, del: `-${f.removed}` })) };
}

/** a branch someone is working on, with no pull request yet: like a takeover, but of the branch's development, not the ticket.
 * "Join this branch" pairs on it: J.O.B.S checks it out in its own worktree and the Dev chat carries on with you; the ticket is not reassigned. */
function branchDecision(i: FocusInput): FocusDecision | undefined {
  const b = i.item.branch;
  if (i.item.kind !== 'branch' || !b) return undefined;
  const who = b.author ?? 'someone';
  const base = b.base ?? 'its default branch';
  const where = `${b.ahead} commit${b.ahead === 1 ? '' : 's'} ahead of ${base}${b.behind !== undefined ? `, ${b.behind} behind` : ''}`;
  // The person's own branch (their GitHub login, or the git name or e-mail of their accounts, made its latest commit): nothing to join or take over.
  if (i.item.mine) {
    return { title: 'Your branch', label: 'In progress by you', text: `${where}. No pull request yet. Open its pull request when it is ready.`, buttons: [] };
  }
  const acts = wholeActions(i).map((a, n) => ({ ...a, primary: n === 0 }));
  if (i.item.joined) {
    return { title: `You joined ${b.name}`, label: `Joined · ${who} keeps it`, text: `${where}. No pull request yet. You are pairing on it in its Dev chat; it stays in Running until ${who} opens its pull request.`, buttons: acts };
  }
  return {
    title: `${who} is working on this branch`,
    label: `In progress by ${who}`,
    text: `${where}. No pull request yet. Join to pair on this branch in its own worktree, or take it over to continue only this branch; the ticket's other branches stay as they are.`,
    buttons: acts,
  };
}

/** An agent's own question (jobsAsk): the context, the question and its options; Answer in chat for the person's own words. */
function askCard(i: FocusInput, a: NonNullable<NonNullable<FocusInput['gate']>['ask']>): FocusDecision {
  const chat = a.chat ?? i.chat?.title;
  return {
    title: a.question,
    label: a.kind === 'validation' ? 'Needs input: validate' : 'Needs input',
    text: a.question,
    ...(a.context.trim() ? { detail: a.context.trim(), detailMd: true } : {}),
    foot: `Asked by the agent${chat ? ` in ${chat}` : ''}. Your answer goes back to it at once, wherever it runs; to answer in your own words, open the chat.`,
    buttons: [{ id: 'chat-open', label: 'Open in chat', title: chat ? `Opens ${chat}` : 'Opens its chat' }],
  };
}

function decisionOf(i: FocusInput): FocusDecision | undefined {
  if (i.item.kind === 'branch') return branchDecision(i);
  if (i.gate?.step === 'ask' && i.gate.ask && i.gate.gateId && i.gate.runId) return askCard(i, i.gate.ask);
  const { item, record, lifecycle } = i;
  if (lifecycle) {
    return lifecycle.kind === 'decide-done'
      ? {
          title: item.state,
          text: lifecycle.text,
          ...(lifecycle.comment ? { detail: lifecycle.comment } : {}),
          buttons: [
            { id: 'life-accept', label: 'Move to Done and post the note', primary: true, data: lifecycle.id },
            { id: 'life-edit', label: 'Edit the note first', data: lifecycle.id },
          ],
        }
      : { title: item.state, text: lifecycle.text, buttons: [{ id: 'life-accept', label: lifecycle.kind === 'order-start' ? 'Move to In Progress' : 'Move to In Review', primary: true, data: lifecycle.id }] };
  }
  if (item.kind === 'prgroup') return groupDecision(i);
  if (i.pendingPost && i.draft && (item.kind === 'pr' || item.kind === 'agent')) return verdictCard(i, i.draft);
  if (i.gate && record?.kind !== 'run' && i.gate.step !== 'live' && i.gate.step !== 'dispute' && i.gate.gateId && i.gate.runId) return chatGateCard(i, i.gate);
  // The item's chat asks the person, or ended its
  // turn while nothing of J.O.B.S works on it: the answer is given in that chat (nothing is sent into it; it already holds the question).
  if (item.stateId === 'chat-asks' || item.stateId === 'chat-idle') {
    const asks = item.stateId === 'chat-asks';
    const chat = i.chat?.title ?? 'its chat';
    return {
      title: asks ? `${chat} asks you` : item.state === 'Stopped' ? `Stopped${record?.stage ? ` at ${record.stage}` : ''}` : `${chat} waits for you`,
      text: item.reason.replace(/^its chat asks you: /, ''),
      foot: asks ? 'Answer it in the chat: the agent goes on from your answer. The row moves back to Running once it does.' : 'Read where it stopped in the chat and tell the agent how to go on, or resume the run.',
      buttons: [
        { id: 'chat-open', label: asks ? 'Answer in chat' : 'Open the chat', primary: true, title: `Opens ${chat}` },
        ...(!asks && record?.kind === 'run' ? [{ id: 'run-resume', label: 'Resume the run', title: 'Runs the pipeline again in its Dev chat from where it is' }] : []),
      ],
    };
  }
  if (i.address && (item.kind === 'pr' || item.kind === 'agent')) return addressCard(i, i.address);
  if (item.kind === 'pr' && i.ticketReview?.background && !ownPr(i)) return backgroundReviewCard(i.ticketReview, i.ticketReview.background);
  if (item.kind === 'agent' && item.ref.number !== undefined && record?.kind === 'agent' && (record.agent === 'review' || record.agent === 'check') && record.status === 'running') {
    return {
      title: item.state,
      label: 'Drafting',
      text: `J.O.B.S is drafting the ${record.agent === 'check' ? 're-check' : 'review'} in the background, against the ticket's acceptance criteria. Nothing is posted. Its verdict shows here when it is ready, to accept or edit.`,
      buttons: [],
    };
  }
  if (item.stateId === 'agent-ready' && record?.kind === 'agent' && record.agent === 'review' && item.ref.number !== undefined && !i.pendingPost) {
    return {
      title: item.state,
      text: 'The drafted review is no longer held here (the window was reloaded, or it was posted or discarded elsewhere). Draft it again to see its verdict, or open it in chat.',
      buttons: [
        { id: 'pr-review', label: 'Review again', primary: true, title: 'J.O.B.S reviews it again in its review chat, in the background; its verdict shows here. Nothing is posted.' },
        { id: 'agent-open', label: 'Open the review' },
        { id: 'agent-done', label: 'Done, clear it' },
      ],
    };
  }
  if (item.stateId === 'agent-ready' && record) {
    return {
      title: item.state,
      text: record.result ? record.result : `${item.state}. A human step is due.`,
      buttons: [
        { id: 'agent-open', label: record.agent === 'review' ? 'Open the review' : 'Open the result', primary: true },
        { id: 'agent-done', label: 'Done, clear it' },
      ],
    };
  }
  // Caveat 9: ad-hoc work waiting on the person has no pipeline gate: the answer is given in its own chat.
  if ((item.stateId === 'needs-decision' || item.stateId === 'needs-hitl') && record?.kind === 'adhoc') {
    return {
      title: item.stateId === 'needs-hitl' ? 'Validate in its chat' : 'Decide in its chat',
      text: record.gateText || item.reason,
      buttons: [{ id: 'chat-open', label: 'Answer in chat', primary: true }, { id: 'gate-later', label: 'Not now' }],
    };
  }
  // The old install (`undefined_publisher.jobs`) is still installed beside this one: uninstalling it is the person's click, never silent.
  if (record?.kind === 'run' && record.status === 'waiting' && record.gate === OLD_INSTALL_GATE) {
    return {
      title: 'The old J.O.B.S is still installed',
      text: record.gateText || item.reason,
      foot: 'Uninstalling removes only the old extension. Its data folder stays on disk as the backup of what was copied over.',
      buttons: [
        { id: 'old-uninstall', label: 'Uninstall the old one', primary: true, title: 'Runs the VS Code uninstall for the old install (previous-publisher.jobs or undefined_publisher.jobs)' },
        { id: 'gate-later', label: 'Not now', title: 'It stays in Needs you until you answer' },
      ],
    };
  }
  if (record?.kind === 'run' && record.status === 'waiting' && record.gate === 'promoted') {
    return {
      title: `Promoted to ${record.key ?? 'a ticket'}`,
      text: record.gateText || item.reason,
      foot: 'Resume puts the ticket in the active sprint and In Progress, pushes the branch and opens its draft pull request. Don\'t start changes nothing more: the ticket stays as it was created and written.',
      buttons: [
        { id: 'promo-resume', label: 'Resume', primary: true, title: 'Active sprint and In Progress in Jira, then the checks and the documentation, then push and open the draft pull request' },
        { id: 'promo-skip', label: "Don't start", title: 'The ticket stays as it was created; this work leaves Needs you' },
      ],
    };
  }
  if (record?.kind === 'run' && record.status === 'waiting' && record.gate === 'stopped') {
    return {
      title: `Stopped${record.stage ? ` at ${record.stage}` : ''}`,
      text: record.gateText || item.reason,
      foot: 'Resume runs it again in its Dev chat from where it is: the worktree, the research and an approved plan are reused.',
      buttons: [
        { id: 'run-resume', label: 'Resume the run', primary: true, title: 'Runs the pipeline again in its Dev chat; the row is Running again' },
        { id: 'stop-chat', label: 'Check in chat', title: `Opens ${i.chat?.title ?? 'the Dev chat'} with why it stopped: the agent says what it recommends, and you decide there.` },
        ...confirmButton(record),
        ...(i.mode !== 'po' ? letGoButtons(i) : []),
      ],
    };
  }
  // B8d D4 (13.6): the person's own PR names this ticket while its run waits at a gate: Adopt it as the delivery (the gate is closed, the worktree kept), or Keep the run.
  if (record?.kind === 'run' && record.outsidePr && (record.status === 'waiting' || record.gate)) {
    const pr = `PR #${record.outsidePr.number}`;
    return {
      title: `Delivered outside the run: ${pr}`,
      label: 'Delivered outside the run',
      text: `${pr} (${record.outsidePr.repo}) is open for this ticket, but its run is still waiting at ${record.stage ?? 'a question'}. Adopt it to count the ticket as delivered by that PR and close the question, or keep the run going.`,
      foot: 'Adopt keeps the worktree of the run. Nothing is adopted until you click.',
      buttons: [
        { id: 'outside-adopt', label: 'Adopt', primary: true, title: `Marks the ticket delivered by ${pr}, closes the pending question and keeps the worktree` },
        { id: 'outside-keep', label: 'Keep the run', title: `Leaves the run as it is; ${pr} is not asked about again` },
      ],
    };
  }
  // The run ended, or finished, with a step's progress still open: confirm it as done as it is, resume it, or ask in its chat.
  if (record?.kind === 'run' && record.status === 'done' && openSteps(record).length) {
    const open = openSteps(record);
    const left = notReached(record).filter((s) => open.some((o) => o.id === s.id));
    const short = left.length > 0;
    return {
      title: short ? `Stopped before ${left[0]!.label}` : 'Finished, but not done',
      label: 'Confirm steps',
      text: short
        ? `The run ended at ${record.stage ?? 'its last step'} and never reached ${left.map((s) => s.label).join(', ')}.${open.length > left.length ? ` Also still open: ${openStepsLine(open.filter((o) => !left.some((s) => s.id === o.id)))}.` : ''}`
        : `The run finished, but ${open.length === 1 ? 'a step is' : `${open.length} steps are`} still open: ${openStepsLine(open)}.`,
      foot: short
        ? 'Resume runs it again in its Dev chat from where it is: the worktree, its commits and the approved plan are kept. Confirm it if it should stop here.'
        : 'The task counts as done once every step is done or you confirm it. To fix what is open instead, ask in its Dev chat.',
      buttons: [
        ...(short ? [{ id: 'run-resume', label: 'Resume the run', primary: true, title: `Runs the pipeline again in its Dev chat, on to ${left.map((s) => s.label).join(', ')}` }] : []),
        ...confirmButton(record).map((b) => ({ ...b, primary: !short })),
        { id: 'stop-chat', label: 'Check in chat', title: `Opens ${i.chat?.title ?? 'the Dev chat'} with what is still open` },
        ...(short && i.mode !== 'po' ? letGoButtons(i) : []),
      ],
    };
  }
  if ((item.stateId === 'needs-decision' || item.stateId === 'needs-hitl' || item.stateId === 'needs-gate') && record) {
    const step = gateStepOf(record);
    // Every answer button carries the question it shows (runId + gateId); the click answers that one and no other.
    const gateData = i.gate?.gateId && i.gate.runId ? { data: gateRefData({ runId: i.gate.runId, gateId: i.gate.gateId }) } : {};
    // B6: a disputed review finding RLCD and the Planner could not settle. The three verdicts (the proposer's pick first and preselected), Other with a box;
    // every button carries the gate id (B3). The pick is the person's tie-break: it is what teaches RLCD.
    if (i.gate?.step === 'dispute' && i.gate.dispute && i.gate.gateId && i.gate.runId) {
      const d = i.gate.dispute;
      const ref = { runId: i.gate.runId, gateId: i.gate.gateId };
      const ordered = [...d.options].sort((a, b) => Number(b.id === d.proposed) - Number(a.id === d.proposed));
      return {
        title: item.state,
        text: record.gateText || item.reason,
        sub: 'A disputed finding',
        ...(i.gate.message ? { detail: i.gate.message } : {}),
        options: ordered.map((o) => ({ name: o.label, note: o.id === d.proposed ? `${o.note}. Suggested: ${d.reason}` : o.note, ...(o.id === d.proposed ? { lead: true } : {}) })),
        editor: { id: GATE_TEXT_ID, key: `gate:${record.id}:dispute`, text: '', label: 'Other: what the writer should do instead' },
        foot: 'Your choice teaches RLCD: once it has learned enough it decides Fix now and Disregard itself. A follow-up story always asks you first.',
        buttons: [
          ...ordered.map((o) => ({ id: 'gate-pick', label: o.label, ...(o.id === d.proposed ? { primary: true } : {}), title: o.note, data: disputePickData(ref, o.id) })),
          { id: 'gate-other', label: 'Other', title: 'Sends the box above back to the writer as your own answer', data: gateRefData(ref) },
          { id: 'gate-chat', label: 'Check in chat', title: `Opens ${i.chat?.title ?? 'the Dev chat'} with this decision`, data: gateRefData(ref) },
        ],
      };
    }
    // An action with live consequences the check sent to the person: exactly what would run, both checks' views, and the three answers.
    if (step === 'live') {
      // S2: a Developer action's Jira write is raised on this same card (lmtools/register.ts registers it with the repo "Jira"); its click is the consent, so it has its own short copy.
      const jira = i.gate?.step === 'live' && i.gate.repos.some((r) => r.repo === 'Jira');
      return {
        title: item.state,
        text: record.gateText || item.reason,
        ...(i.gate?.step === 'live' && i.gate.message ? { detail: i.gate.message } : {}),
        foot: jira
          ? 'Approve writes exactly this to Jira, once. Refuse: nothing is written. Change it: say what to change in the chat.'
          : 'Approve lets the agent run this exact action once, within 15 minutes. Refuse: it does not run. Change it: say what to change in the chat.',
        buttons: [
          { id: 'gate-agent', label: jira ? 'Approve this write' : 'Approve this action', primary: true, title: jira ? 'J.O.B.S writes exactly this to Jira, once' : 'The agent may run exactly this, once', ...gateData },
          { id: 'gate-refuse', label: 'Refuse', title: jira ? 'Nothing is written; the agent is told' : 'It does not run; the agent is told', ...gateData },
          { id: 'gate-chat', label: 'Change it in chat', title: `Opens ${i.chat?.title ?? 'the chat'} with this decision: the agent asks you with the option picker.`, ...gateData },
        ],
      };
    }
    const files = decisionFiles(record.gateFiles);
    const choice = step === 'repo' || i.gate?.step === 'repo';
    const options = choice && i.gate?.repos.length ? i.gate.repos.map((r, n) => ({ name: r.repo, note: r.files.join('; '), ...(n === 0 ? { lead: true } : {}) })) : undefined;
    const recommends = choice ? 'The agent picks from the ticket and this evidence (up to 3 tries); if it cannot, it says so and the question stays with you.' : `The agent recommends: ${gatePrimaryLabel(step)}.`;
    // The plan is in the card, whole and scrollable, and opens in a tab.
    const plan = step === 'planning' && i.planText?.trim() ? i.planText.trim() : undefined;
    // The question's own words (what changed, the self-review, the diff) are on the card
    const asked = !plan && i.gate?.step !== 'live' && i.gate?.message?.trim() ? i.gate.message.trim() : undefined;
    if (choice) {
      return {
        title: item.state,
        text: record.gateText || item.reason,
        sub: options ? `${options.length} candidate repositories` : 'Which repository',
        ...(options ? { options } : {}),
        foot: recommends,
        buttons: [
          { id: 'gate-agent', label: 'Let the agent pick', primary: true, title: recommends, ...gateData },
          { id: 'gate-chat', label: 'Check in chat', title: `Opens ${i.chat?.title ?? 'the Dev chat'} with this decision: the agent shows the options and its recommendation, and you pick there.`, ...gateData },
        ],
      };
    }
    const open = stepsBehindGate(record, i.gate?.step && i.gate.step !== 'live' ? i.gate.step : step);
    const openLine = open.length ? openStepsLine(open) : '';
    // B8d D4: the Checks "no further change" question (asked on the tests card) has its own wording and answers.
    const noChange = step === 'tests' && (record.gateText ?? '').startsWith(NO_FURTHER_CHANGE);
    const back = noChange ? 'Send back with instructions' : REVISE_LABEL[step ?? ''];
    const approveLabel = plan ? 'Approve plan' : noChange ? 'Go on, not verified' : open.length ? 'Approve as it is' : gatePrimaryLabel(step);
    const foot = [
      open.length ? `Not done yet: ${openLine}. ${back ? `${back} sends it back with the text above; approving` : 'Approving'} confirms these steps as done.` : '',
      step === 'validation' ? VALIDATION_NEXT : '',
    ].filter(Boolean).join(' ');
    return {
      title: item.state,
      text: record.gateText || item.reason,
      ...(plan ? { detail: plan, detailMd: true } : asked ? { detail: asked, detailMd: true } : {}),
      ...(files && files.repos > 1 ? { sub: 'One question for every repo in this ticket' } : {}),
      ...(files ? { files: files.rows } : {}),
      ...(back ? { editor: { id: GATE_TEXT_ID, key: `gate:${record.id}:${step ?? ''}`, text: fixText(open, openLine), label: `What to change (${back})` } } : {}),
      ...(foot ? { foot } : {}),
      buttons: [
        ...(back && (open.length || noChange) ? [{ id: 'gate-revise', label: back, primary: true, title: 'Sends the text above back; the work is done again and asked again', ...gateData }] : []),
        // A failing criterion verified elsewhere
        ...(noChange && /\bACC-\d+ is not met\b/.test(i.gate?.message ?? '') ? [{ id: 'gate-proof', label: 'Verified externally…', title: 'Record the proof of a failing criterion (a CI run, a run record entry, a file, a link or what you tested). It is recorded as verified by you (human), then the check runs again on the same change', ...gateData }] : []),
        ...(noChange ? [{ id: 'gate-recheck', label: 'Check again', title: 'Runs the failing check again on the same change; nothing is written', ...gateData }] : []),
        { id: 'gate-approve', label: approveLabel, primary: !(back && (open.length || noChange)), title: open.length ? `Approves it and confirms as done: ${open.map((x) => x.label).join(', ')}` : 'Approves it; J.O.B.S goes on', ...gateData },
        ...(plan ? [{ id: 'plan-open', label: 'Open the plan', title: 'Opens the whole plan in a tab' }] : []),
        ...(back && !open.length && !noChange ? [{ id: 'gate-revise', label: back, title: 'Sends the text above back; the work is done again and asked again', ...gateData }] : []),
        // B8a (11a): the plan itself was wrong, not the code: the text above goes to the planner with its previous plan (you then choose to keep or drop the code change).
        ...(step === 'validation' ? [{ id: 'gate-replan', label: 'Back to Planning', title: 'Sends the text above to the planner with its previous plan, so the new plan says what changed; you then choose whether the code change is kept or dropped', ...gateData }] : []),
        { id: 'gate-refuse', ...(noChange ? { label: 'Stop', title: 'Stops the run here: the edits stay in the worktree, nothing is committed or pushed' } : REFUSE_LABEL[step ?? ''] ?? { label: 'Decline', title: 'Declines it: nothing more is done for this question' }), ...gateData },
        { id: 'gate-chat', label: 'Check in chat', title: `Opens ${i.chat?.title ?? 'the Dev chat'} with this decision: the agent shows the options and its recommendation, and you pick there.`, ...gateData },
      ],
    };
  }
  if (item.kind === 'pr') {
    // The PR is one of its ticket's
    // review, which runs (or waits on you) in that chat; there is nothing to decide here, so the card says where it is, in blue.
    if (i.ticketReview && !i.pendingPost && !ownPr(i) && (item.stateId === 'needs-review' || item.stateId === 're-review')) {
      const t = i.ticketReview;
      return {
        title: t.running ? 'In review' : 'Verdict in the review chat',
        label: t.running ? 'In review' : 'Review in chat',
        text: t.running
          ? `Reviewed with the other pull requests of ${t.key} in the chat ${t.chat}. Its review is posted from there; nothing to decide here.`
          : `The verdict for the pull requests of ${t.key} is in the chat ${t.chat}. Validate it there; each review is posted from there.`,
        tone: 'blue',
        buttons: [{ id: 'chat-open', label: 'Open the review chat', primary: true, title: `Opens ${t.chat}` }],
      };
    }
    switch (item.stateId) {
      case 'needs-review':
      case 're-review':
        // Caveat 1: a drafted review is posted with a verdict, never as a plain comment (the Verdict card above, once drafted).
        // ONE review,
        // the in-depth one of the review chat, run in the background; the card then reads In review, with Open the review chat.
        return {
          title: item.state,
          text: item.reason,
          buttons: [
            { id: 'pr-review', label: 'Review', primary: true, title: 'J.O.B.S reviews it in depth, in the background (In review): the checked-out code, the ticket and its criteria, every pull request of the ticket. The cockpit stays here and nothing is asked until the verdict, which shows here to accept or edit. Open the review chat any time. Nothing is posted.' },
            ...(item.keepsApproval ? [IGNORE_REREVIEW] : []),
          ],
        };
      case 'changes-requested':
      case 'comments-to-address':
        if (ownPr(i)) return { title: item.state, text: `${capital(item.reason)}. ${ADDRESS_TEXT}`, buttons: ADDRESS_BUTTONS };
        return { title: item.state, text: item.reason, buttons: [{ id: 'pr-recheck', label: 'Re-check the comments', primary: true }, { id: 'chat-open', label: 'Open in chat' }] };
      case 'ci-failed':
        if (!ownPr(i)) return { title: item.state, text: item.reason, buttons: [{ id: 'tab-tests', label: 'See the failing checks', primary: true }] };
        return {
          title: item.state,
          text: `${capital(item.reason)}. ${FIX_CHECKS_TEXT}`,
          buttons: [{ id: 'pr-fix-checks', label: 'Fix it', primary: true, title: 'Back to Development on top of the change already on the branch, with the failing checks and what GitHub reported as its task; the fix is pushed to the same pull request after its questions. It never weakens a check, and it does not merge.' }],
        };
      case 'wiz-findings':
        return { title: item.state, text: `${capital(item.reason)}. Fix the findings and push; the pull request is weighed again with the next pipelines.`, buttons: [{ id: 'tab-tests', label: 'See the Wiz findings', primary: true }, { id: 'chat-open', label: 'Fix them in chat' }] };
      case 'pipelines-passed':
      case 'draft-running':
        if (!item.ref.repo || item.ref.number === undefined) return undefined;
        return {
          title: item.state,
          text: `${capital(item.reason)}`,
          buttons: [{ id: 'pr-ready', label: 'Mark ready for review', primary: true, data: `${item.ref.repo}#${item.ref.number}`, title: 'gh pr ready: the draft becomes ready for review. Then its ticket is ordered to In Review.' }],
        };
      case 'pipelines-stuck':
        return { title: item.state, text: capital(item.reason), buttons: [{ id: 'tab-tests', label: 'See the checks', primary: true }] };
      case 'blocked': {
        // The person's own pull request that is behind its base or in conflict has its own one-click answer (cockpit/updateMain.ts); anything else is "see what blocks it".
        const merge = i.pr?.mergeStatus ?? i.pr?.merge;
        const prData = i.pr ? { data: updateRef(i.pr.repo, i.pr.number, i.pr.headSha) } : {};
        if (ownPr(i) && merge === 'behind') {
          return {
            title: item.state,
            text: `${capital(item.reason)}. ${UPDATE_TEXT}`,
            buttons: [
              { id: 'pr-update-main', label: 'Update with main', primary: true, ...prData, title: 'GitHub merges the base branch into this branch (a merge commit, never a rebase or a force push). If it cannot because of conflicts, an agent resolves them in the Dev chat.' },
              { id: 'tab-pr', label: 'See what blocks it' },
            ],
          };
        }
        if (ownPr(i) && (merge === 'conflicts' || merge === 'dirty')) {
          return {
            title: item.state,
            text: `${capital(item.reason)}. ${CONFLICTS_TEXT}`,
            buttons: [
              { id: 'pr-resolve-conflicts', label: 'Resolve the conflicts', primary: true, ...prData, title: 'After you confirm, an agent merges the base into the branch in its own worktree, resolves each conflict keeping both sides, runs the checks and pushes the merge. A real decision between the two sides is asked.' },
              { id: 'tab-pr', label: 'See what blocks it' },
            ],
          };
        }
        return { title: item.state, text: item.reason, buttons: [{ id: 'tab-pr', label: 'See what blocks it', primary: true }] };
      }
      default:
        return undefined;
    }
  }
  if (item.stateId === 'needs-refinement')
    return {
      title: item.state,
      text: item.reason,
      buttons: [
        // ONE Refine, the mode decides: Dev refines it technically in its Dev chat, PO in its PO chat (both in the background)
        i.mode === 'po' ? { id: 'refine-po', label: 'Refine', primary: true, title: 'The PO refinement in its PO chat, in the background: open it any time with Open in PO chat' } : { ...REFINE_DEV, primary: true },
        { id: 'mark-refined', label: 'Mark as refined', title: 'Already refined (by someone else, outside J.O.B.S): it leaves Needs you. Nothing is written to Jira. Undo in the message.' },
        ...((i.refinementCount ?? 0) > 1 ? [{ id: 'mark-refined-all', label: `Mark all ${i.refinementCount} as refined`, title: 'Every ticket that needs refinement now leaves Needs you, in one go (asks first). Nothing is written to Jira. Undo in the message.' }] : []),
      ],
    };
  return undefined;
}

/**
 * The PR's ticket is reviewed in depth in the
 * background. Running: where it is, nothing to decide. Stopped: why, with Review again. Its verdict comes as this PR's Verdict card.
 */
function backgroundReviewCard(t: NonNullable<FocusInput['ticketReview']>, b: NonNullable<NonNullable<FocusInput['ticketReview']>['background']>): FocusDecision {
  const chat: FocusAction = { id: 'chat-open', label: 'Open the review chat', title: `Opens ${t.chat} with this review loaded, to follow it or continue there` };
  if (b.status === 'stopped') {
    return {
      title: 'Review stopped',
      label: 'Stopped',
      text: `The in-depth review of ${t.key} stopped at ${b.step}: ${b.reason ?? 'no reason given'}. Nothing was posted.`,
      tone: 'yellow',
      buttons: [{ id: 'pr-review', label: 'Review again', primary: true, title: 'Runs the in-depth review again in the background; nothing is asked before its verdict' }, chat],
    };
  }
  if (b.status === 'done') {
    return {
      title: 'Reviewed',
      label: 'Reviewed',
      text: `The in-depth review of ${t.key} is done, but no draft of it is held for this pull request now (it was posted, discarded, or the window was reloaded). Review again, or open the review chat.`,
      tone: 'blue',
      buttons: [{ id: 'pr-review', label: 'Review again', primary: true }, chat],
    };
  }
  return {
    title: 'In review',
    label: 'In review',
    text: `J.O.B.S reviews ${t.key} in depth in the background, with every pull request of the ticket: now at ${b.step}. Nothing is asked or posted until its verdict, which shows here to approve, change or discard.`,
    tone: 'blue',
    buttons: [{ ...chat, primary: true }],
  };
}

/** a PR you approved got new commits and your approval still stands: keep it approved without a re-review (until the next push). */
export const IGNORE_REREVIEW: FocusAction = {
  id: 'pr-ignore-rereview',
  label: 'Ignore re-review, keep approved',
  title: 'Your approval still stands on GitHub. The new commits are let through here and the PR stays approved until the next push. Nothing is posted.',
};

/** the two verdict buttons, J.O.B.S's proposal first and primary (the other one overrides it). */
export function verdictButtons(proposed?: 'approve' | 'request-changes'): FocusAction[] {
  const list = proposed === 'request-changes' ? [...VERDICT_BUTTONS].reverse() : [...VERDICT_BUTTONS];
  return list.map((b, n) => ({ ...b, primary: n === 0, ...(proposed ? { title: (b.id === 'pr-approve') === (proposed === 'approve') ? 'J.O.B.S proposes this verdict' : 'Override J.O.B.S\'s verdict' } : {}) }));
}

/** the states only the person's own pull request reaches (`classifyPr`), when the listing does not say whose it is. */
const OWN_PR_STATES: ReadonlySet<string> = new Set(['changes-requested', 'comments-to-address', 'ci-failed', 'blocked', 'waiting-on-ci', 'waiting-on-reviews', 'wiz-findings', 'pipelines-stuck', 'pipelines-running', 'pipelines-passed', 'draft-running', 'ready-for-review']);
export const ownPr = (i: Pick<FocusInput, 'item' | 'ownPr'>): boolean => i.ownPr ?? OWN_PR_STATES.has(i.item.stateId);
const capital = (s: string): string => (s ? s[0]!.toUpperCase() + s.slice(1) : s);

const UPDATE_TEXT = 'Update with main has GitHub merge the base branch into it; if conflicts stop it, an agent resolves them in the Dev chat. The pipelines run again on the result.';
const CONFLICTS_TEXT = "Resolve the conflicts sends an agent to merge the base in, in the branch's own worktree: it keeps both sides of each conflict, asks you when they really disagree, runs the checks and pushes the merge. It never merges the pull request.";
const FIX_CHECKS_TEXT = 'Fix it sends the ticket back to Development, on top of the change already on the branch: the failing checks and what GitHub reported are its task, then Tests, Self-Review, Checks, Validation and the rest run again and the fix is pushed to the same pull request. A pull request J.O.B.S did not deliver goes to the Dev chat instead.';
const ADDRESS_TEXT = 'Address comments drafts a plan in the background (a fix or a reply per comment), for you to edit and approve here; it then runs in the Dev chat. Open in chat does the same there, with you.';
const ADDRESS_BUTTONS: FocusAction[] = [
  { id: 'pr-address', label: 'Address comments', primary: true, title: 'J.O.B.S reads the comments waiting on you and drafts a plan in the background (Running); nothing is changed or posted until you approve it here.' },
  { id: 'address-chat', label: 'Open in chat', title: 'Opens the Dev chat with the comments: the agent proposes the plan there and waits for you before changing or posting anything.' },
];

/** The Address comments plan's text box (an element id, not an action: the page sends its text with Approve). */
export const PLAN_TEXT_ID = 'plan-text';

/**
 */
/**
 * The card of a question a chat job raised on the window's gate registry (`jobs_pushChatJob`: the push after its checks, or a decision the
 * chat recorded). Its own words (what was checked, the commits) are the detail; Approve and Decline answer that one gate (B3: its ids ride on the
 * buttons), the same answer the chat's jobsAnswerGate would give.
 */
export function chatGateCard(i: Pick<FocusInput, 'item' | 'chat' | 'planText'>, g: NonNullable<FocusInput['gate']>): FocusDecision {
  const data = { data: gateRefData({ runId: g.runId!, gateId: g.gateId! }) };
  // The ticket's new plan (a re-plan asked from the chat job) is answered from the pull request's row too, the plan whole on the card
  if (g.step === 'planning') {
    const plan = i.planText?.trim() || g.message?.trim();
    return {
      title: i.item.state,
      label: 'Needs you',
      text: g.title.replace(/^J\.O\.B\.S:\s*/, ''),
      ...(plan ? { detail: plan, detailMd: true } : {}),
      foot: 'To change it, say what in the chat: the planner revises it and asks again.',
      buttons: [
        { id: 'gate-approve', label: 'Approve plan', primary: true, title: 'The run goes on with this plan', ...data },
        { id: 'gate-refuse', label: 'Decline', title: 'The run stops at Planning; nothing is changed', ...data },
        { id: 'chat-open', label: 'Open in chat', title: `Opens ${i.chat?.title ?? 'the chat'} to send it back with what to change` },
      ],
    };
  }
  const push = g.step === 'push' && !/decision/i.test(g.title);
  const files = g.repos.filter((r) => r.files.length).flatMap((r) => r.files.map((f) => `${g.repos.length > 1 ? `${r.repo}: ` : ''}${f}`));
  return {
    title: i.item.state,
    label: 'Needs you',
    text: g.title.replace(/^J\.O\.B\.S:\s*/, ''),
    ...(g.message?.trim() ? { detail: g.message.trim(), detailMd: true } : {}),
    ...(files.length ? { foot: `${push ? 'Commits to push' : 'Concerns'}: ${files.slice(0, 8).join('; ')}${files.length > 8 ? ` and ${files.length - 8} more` : ''}` } : {}),
    buttons: [
      { id: 'gate-approve', label: push ? 'Approve the push' : 'Approve', primary: true, title: push ? 'J.O.B.S pushes the checked work from its worktree, never forced; the chat goes on' : 'Recorded; the chat goes on', ...data },
      { id: 'gate-refuse', label: 'Decline', title: push ? 'Nothing is pushed; the chat is told' : 'Nothing is recorded or pushed; the chat is told', ...data },
      { id: 'chat-open', label: 'Open in chat', title: `Opens ${i.chat?.title ?? 'the chat'} to see the whole exchange` },
    ],
  };
}

export function addressCard(i: Pick<FocusInput, 'item' | 'pr'>, a: NonNullable<FocusInput['address']>): FocusDecision {
  if (a.phase === 'drafting') {
    return { title: i.item.state, label: 'Planning', text: 'J.O.B.S is reading the comments waiting on you, with the code they stand on, and drafts a plan in the background: a fix, a reply or something to check per comment. Nothing is changed or posted. The plan shows here to edit and approve.', buttons: [] };
  }
  if (a.phase === 'running' && a.withYou) {
    return {
      title: i.item.state,
      label: 'With you',
      text: `You took this over in ${a.chat}: you and the agent address the comments there, and you decide each step. This row is Running until new commits reach the pull request; Done, clear it if you finish without pushing.`,
      ...(a.plan ? { detail: `The plan J.O.B.S had drafted (not approved; the chat has the comments):\n${a.plan}` } : {}),
      buttons: [
        { id: 'chat-open', label: 'Open in chat', primary: true },
        { id: 'agent-done', label: 'Done, clear it' },
      ],
    };
  }
  if (a.phase === 'running') {
    return {
      title: i.item.state,
      label: 'Addressing',
      text: `Running in ${a.chat}: it checks each comment against the code, changes what holds up and answers the rest. Open the chat to follow it; this row leaves Running when new commits reach the pull request, or every comment is answered.`,
      ...(a.plan ? { detail: a.plan } : {}),
      buttons: [
        { id: 'chat-open', label: 'Open in chat' },
        { id: 'agent-done', label: 'Done, clear it' },
      ],
    };
  }
  const key = `${i.pr?.repo ?? i.item.ref.repo ?? ''}#${i.pr?.number ?? i.item.ref.number ?? ''}`;
  return {
    title: i.item.state,
    label: 'Plan',
    text: `The plan to address the comments on this pull request is below. Approved, it runs in ${a.chat} in the background, where the whole context stays; to change it, plan it in the chat instead. Nothing is changed or posted until you approve.`,
    editor: { id: PLAN_TEXT_ID, key, text: a.plan ?? '', label: 'The plan' },
    buttons: [
      { id: 'plan-approve', label: 'Approve', primary: true, title: `Runs this plan, with your edits, in ${a.chat}; the cockpit stays here.` },
      { id: 'address-chat', label: 'Open in chat', title: 'Does it in the Dev chat with you instead: the agent proposes the plan there and waits for you.' },
      { id: 'plan-discard', label: 'Discard' },
    ],
  };
}

/** The Verdict card's text box (an element id, not an action: the page sends its text with the verdict). */
export const VERDICT_TEXT_ID = 'verdict-text';

/**
 */
export function verdictCard(i: Pick<FocusInput, 'item' | 'proposedVerdict' | 'pr'>, d: NonNullable<FocusInput['draft']>): FocusDecision {
  const p = i.proposedVerdict;
  const what = d.kind === 'recheck-post' ? 're-check' : 'review';
  const proposes = p ? `J.O.B.S proposes ${p.verdict === 'approve' ? 'Approve' : 'Request Changes'}: ${p.why}.` : 'J.O.B.S has no verdict on it: you pick one.';
  const key = `${i.pr?.repo ?? i.item.ref.repo ?? ''}#${i.pr?.number ?? i.item.ref.number ?? ''}`;
  const over = (v: 'approve' | 'request-changes'): string | undefined => (p ? (p.verdict === v ? 'J.O.B.S proposes this verdict' : "Overrides J.O.B.S's verdict") : undefined);
  const verdict = (a: FocusAction, v: 'approve' | 'request-changes', extra: string): FocusAction => {
    const t = over(v);
    return { ...a, primary: p?.verdict === v, title: t ? `${t}. ${extra}` : extra };
  };
  return {
    title: i.item.state,
    label: 'Verdict',
    text: `The ${what} is drafted. ${proposes} Edit the text if you like; clear it to approve without a comment. Request Changes needs a comment. Pressing Approve or Request Changes posts it at once, with that verdict.`,
    editor: { id: VERDICT_TEXT_ID, key, text: d.body, label: `The ${what} text` },
    buttons: [
      verdict({ id: 'pr-approve', label: 'Approve', tone: 'green' }, 'approve', 'Posts the approval with this text as its comment, or with no comment when the text is empty.'),
      verdict({ id: 'pr-request-changes', label: 'Request Changes', tone: 'red' }, 'request-changes', 'Posts the request with this text: it needs one.'),
      { id: 'verdict-discard', label: 'Discard', title: 'Drops this draft. Nothing is posted; the pull request is as it was before Draft a review.' },
      { id: 'chat-open', label: 'Open the review chat' },
    ],
  };
}

/** Caveat 1: the two ways a drafted review (or re-check) is posted. */
export const VERDICT_BUTTONS: readonly FocusAction[] = [
  { id: 'pr-approve', label: 'Approve the PR' },
  { id: 'pr-request-changes', label: 'Request changes' },
];

/** Caveat 5: a ticket's PR group lists each PR with its own state; clicking one in the queue opens it. */
/** The pull requests of a ticket's group (its review agent row left out). */
export function groupPrs(item: QueueItem): QueueItem[] {
  return (item.children ?? []).filter((c) => c.kind === 'pr' || (c.kind === 'agent' && c.ref.number !== undefined));
}

/** what one click can do for a ticket's PRs: review the ones that still need it, merge the ones that are ready. */
export function groupWork(item: QueueItem): { total: number; toReview: QueueItem[]; toMerge: QueueItem[]; toKeep: QueueItem[] } {
  const prs = groupPrs(item);
  return {
    total: prs.length,
    toReview: prs.filter((c) => c.stateId === 'needs-review' || c.stateId === 're-review'),
    toMerge: prs.filter((c) => c.stateId === 'ready-to-merge'),
    toKeep: prs.filter((c) => c.stateId === 're-review' && c.keepsApproval === true),
  };
}

function groupTab(i: FocusInput): TabBody {
  const item = i.item;
  const prs = groupPrs(item);
  const tail = (r: string): string => r.toLowerCase().split('/').slice(-2).join('/');
  const open = (i.branches ?? []).filter((b) => b.ahead > 0 && !(i.groupRows ?? []).some((r) => tail(r.repo) === tail(b.repo) && r.headRef === b.branch));
  const branchRows: TabRow[] = open.map((b) => ({ text: b.branch, chip: 'No pull request yet', tone: 'blue', sub: [tail(b.repo), b.author ? `last commit by ${b.author}` : ''].filter(Boolean).join(' · ') }));
  return {
    rows: [...prs.map((c) => ({ text: `${c.key} ${c.title}`, chip: c.state, ...(c.tone ? { tone: c.tone } : {}), sub: c.meta })), ...branchRows],
    empty: 'No pull request is open for this ticket.',
    note: `${prs.length} open pull request${prs.length === 1 ? '' : 's'} name${prs.length === 1 ? 's' : ''} ${item.key}${open.length ? `, and ${open.length} branch${open.length === 1 ? '' : 'es'} with changes ${open.length === 1 ? 'has' : 'have'} none yet: the work is still going on` : ''}. One review covers them all; each pull request gets its own review posted.`,
  };
}

/** a check that neither passed nor failed (skipped, neutral) is not shown: only passing and not passing (and still running). */
export const isShownCheck = (conclusion: string | null): boolean => conclusion === null || !/^(skipped|neutral)$/i.test(conclusion);
const checkTone = (c: string | null): Tone => (c === 'success' ? 'green' : c === null ? 'blue' : /fail|error|timed|cancel|action_required|startup/i.test(c) ? 'red' : 'grey');

/** CI is per repo: each PR of the group passes or not; one that does not lists the checks that failed (the live status when read). */
function groupTestsTab(i: FocusInput): TabBody {
  const rows: TabRow[] = [];
  const groups: TabGroup[] = [];
  for (const c of groupPrs(i.item)) {
    const row = i.groupRows?.find((r) => r.repo === c.ref.repo && r.number === c.ref.number);
    const live = c.ref.repo !== undefined && c.ref.number !== undefined ? i.groupStatus?.[`${c.ref.repo}#${c.ref.number}`] : undefined;
    const ci = live?.ci ?? row?.ci;
    const failing = live ? live.checks.filter((k) => isShownCheck(k.conclusion) && checkTone(k.conclusion) === 'red').map((k) => k.name) : (row?.failingChecks ?? []);
    const running = live ? live.checks.filter((k) => k.conclusion === null).map((k) => k.name) : [];
    const chip = ci === 'passing' ? 'Passed' : ci === 'failing' ? 'Not passed' : ci === 'pending' ? 'Running' : ci === 'none' ? 'No checks' : 'Not read yet';
    const tone: Tone = ci === 'passing' ? 'green' : ci === 'failing' ? 'red' : ci === 'pending' ? 'blue' : 'grey';
    const rank = (k: { conclusion: string | null }): number => (checkTone(k.conclusion) === 'red' ? 0 : k.conclusion === null ? 1 : k.conclusion === 'success' ? 2 : 3);
    const checks: TabRow[] = live
      ? live.checks
          .filter((k) => isShownCheck(k.conclusion))
          .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
          .map((k) => ({ text: k.name, chip: k.conclusion === null ? 'Running' : k.conclusion === 'success' ? 'Passed' : checkTone(k.conclusion) === 'red' ? 'Failed' : k.conclusion, tone: checkTone(k.conclusion) }))
      : failing.map((name) => ({ text: name, chip: 'Failed', tone: 'red' as Tone }));
    if (!live && ci !== 'none') checks.push({ text: ci === 'passing' ? 'Every check passed (each one is listed once the status is read)' : 'The checks are listed once the status is read', tone: 'grey' });
    const repo = c.ref.repo ?? '';
    groups.push({
      id: `tests:${repo}#${c.ref.number ?? ''}`,
      title: `${repo.split('/').slice(-2).join('/')}${c.ref.number !== undefined ? `#${c.ref.number}` : ''}`,
      sub: c.title,
      chip,
      tone,
      rows: checks.length ? checks : [{ text: ci === 'none' ? 'This pull request has no checks.' : 'No check reported yet.', tone: 'grey' }],
    });
  }
  return { rows, groups, empty: 'No pull request is open for this ticket.' };
}

/**
 * a ticket's PR group asks in its own card, like a single PR: the buttons say what one click covers ("Review all 5" when none has
 * been reviewed, "Review remaining 3" once 2 have been; "Merge all 3" counts the ones ready to merge now). A button with nothing to cover is
 * not shown; with no button at all there is no card.
 */
export function groupActions(i: FocusInput): FocusAction[] {
  const w = groupWork(i.item);
  const out: FocusAction[] = [];
  if (w.toReview.length) out.push({ id: 'group-review', label: w.toReview.length === w.total ? `Review all ${w.total}` : `Review remaining ${w.toReview.length}`, primary: true, title: 'J.O.B.S reviews them together in depth, in the background: nothing is asked until the verdict, which shows on each pull request. Open the review chat any time.' });
  if (w.toKeep.length) {
    out.push({
      id: 'group-ignore-rereview',
      label: w.toKeep.length === 1 ? 'Ignore 1 re-review, keep approved' : `Ignore ${w.toKeep.length} re-reviews, keep approved`,
      title: `Keeps ${w.toKeep.map((c) => c.key).join(', ')} approved: your approvals still stand on GitHub, the new commits are let through until the next push. Nothing is posted.`,
    });
  }
  if (w.toMerge.length) {
    const data = w.toMerge.map((c) => `${c.ref.repo}#${c.ref.number}@${i.groupRows?.find((r) => r.repo === c.ref.repo && r.number === c.ref.number)?.headSha ?? ''}`).join(' ');
    out.push({ id: 'group-merge', label: `Merge all ${w.toMerge.length}`, primary: w.toReview.length === 0, data, title: `Merges ${w.toMerge.map((c) => c.key).join(', ')}, each checked again right before it is merged. Only your click merges.` });
  }
  return out;
}

/** The ticket's branches with changes and no pull request yet (the same rule as its Pull request tab). */
function openBranchesOf(i: FocusInput): NonNullable<FocusInput['branches']>[number][] {
  const tail = (r: string): string => r.toLowerCase().split('/').slice(-2).join('/');
  return (i.branches ?? []).filter((b) => b.ahead > 0 && !(i.groupRows ?? []).some((r) => tail(r.repo) === tail(b.repo) && r.headRef === b.branch));
}

/** GitHub's "open a pull request" page for a branch, its title filled in the J.O.B.S way (`[KEY] - title`). Undefined without the branch's page. */
export function newPrUrl(b: { branch: string; base?: string; url?: string }, title: string): string | undefined {
  const at = b.url ? b.url.indexOf('/tree/') : -1;
  if (!b.url || at < 0) return undefined;
  const range = b.base ? `${encodeURIComponent(b.base)}...${encodeURIComponent(b.branch)}` : encodeURIComponent(b.branch);
  return `${b.url.slice(0, at)}/compare/${range}?expand=1&title=${encodeURIComponent(title)}`;
}

/**
 */
function ownGroupCard(i: FocusInput): FocusDecision {
  const prs = groupPrs(i.item);
  const open = openBranchesOf(i);
  const broken = prs.filter((c) => c.stateId === 'ci-failed' || c.stateId === 'blocked');
  const deciding = prs.filter((c) => c.group === 'needs-you' && !broken.includes(c));
  const ready = prs.filter((c) => c.stateId === 'ready-to-merge' || c.stateId === 'reviewed');
  const running = prs.filter((c) => c.stateId === 'pipelines-running' || c.stateId === 'draft-running');
  const tone: Tone = broken.length ? 'red' : open.length || running.length ? 'blue' : deciding.length ? 'yellow' : 'green';
  const label = { red: 'Something is broken', blue: open.length ? 'Still in development' : 'Pipelines Running', yellow: 'Needs you', green: prs.length && ready.length === prs.length ? 'Reviewed' : 'Waiting for reviews', grey: '' }[tone as 'red' | 'blue' | 'yellow' | 'green'];
  const repoOf = (r: string): string => r.split('/').slice(-1)[0] ?? r;
  const parts = [
    `${prs.length} pull request${prs.length === 1 ? ' is' : 's are'} open`,
    open.length ? `${open.length} branch${open.length === 1 ? '' : 'es'} with changes ${open.length === 1 ? 'has' : 'have'} none yet (${open.map((b) => repoOf(b.repo)).join(', ')})` : '',
    broken.length ? `${broken.map((c) => `${c.key} ${c.state.toLowerCase()}`).join(', ')}` : '',
    running.length ? `${running.map((c) => c.key).join(', ')}: pipelines running` : '',
    deciding.length ? `${deciding.map((c) => `${c.key}: ${c.state.toLowerCase()}`).join(', ')}` : '',
  ].filter(Boolean);
  const title = `[${i.item.key}] - ${i.ticketTitle ?? i.item.title}`;
  const urls = open.map((b) => newPrUrl(b, title)).filter((u): u is string => !!u);
  const w = groupWork(i.item);
  const buttons: FocusAction[] = [];
  if (open.length || broken.length || deciding.length) {
    buttons.push({ id: 'group-resume', label: 'Resume', primary: true, title: `Opens Dev - ${i.item.key} and carries the remaining work on: the pipeline checks out and pulls the ticket's branches in every repository first, so it catches up with the pull requests already open.` });
  }
  const green = prs.filter((c) => c.stateId === 'pipelines-passed' && c.ref.repo && c.ref.number !== undefined);
  if (green.length) {
    const stillRunning = running.filter((c) => c.stateId === 'draft-running').length;
    buttons.push({
      id: 'group-pr-ready',
      label: green.length === 1 ? `Mark ${green[0]!.key} ready for review` : `Mark all ${green.length} ready for review`,
      data: green.map((c) => `${c.ref.repo}#${c.ref.number}`).join(' '),
      title: `gh pr ready for ${green.map((c) => c.key).join(', ')}: the drafts whose pipelines passed become ready for review, then ${i.item.key} is ordered to In Review.${stillRunning ? ` ${stillRunning} draft${stillRunning === 1 ? ' is' : 's are'} still running and ${stillRunning === 1 ? 'is' : 'are'} left as ${stillRunning === 1 ? 'it is' : 'they are'}.` : ''}`,
    });
  }
  const order = prs.find((c) => c.lifecycleId?.startsWith('offer-review:'));
  if (order) buttons.push({ id: 'life-accept', label: `Move ${i.item.key} to In Review`, primary: !buttons.length, data: order.lifecycleId!, title: `One Jira move for ${i.item.key}: its ${prs.length} pull request${prs.length === 1 ? '' : 's'} go${prs.length === 1 ? 'es' : ''} to In Review together.` });
  if (urls.length) buttons.push({ id: 'group-open-remaining', label: urls.length === 1 ? 'Open the remaining PR' : `Open remaining PRs (${urls.length})`, data: urls.join(' '), title: 'Opens GitHub\'s new pull request page for each branch that has none, its title filled in. You create them there.' });
  if (w.toMerge.length) buttons.push(...groupActions(i).filter((a) => a.id === 'group-merge').map((a) => ({ ...a, primary: !buttons.length })));
  return { title: i.item.state, label, tone, text: `${parts.join('; ')}.`, buttons };
}

function groupDecision(i: FocusInput): FocusDecision | undefined {
  if (i.ownTicket) return ownGroupCard(i);
  const w = groupWork(i.item);
  const acts = groupActions(i);
  const review = acts.filter((a) => a.id === 'group-review');
  const rest = acts.filter((a) => a.id !== 'group-review').map((a) => (a.id === 'group-merge' && !review.length && i.whole ? { ...a, primary: false } : a));
  const whole = wholeActions(i).map((a, n) => (n === 0 && !review.length ? { ...a, primary: true } : a));
  const buttons = [...review, ...whole, ...rest];
  const ready = i.record && i.record.finished && !i.record.responded && i.record.status !== 'running';
  if (ready) buttons.push({ id: 'agent-done', label: 'Done, clear it' });
  if (!buttons.length) return undefined;
  if (!review.length && !rest.length && !ready) return wholeCard(i, whole);
  const parts = [
    w.toReview.length ? `${w.toReview.length} of ${w.total} pull request${w.total === 1 ? '' : 's'} need${w.toReview.length === 1 ? 's' : ''} a review` : '',
    w.toKeep.length ? `${w.toKeep.length} of them you approved before the new commits` : '',
    w.toMerge.length ? `${w.toMerge.length} ${w.toMerge.length === 1 ? 'is' : 'are'} ready to merge` : '',
  ].filter(Boolean);
  const text = parts.length ? `${parts.join('; ')}.` : i.item.reason;
  return { title: i.item.state, text: ready && i.record?.result ? `${text} ${i.record.result}` : text, buttons };
}

/** the one branch a branch row or a pull request stands for (a PR: its head branch); undefined for a ticket or a group. */
function branchTarget(i: FocusInput): { repo: string; name: string; joined: boolean } | undefined {
  if (i.item.kind === 'branch' && i.item.mine) return undefined; // the person's own branch: nothing to join or take over
  if (i.item.kind === 'branch' && i.item.branch) return { repo: i.item.branch.repo, name: i.item.branch.name, joined: i.item.joined === true };
  if (i.item.kind === 'pr' && i.pr?.headRef) return { repo: i.pr.repo, name: i.pr.headRef, joined: i.whole?.branchJoined === true };
  return undefined;
}

/**
 */
function wholeActions(i: FocusInput): FocusAction[] {
  const w = i.whole;
  const b = branchTarget(i);
  const key = w?.key ?? (i.item.kind === 'branch' ? i.item.ref.key?.toUpperCase() : undefined);
  if (b && key) {
    const where = `${b.name} (${b.repo.split('/').slice(-2).join('/')})`;
    return [
      ...(b.joined ? [] : [{ id: 'branch-join', label: 'Join this branch', data: `${b.repo}#${b.name}`, title: `Pair on ${where} only, in its own worktree. Its owner keeps ${key}; nothing is reassigned.` }]),
      { id: 'branch-takeover', label: 'Takeover this branch', data: `${b.repo}#${b.name}`, title: `Assigns ${key} to you (Undo gives it back) and continues ${where} only; the ticket's other branches and pull requests stay as they are.` },
    ];
  }
  // The whole ticket only from the ticket or its collapsed item; a PR or a branch is never "everything".
  if (!w || (i.item.kind !== 'ticket' && i.item.kind !== 'prgroup') || (i.item.kind === 'ticket' && i.start?.phase === 'takeover' && isStoryFirst(i))) return [];
  return [
    ...(w.joined ? [] : [{ id: 'ticket-join', label: 'Join this ticket', data: w.key, title: `Pair on ${w.key} with its owner, in every repository with its PRs and branches. The owner keeps the ticket; nothing is reassigned.` }]),
    { id: 'ticket-takeover', label: 'Takeover everything', data: w.key, title: `Assigns ${w.key} to you (Undo gives it back) and continues it in every repository with its PRs and branches, on their branches.` },
  ];
}

/** a card of its own for Join and Take over when nothing else asks: whose the work is, and what each does. */
function wholeCard(i: FocusInput, whole: FocusAction[]): FocusDecision {
  const who = i.item.person ?? 'its owner';
  const key = i.whole?.key ?? i.item.key;
  const b = branchTarget(i);
  const joined = b ? b.joined : i.whole?.joined === true;
  const scope = b ? `branch ${b.name} only` : 'every repository with its pull requests and branches';
  return {
    title: i.item.state,
    label: joined ? `Joined · ${who} keeps it` : i.item.person ? `In progress by ${who}` : i.item.state,
    text: joined
      ? `You are pairing on ${b ? b.name : key} with ${who}, who keeps ${key}. Take it over to make it yours: ${scope}.`
      : `${key} is ${who === 'its owner' ? 'someone else' : who}'s. Join to pair on ${scope} (${who} keeps it), or take it over (${key} is assigned to you).`,
    buttons: whole.map((a, n) => ({ ...a, primary: n === 0 })),
  };
}

/** Join and Take over sit in the focus card (the item's own card, or one of their own), never in the header. */
function decisionWithWhole(i: FocusInput): FocusDecision | undefined {
  const d = decisionOf(i);
  if (i.item.kind === 'branch' || i.item.kind === 'prgroup') return d;
  const whole = wholeActions(i);
  if (!whole.length) return d;
  return d ? { ...d, buttons: [...d.buttons, ...whole] } : wholeCard(i, whole);
}

/**
 * Two clicks in one place. Revert first: J.O.B.S's memory of the ticket and its local work are wiped, the ticket stays yours and
 * In Progress. Then the same button reads Let Go: unassigned and back to Ready, where it was on the board. Each asks first, with the plan.
 */
const REVERT_LET_GO: FocusAction = { id: 'revert-letgo', label: 'Revert', title: 'Discards the ticket\'s local work (its worktrees and local branches) and wipes J.O.B.S\'s memory of it (run, plan, questions, research). The ticket stays assigned to you and In Progress. Asks first, with the exact list.' };
// One click, no Revert first
const LET_GO: FocusAction = { id: 'let-go', label: 'Let go', title: 'You are done with this ticket for now: its run ends, its local work (worktrees, local branches) is discarded and its chat archived. In Jira, a ticket you took goes back to Ready and to whoever had it; one you never took is left as it is. Asks first, with the exact list.' };
/** The ticket has a branch: a run's (with its worktree), or one with commits on GitHub. A revert discards the local ones. */
const hasBranch = (i: Pick<FocusInput, 'record' | 'branches' | 'reverted'>): boolean => !i.reverted && (!!i.record?.branch || !!i.record?.worktrees?.length || !!i.branches?.length);

/**
 *one or the other, never both. A ticket with a branch is Reverted (its local work discarded, it stays yours); one with none, Running or
 * Needs you, is let go.
 */
const letGoButtons = (i: Pick<FocusInput, 'item' | 'record' | 'branches' | 'reverted'>): FocusAction[] =>
  hasBranch(i) ? [REVERT_LET_GO] : i.item.group === 'running' || i.item.group === 'needs-you' ? [LET_GO] : [];

/** A ticket of the person's that was started (assigned and moved, or run), with no run going on and no pull request (a PR is its own item). */
function canLetGo(i: FocusInput): boolean {
  if (i.mode === 'po' || !i.item.ref.key || (i.item.kind !== 'ticket' && i.item.kind !== 'run')) return false;
  if (i.record?.status === 'running') return false;
  return !!i.reverted || i.record?.kind === 'run' || i.start?.phase === 'start' || i.start?.phase === 'started' || i.start?.phase === 'continue';
}

const OPEN_ITSM: FocusAction = { id: 'open-itsm', label: 'ServiceNow', title: 'Opens the ticket in ServiceNow' };

/** Stop on the row of ONE run that is going (several go side by side): it stops that run only; Stop all still stops everything. */
const RUN_STOP: FocusAction = { id: 'run-stop', label: 'Stop', title: 'Stops this run only, at its next step: nothing more is applied, committed, pushed or posted, and the other runs go on. Resume runs it again from where it is.' };

/** The item's own run is going: a pipeline run (running, or waiting on one of its questions) or an in-depth review in the background. */
export function hasStoppableRun(i: Pick<FocusInput, 'record' | 'ticketReview'>): boolean {
  const r = i.record;
  if (r?.kind === 'run' && (r.status === 'running' || (r.status === 'waiting' && !['stopped', 'promoted', 'live', OLD_INSTALL_GATE].includes(r.gate ?? '')))) return true;
  if (r?.kind === 'agent' && r.agent === 'review' && r.status === 'running') return true;
  return i.ticketReview?.background?.status === 'running';
}

/** Dev mode's Refine: the developers' technical refinement (feasibility, blockers, edge cases, prior work) in the ticket's Dev chat. */
const REFINE_DEV: FocusAction = { id: 'refine-dev', label: 'Refine', title: 'Technical refinement in its Dev chat, in the background: feasibility, blockers, edge cases, prior work (a ramp-up, a repository). Open in chat shows it' };

function actionsOf(i: FocusInput): FocusAction[] {
  if (i.itsm?.bare) {
    // B2b: an ITSM ticket with no Jira counterpart: ServiceNow instead of Jira, no Refine, nothing of Jira's to let go of.
    return [OPEN_ITSM, { id: 'chat-open', label: 'Open in chat' }];
  }
  const own = ownActions(i);
  const base = canLetGo(i) && !own.some((a) => a.id === REVERT_LET_GO.id || a.id === LET_GO.id) ? [...own, ...letGoButtons(i)] : own;
  const withStop = hasStoppableRun(i) ? [RUN_STOP, ...base] : base;
  // With a Jira counterpart the focus is the Jira ticket's own, with ServiceNow beside Jira and no Refine (the ITSM item owns the ticket).
  return i.itsm ? [OPEN_ITSM, ...withStop.filter((a) => a.id !== 'refine-po' && a.id !== REFINE_DEV.id)] : withStop;
}

function ownActions(i: FocusInput): FocusAction[] {
  const { item } = i;
  const out: FocusAction[] = [];
  if (item.kind === 'branch') {
    if (i.branchView?.url) out.push({ id: 'open-pr-url', label: 'Open on GitHub', data: i.branchView.url });
    return out;
  }
  if (item.kind === 'prgroup' && i.ownTicket) {
    out.push({ id: 'group-open-urls', label: 'Open on GitHub', title: `Opens all ${groupPrs(item).length} pull requests` });
    return out;
  }
  if (item.kind === 'prgroup') {
    out.push({ id: 'chat-open', label: 'Open the review chat' }, { id: 'group-open-urls', label: 'Open on GitHub', title: `Opens all ${groupPrs(item).length} pull requests` });
    return out;
  }
  if (item.kind === 'pr') {
    if (ownPr(i)) {
      out.push({ id: 'chat-open', label: 'Open in chat' }, { id: 'open-pr-url', label: 'Open on GitHub', ...(i.pr?.url ? { data: i.pr.url } : {}) });
      // B7b (13.6): a pull request of mine that names its ticket but is not recorded as delivered: Attach PR (the button carries the IDs).
      const key = ticketKeyOfPr(item.title, item.chat ?? '');
      if (key && item.ref.repo && item.ref.number !== undefined && !(i.record?.status === 'done' && i.record.stage === 'PR')) {
        out.push({ id: 'attach-pr', label: 'Attach PR', data: `${key} ${item.ref.repo}#${item.ref.number}`, title: `Attach this pull request to ${key} so it shows as delivered (a Jira link is optional and asks first)` });
      }
      return out;
    }
    if (i.ticketReview && !i.pendingPost) {
      out.push({ id: 'chat-open', label: 'Open the review chat' }, { id: 'open-pr-url', label: 'Open on GitHub', ...(i.pr?.url ? { data: i.pr.url } : {}) });
      return out;
    }
    out.push(...(i.pendingPost ? [] : [{ id: 'pr-review', label: 'Review' }]), ...(item.keepsApproval ? [IGNORE_REREVIEW] : []), { id: 'pr-recheck', label: 'Re-check' }, { id: 'chat-open', label: 'Open in chat' }, { id: 'open-pr-url', label: 'Open on GitHub', ...(i.pr?.url ? { data: i.pr.url } : {}) });
  } else {
    if (item.ref.key) {
      out.push(i.mode === 'po' ? { id: 'refine-po', label: 'Refine', title: 'The PO refinement in its PO chat, in the background' } : REFINE_DEV);
      if (i.docsRepo && i.mode !== 'po') out.push({ id: 'docs-full-run', label: 'Run full documentation', primary: true, data: i.docsRepo, title: 'Documents every source in scope (one model request each): shows what it will do and the cost first' }, { id: 'docs-settings', label: 'Documentation settings', data: i.docsRepo, title: 'Opens a chat to set what the full documentation covers and its pace, before you run it' });
      out.push({ id: 'chat-open', label: i.mode === 'po' ? 'Open in PO chat' : 'Open in chat' }, { id: 'open-jira', label: 'Jira' });
      // Jira's flag, set or taken off from here (asks first)
      out.push(item.flagged ? { id: 'flag-ticket', label: 'Remove flag', data: 'off', title: 'Take the flag off this ticket in Jira (asks first)' } : { id: 'flag-ticket', label: 'Flag', data: 'on', title: 'Flag this ticket in Jira as an impediment (asks first)' });
      if (i.story?.beforeYouStart.some((h) => h.kind === 'related-pr')) out.push({ id: 'linked-prs', label: 'Linked PRs' });
    } else {
      out.push({ id: 'chat-open', label: 'Open in chat' });
      if (canPromote(item)) out.push({ id: 'promote-adhoc', label: 'Promote to a ticket', primary: true }, { id: 'adhoc-close', label: 'Discard', primary: true, title: 'Discards this ad-hoc work: it leaves Running. Archiving its chat does the same; using the chat again brings it back.' });
    }
  }
  return out;
}

/** Only ad-hoc work with no ticket yet is promoted: not an agent row on a PR, and not work whose title or chat already names a key (`ABC-123`). */
export function canPromote(item: Pick<QueueItem, 'kind' | 'stateId' | 'ref' | 'title' | 'chat'>): boolean {
  if (item.ref.key || (item.kind !== 'adhoc' && item.stateId !== 'adhoc')) return false;
  return ticketKeyOfPr(item.title, item.chat ?? '') === undefined;
}

/** What a run is, in the header's words ("IN PROGRESS · YOU" in the design); an item without a run keeps its own state. */
export function headLine(record: Pick<WorkRecord, 'status'> | undefined, fallback: string): string {
  if (!record) return fallback;
  return record.status === 'done' ? 'Done' : record.status === 'failed' ? 'Failed' : 'In Progress';
}

/** The header's meta line: where it is (repo or project), what it is (the Jira type and status for a story, else the state), and who. CSS draws it UPPERCASE. */
function headOf(i: FocusInput): FocusHead {
  const { item } = i;
  const where = item.meta.split(' · ')[0] ?? '';
  const who = item.person ? (item.personRole === 'reporter' ? `opened by ${item.person}` : item.person) : item.kind === 'ticket' ? 'unassigned' : '';
  const what = i.record?.kind === 'run' ? [headLine(i.record, item.state)] : i.story ? [i.story.type, i.story.status] : [item.state];
  const meta = [where, ...what, ...(item.kind === 'pr' ? [] : [who])].filter(Boolean).join(' · ');
  const branch = i.record?.branch;
  const wts = i.record?.worktrees ?? [];
  const worktree = wts.length ? wts.map((w) => `worktree · ${wts.length > 1 ? `${w.repo}: ` : ''}${w.path}`).join('\n') : branch && i.record?.kind === 'run' ? 'worktree · its own folder, so your folder stays on its own branch' : undefined;
  return { meta, ...(branch ? { branch } : {}), ...(worktree ? { worktree } : {}) };
}

/**
 */
export function asChoiceCard(d: FocusDecision | undefined, i: Pick<FocusInput, 'gate'>): FocusDecision | undefined {
  if (!d || d.choice) return d;
  const g0 = i.gate;
  if (!(g0?.gateId && g0.runId) && !d.buttons.some((b) => WORDS_ACTS.has(b.id))) return d;
  const { editor, ...rest } = d;
  const shown = editor?.text.trim() && !rest.detail ? { detail: editor.text.trim(), detailMd: true } : {};
  const g = i.gate;
  const q = g?.gateId && g.runId ? questionOfShown(g) : undefined;
  const ref = g?.gateId && g.runId ? `["${g.runId}","${g.gateId}"` : undefined;
  const gateCard = q && ref && (g!.step === 'ask' || d.buttons.some((b) => b.data?.startsWith(ref)));
  if (gateCard) {
    const { options: _shownBefore, ...card } = rest;
    return { ...card, ...shown, choice: choiceOfQuestion(q), links: d.buttons.filter((b) => isNavAct(b.id)) };
  }
  const { choice, links } = choiceOfButtons(d.buttons);
  return { ...rest, ...shown, ...(choice ? { choice, links: links as FocusAction[] } : {}) };
}

export function buildFocus(i: FocusInput): FocusModel {
  const { item } = i;
  // B2b: a bare ITSM ticket is always story-first: it has no pipeline, no diff and no pull request to show tabs for.
  const storyFirst = isStoryFirst(i);
  // a branch someone else develops has no milestones of the ticket's pipeline.
  // A refinement run draws its own six stages (Context ... Post), never the Development pipeline's
  const plain = item.kind === 'branch' ? undefined : i.record?.kind === 'agent' && i.record.refine ? refineBar(i.record.refine, !!i.record.asks?.length || i.gate?.step === 'ask') : isChatJob(i.record) ? chatJobBarOf(i.record) : isReviewItem(item) ? reviewBarOf(item, i.record, dueCommitAt(i)) : barOf(i.record);
  // A Dev run's stages at or before where it is can be clicked to go back to them (cockpit/rewind.ts).
  const back = plain && !isReviewItem(item) && i.mode !== 'po' && i.record?.kind === 'run' ? rewindTargets(plain, { busy: i.record.status === 'running' }) : undefined;
  const bar = back?.size ? plain!.map((s) => (s.id && back.has(s.id) ? { ...s, rewind: back.get(s.id)! } : s)) : plain;
  // B2b: a consent card open on an ITSM ticket is the question of the moment; else the shipped decision (a Jira lifecycle order folded into the row shows here).
  // Every card's answers are a choice (radio buttons or a checklist, then Apply); an ITSM consent card keeps its own form.
  const decision = i.itsm?.decision ?? asChoiceCard(decisionWithWhole(i), i);
  const progress = progressOf(i.record, i.progressStep);
  const tabs: Record<TabId, TabBody> = { activity: activityTab(i), progress: { rows: [], empty: 'This step has no phases.' }, criteria: criteriaTab(i.story, i.doubleCheck, i.marks, i.checklist === true), diff: diffTab(i), tests: item.kind === 'prgroup' ? groupTestsTab(i) : testsTab(i), pr: item.kind === 'prgroup' ? groupTab(i) : prTab(i) };
  return {
    id: item.id,
    kind: item.kind,
    key: item.key,
    title: item.title,
    state: item.state,
    tone: item.tone,
    token: item.token,
    person: item.person,
    meta: item.meta,
    reason: item.reason,
    head: headOf(i),
    ...(i.story && i.story.criteria.rows.length
      ? {
          criteriaCount: {
            done: i.story.criteria.rows.filter((r, n) => (i.marks?.[n] ? i.marks[n]!.state === 'met' : r.done === true)).length,
            total: i.story.criteria.rows.length,
            marked: i.story.criteria.rows.some((r, n) => r.done !== undefined || i.marks?.[n] !== undefined),
          },
        }
      : {}),
    ...(bar ? { bar } : {}),
    ...(decision ? { decision } : {}),
    ...(i.story ? { story: storyBlock(i.story) } : {}),
    ...(storyFirst && i.start ? { start: i.start } : i.start && i.start.phase !== 'none' ? { start: i.start } : {}),
    ...(i.estimate ? { estimate: i.estimate } : {}),
    ...(i.credits && i.credits.credits > 0 ? { credits: i.credits } : {}),
    ...(i.itsm?.bare ? {} : i.doubleCheck ? { doubleCheck: doubleCheckBlock(i.doubleCheck) } : storyFirst ? { doubleCheckOffer: { running: i.doubleCheckRunning === true } } : {}),
    // A pull request ready to merge (or just merged) opens on its Pull request tab, where the Merge button now is
    tab: i.tab ?? (item.kind === 'pr' || item.kind === 'prgroup' || (i.merge && (i.merge.canMerge || i.merge.phase !== 'idle')) ? 'pr' : item.kind === 'branch' ? 'diff' : 'activity'),
    ...(storyFirst ? {} : { tabs }),
    ...(progress && !storyFirst ? { progress } : {}),
    actions: actionsOf(i),
    ...(i.chat ? { chat: i.chat } : {}),
    ...(i.merge ? { merge: i.merge } : {}),
    ...(i.itsm ? { itsm: { number: i.itsm.number, bare: i.itsm.bare, ...(i.itsm.jira ? { jira: i.itsm.jira } : {}), ...(i.itsm.sla ? { sla: i.itsm.sla } : {}), activity: itsmRows(i), actions: i.itsm.actions } } : {}),
    ...(i.busy ? { busy: i.busy } : {}),
    ...(i.message ? { message: i.message } : {}),
    ...(i.story?.url ? { url: i.story.url } : i.pr?.url ? { url: i.pr.url } : {}),
  };
}

// ------------------------------------------------------------------------------------------------------------------- the renderer

/**
 * The chevron before every collapsible's header (Dev's ticket groups and the PO sections, rows and lists alike):
 * Dev's chevron icon at its icon size, pointing right while closed and down while open (CSS turns it), in the muted text colour; the whole header row is
 * its hit area.
 */
export const SUMMARY_CHEV = '<i class="chev" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"></path></svg></i>';

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

const toneVar = (t: Tone | 'yellow' | 'green'): string => `tone-${t}`;

function button(a: FocusAction, cls = ''): string {
  return `<button type="button" class="act${a.primary ? ' primary' : ''}${a.tone ? ` toned ${toneVar(a.tone)}` : ''}${a.busy ? ' pressed' : ''}${cls ? ` ${cls}` : ''}" data-act="${esc(a.id)}"${a.data ? ` data-data="${esc(a.data)}"` : ''}${a.disabled || a.busy ? ' disabled' : ''}${a.busy ? ' aria-busy="true" data-busy="1"' : ''}${a.title ? ` title="${esc(a.title)}"` : ''}>${esc(a.label)}</button>`;
}

/** C2: the small Merge panel. Merge is enabled only while every status holds; after a merge, Move to Done shows the drafted note to approve or edit. */
export function renderMerge(v: MergeView | undefined, inTab = false): string {
  if (!v) return '';
  const id = esc(v.id);
  const checks = `<ul>${v.checks.map((c) => `<li class="${c.ok ? 'ok tone-green' : c.pending ? 'wait tone-blue' : 'no tone-red'}">${esc(c.text)}</li>`).join('')}</ul>`;
  const parts: string[] = [inTab ? '<div class="mergebox intab" aria-label="Merge">' : '<section class="mergebox" aria-label="Merge">'];
  if (v.phase === 'idle' || v.phase === 'checking' || v.phase === 'merging') {
    const working = v.phase === 'merging' || v.phase === 'checking';
    // In the Pull request tab the conditions are its rows; the Merge button appears once every one of them is green
    if (!inTab) parts.push('<h3>Merge</h3>', checks);
    if (!inTab || v.canMerge || working) parts.push(`<p class="row-actions">${button({ id: 'merge', label: working ? 'Merging…' : 'Merge', primary: true, disabled: !v.canMerge, busy: working, title: v.canMerge ? 'Merge this pull request now' : 'Merge is available only while every status above holds' }).replace('data-act="merge"', `data-act="merge" data-id="${id}" data-sha="${esc(v.headSha)}"`)}</p>`);
    else parts.push(`<p class="muted small">Merge appears here once every condition above is green.</p>`);
  } else {
    parts.push(`<h3>${esc(v.merged ?? 'Merged.')}</h3>`);
    if (v.noTicket) parts.push(`<p class="muted small">${esc(v.noTicket)}</p>`);
    if (v.moveToDone?.note && v.phase !== 'done') parts.push(`<p class="caution tone-yellow">${esc(v.moveToDone.note)}</p>`);
    if (v.moveToDone && v.phase === 'merged') parts.push(`<p class="row-actions">${button({ id: 'done-open', label: `Move ${v.moveToDone.key} to Done`, primary: !v.moveToDone.note }).replace('data-act="done-open"', `data-act="done-open" data-id="${id}"`)}</p>`);
    if (v.draft && (v.phase === 'draft' || v.phase === 'publishing')) {
      parts.push(`<p class="muted small">This note goes on ${esc(v.draft.key)} in plain language. Nothing is posted until you press Publish. Edit it if you like.${v.draft.why ? ` (${esc(v.draft.why)})` : ''}</p>`);
      parts.push(`<textarea id="merge-note" aria-label="The note for the ticket"${v.phase === 'publishing' ? ' disabled' : ''}>${esc(v.draft.text)}</textarea>`);
      parts.push(`<p class="row-actions">${button({ id: 'done-publish', label: v.phase === 'publishing' ? 'Publishing…' : 'Publish and move to Done', primary: true, busy: v.phase === 'publishing' }).replace('data-act="done-publish"', `data-act="done-publish" data-id="${id}"`)}${button({ id: 'done-cancel', label: 'Cancel', disabled: v.phase === 'publishing' }, 'quiet').replace('data-act="done-cancel"', `data-act="done-cancel" data-id="${id}"`)}</p>`);
    }
    if (v.doneMessage) parts.push(`<p role="status">${esc(v.doneMessage)}</p>`);
  }
  if (v.busy) parts.push(busyLine(v.busy));
  if (v.error) parts.push(`<p class="err tone-red" role="alert">${esc(v.error)}</p>`);
  parts.push(inTab ? '</div>' : '</section>');
  return parts.join('');
}

export function renderBar(bar: BarStage[]): string {
  const rw = (s: BarStage): string => (s.rewind && s.id ? ` rw" role="button" tabindex="0" data-act="rewind" data-data="${esc(s.id)}" title="${esc(s.rewind)}` : '');
  return `<ol class="bar" aria-label="Lifecycle">${bar.map((s) => `<li class="stage ${s.state}${rw(s)}"${s.state === 'current' || s.state === 'waiting' || s.state === 'failed' ? ' aria-current="step"' : ''}><i aria-hidden="true"></i><span>${esc(s.name)}</span></li>`).join('')}</ol>`;
}

/** The ONE button that changes in place: the label at the left, the 2-segment mark at the right (blue; it never turns grey while it waits). */
/** The start control's phases in which a ticket still shows its story first (nothing runs yet). */
const STORY_FIRST_PHASES: ReadonlySet<string> = new Set(['assign', 'assigning', 'start', 'starting', 'takeover', 'taking-over', 'continue', 'continuing', 'none']);
function isStoryFirst(i: FocusInput): boolean {
  return i.itsm?.bare ? !!i.story : !!i.story && i.start !== undefined && STORY_FIRST_PHASES.has(i.start.phase) && i.item.kind === 'ticket' && !i.record;
}

export function renderStart(v: StartView): string {
  if (v.phase === 'none') return '';
  const seg = [0, 1].map((n) => `<i class="seg${n < v.steps ? ' on' : ''}"></i>`).join('');
  return `<button type="button" class="start ${v.phase}" data-act="start-click" data-phase="${v.phase}"${v.disabled ? ' disabled aria-busy="true"' : ''}><span class="lab">${esc(v.label)}</span><span class="mark" aria-hidden="true">${seg}</span></button>`;
}

const GHOST_IDS = new Set(['life-decline', 'open-decisions', 'agent-done', 'gate-later', 'plan-discard', 'itsm-cancel', 'itsm-dismiss']);

function renderHint(h: StartHint): string {
  const tone = h.level === 'attention' ? 'yellow' : h.level === 'good' ? 'green' : 'grey';
  const act = h.action === 'open-pr' && h.ref ? { id: 'open-pr', label: `Open #${h.ref.number}`, data: `${h.ref.repo}#${h.ref.number}` } : undefined;
  return `<li class="hint ${toneVar(tone)}"><i class="dot" aria-hidden="true"></i><span class="ht">${esc(h.text)}</span>${act ? button({ ...act }, 'ghost') : ''}</li>`;
}

const CRITERIA_NOTE = 'The checker verifies the work against exactly this list. Criteria proposed by AI or inferred from the code show a "Confirm these criteria" button and count only once you confirm them.';

/** B2b: the SLA card (Board A): the binding clock, a thin track in the SLA tone with ticks at 50% and 75%, the response clock muted, the rule. */
export function renderSla(c: SlaCard | undefined, title = 'SLA'): string {
  if (!c) return '';
  const ticks = c.ticks.map((t) => `<b style="left: ${t}%"></b>`).join('');
  return `<section class="card slacard"><p class="lbl">${esc(title)}</p><div class="sla ${toneVar(c.tone)}"><div class="slat"><span>${esc(c.name)}</span><span class="mono tl">${esc(c.line)}</span>${c.response ? `<span class="lbl">${esc(c.response)}</span>` : ''}</div><div class="slam" aria-hidden="true"><i style="width: ${c.width}%"></i>${ticks}</div><p class="muted small">${esc(c.rule)}</p></div></section>`;
}

/** B2b: a bare ITSM ticket's story: its short description and description, then the SLA card where the acceptance criteria stand. */
function renderItsmStory(m: FocusModel): string {
  const s = m.story;
  if (!s) return '';
  const desc = s.description.trim();
  return [`<section class="card story"><span class="lbl">Story</span>${desc ? `<div class="desc note md ticket-text">${renderTicketText(desc)}</div>` : '<p class="muted">The ticket has no description.</p>'}</section>`, renderSla(m.itsm?.sla)].join('');
}

/** A row's text; with a whole text behind it (an ITSM comment or work note) it is focusable and the hover card shows that text. */
function rowText(r: TabRow): string {
  if (!r.full) return `<span class="rt">${esc(r.text)}</span>`;
  return `<span class="rt hasfull" tabindex="0">${esc(r.text)}<span class="rfull" role="tooltip">${esc(r.full)}</span></span>`;
}

/** B2b: the Activity card of a story-first ITSM item (its log and journal) with the ghost actions under it. A ticket with tabs shows both in its own tabs. */
function renderItsmActivity(m: FocusModel): string {
  const it = m.itsm;
  if (!it) return '';
  const rows = it.activity.length
    ? `<ul class="rows feed">${it.activity.map((r) => `<li class="${r.tone ? toneVar(r.tone) : ''}"><span class="tm mono">${esc(r.t ?? '')}</span>${rowText(r)}${r.chip ? `<span class="chip">${esc(r.chip)}</span>` : ''}</li>`).join('')}</ul>`
    : '<p class="muted">Nothing has happened on this ticket yet.</p>';
  const acts = it.actions.length ? `<p class="row-actions">${it.actions.map((a) => button(a, 'ghost')).join('')}</p>` : '';
  return `<section class="card tabscard"><nav class="tabs" role="tablist"><button type="button" role="tab" class="tab on" aria-selected="true" data-act="tab" data-data="activity">Activity</button></nav><div class="tabbody">${rows}${acts}</div></section>`;
}

function renderStory(m: FocusModel): string {
  const s = m.story;
  if (!s) return '';
  const desc = s.description.trim();
  const chip = s.criteria.find((c) => c.chip)?.chip ?? '';
  const crit = s.criteria.length
    ? `<ol class="crit">${s.criteria.map((c, n) => `<li class="${c.trust}${c.done ? ' done' : ''}"><span class="n mono">${n + 1}</span><span class="ct">${esc(c.text)}</span></li>`).join('')}</ol>`
    : '<p class="muted">No acceptance criteria are written on this ticket.</p>';
  const hints = s.hints.filter((h) => h.kind !== 'double-check');
  const dcBtn = m.doubleCheckOffer
    ? button({ id: 'double-check', label: m.doubleCheckOffer.running ? 'Double-checking…' : 'Double-check before starting', disabled: m.doubleCheckOffer.running })
    : m.doubleCheck
      ? button({ id: 'double-check-again', label: 'Check again' })
      : '';
  return [
    `<section class="card story"><span class="lbl">Story</span>${desc ? `<div class="desc note md ticket-text">${renderTicketText(desc)}</div>` : '<p class="muted">The ticket has no description.</p>'}</section>`,
    renderSla(m.itsm?.sla),
    `<section class="card"><div class="chead"><span class="lbl">Acceptance criteria</span>${chip ? `<span class="chip" title="${esc(s.criteria[0]?.trust === 'ticket' ? 'From the ticket' : 'Not the ticket’s own: confirm it')}">${esc(chip)}</span>` : ''}</div><p class="note2">${esc(CRITERIA_NOTE)}</p>${s.criteriaCaution ? `<p class="caution tone-yellow">${esc(s.criteriaCaution)}</p>` : ''}${crit}${s.criteriaActions.length ? `<p class="row-actions">${s.criteriaActions.map((a) => button(a)).join('')}</p>` : ''}</section>`,
    `<section class="card"><div class="chead"><span class="lbl">Before you start</span>${dcBtn}</div><p class="note2">An agent reads the story and its criteria against the code: ambiguities, which areas it touches, a test plan. Nothing is posted to Jira without asking.</p>${hints.length ? `<ul class="hints">${hints.map(renderHint).join('')}</ul>` : ''}</section>`,
  ].join('');
}

/** "After the check": the double-check's result on an amber (or, when it is clear, green) tint. */
function renderDoubleCheck(m: FocusModel): string {
  const d = m.doubleCheck;
  if (!d) return '';
  const ref = (q: string): { ref: string; text: string } => {
    const r = /^(AC\s?\d+)\s*[:\-–]\s*(.*)$/s.exec(q);
    return r ? { ref: r[1]!.replace(/\s/g, ''), text: r[2]! } : { ref: '', text: q };
  };
  const qs = d.questions.map(ref);
  const touch = d.files.length ? d.files.slice(0, 4) : d.areas.slice(0, 4);
  const touches = touch.length ? `Touches ${touch.map((x) => `<span class="mono">${esc(x)}</span>`).join(', ')}` : '';
  const plan = d.testPlan.length ? `test plan: ${d.testPlan.length} check${d.testPlan.length === 1 ? '' : 's'}` : '';
  const list = (title: string, items: string[]): string => (items.length ? `<h4>${esc(title)}</h4><ul class="plain">${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : '');
  return [
    `<section class="card dcard ${toneVar(d.tone)}">`,
    `<div class="chead"><i class="dot" aria-hidden="true"></i><span class="lbl tl">After the check · ${esc(d.label)}</span>${button({ id: 'dc-chat', label: 'Open in chat' }, 'ghost small')}</div>`,
    d.degraded ? `<p class="note2">${esc(d.degraded)}</p>` : '',
    d.fromCache ? '<p class="note2">Same as last time: the story has not changed.</p>' : '',
    qs.map((q) => `<div class="qa">${q.ref ? `<span class="mono ref">${esc(q.ref)}</span>` : ''}<span class="qt">${esc(q.text)}</span></div>`).join(''),
    touches || plan ? `<p class="note2">${[touches, plan].filter(Boolean).join(' · ')}</p>` : '',
    d.files.length || d.areas.length || d.testPlan.length ? `<details class="more2"><summary>Details</summary>${list('Likely areas', d.areas)}${list('Likely files', d.files.slice(0, 8))}${list('Suggested tests', d.testPlan)}</details>` : '',
    `<p class="row-actions">${d.canPostQuestions ? button({ id: 'post-questions', label: 'Post questions to Jira…' }) : ''}${button({ id: 'double-check-again', label: 'Check again' }, 'ghost')}${m.start && m.start.phase !== 'started' ? button({ id: 'start-anyway', label: 'Start anyway', primary: d.large }, d.large ? '' : 'ghost') : ''}</p>`,
    '</section>',
  ].join('');
}

function tabLabel(m: FocusModel, t: { id: TabId; label: string }): string {
  if (t.id === 'progress') {
    const c = m.progress?.steps.find((x) => x.selected)?.count;
    return c ? `${t.label} ${c}` : t.label;
  }
  // The merge conditions now live in the Pull request tab: how many hold, seen from any tab
  const mv = m.tabs?.pr.merge;
  if (t.id === 'pr' && mv && (mv.phase === 'idle' || mv.phase === 'checking' || mv.phase === 'merging')) return `${t.label} ${mv.checks.filter((c) => c.ok).length}/${mv.checks.length}`;
  if (t.id !== 'criteria' || !m.criteriaCount) return t.label;
  const c = m.criteriaCount;
  return c.marked ? `${t.label} ${c.done}/${c.total}` : `${t.label} ${c.total}`;
}

/** Words that start what someone else said inside a phase's detail: set apart as a quote. */
const SAID = /\s*(?:\(|\b)(The writer said:|The writer:|Its answer:|The writer's answer:|Reason:)\s*/;

/**
 * Long text as its head, then, opened, only the rest.
 * The head is the first sentence (40 to 240 characters), else the words up to `at`; never cut inside an inline code span.
 */
export function splitHead(x: string, at = 200): [string, string] {
  const t = x.trim();
  let cut = -1;
  for (const m of t.matchAll(/[.!?](?=\s)/g)) {
    if (m.index! + 1 < 40) continue;
    if (m.index! + 1 <= 240) cut = m.index! + 1;
    break;
  }
  if (cut < 0) {
    const words = t.slice(0, at).replace(/\s+\S*$/, '');
    cut = words.length > 20 ? words.length : Math.min(at, t.length);
  }
  // an odd number of backticks before the cut: the cut is inside a code span; move it past its end
  if ((t.slice(0, cut).match(/`/g)?.length ?? 0) % 2 === 1) {
    const end = t.indexOf('`', cut);
    cut = end < 0 ? t.length : end + 1;
  }
  return [t.slice(0, cut), t.slice(cut).trim()];
}

/** A long text folded: its head with a "…", and opened, the head stays and the rest follows (no repeat). */
export function foldText(x: string, cls: string, at = 200): string {
  const [head, rest] = splitHead(x, at);
  if (!rest) return `<p class="${cls}">${renderInline(head)}</p>`;
  return `<details class="${cls} pfold"><summary>${renderInline(head)}<span class="more" aria-hidden="true">…</span></summary><p class="cont">${renderInline(rest)}</p></details>`;
}

/** A phase's detail as readable prose: sentences in the body font; a list or a heading as markdown; another's words as a quote; long text folded. */
export function phaseProse(text: string): string {
  const t = text.trim();
  if (!t) return '';
  if (/\n\s*(?:[-*] |\d+\. |#)/.test(t)) return `<div class="pd md">${renderMarkdown(t)}</div>`;
  const m = SAID.exec(t);
  const own = (m ? t.slice(0, m.index) : t).trim().replace(/[(:]$/, '').trim();
  const quoted = m ? t.slice(m.index + m[0].length).replace(/\)\s*$/, '').trim() : '';
  const body = (x: string): string => (x.length <= 280 ? `<p class="pd">${renderInline(x)}</p>` : foldText(x, 'pd'));
  return `${own ? body(own) : ''}${quoted ? `<blockquote class="pq"><span class="lbl">${esc(m![1]!.replace(/:$/, ''))}</span>${body(quoted)}</blockquote>` : ''}`;
}

export function renderProgress(p: ProgressView): string {
  const chips = p.steps.map((c) => `<button type="button" class="pchip${c.selected ? ' on' : ''}${c.current ? ' cur' : ''} ${toneVar(c.tone)}" data-act="pstep" data-data="${esc(c.id)}" aria-pressed="${c.selected}">${esc(c.label)}${c.count ? ` ${esc(c.count)}` : ''}</button>`).join('');
  const partLine = (r: ProgressRow): string =>
    `<li class="prt ${toneVar(r.tone)}"><i class="dot" aria-hidden="true"></i><div class="pb">${r.files ? `<span class="pf mono">${esc(r.files)}</span>` : ''}${foldText(r.label, 'pg', 110)}${r.meta ? `<span class="pm mono">${esc(r.meta)}</span>` : ''}${r.text ? phaseProse(r.text) : ''}</div><span class="pill">${esc(r.pill)}</span></li>`;
  const rows = p.phases.length
    ? p.phases.map((r) => `<div class="phase${r.part ? ' part' : ''}${r.parts ? ' group' : ''} ${toneVar(r.tone)}"><div class="ph"><i class="dot" aria-hidden="true"></i>${r.part ? `<span class="pn">Part ${r.part.n} of ${r.part.of}</span>` : ''}<span class="pl">${renderInline(r.label)}</span>${r.parts ? `<span class="pc">${r.parts.filter((x) => x.status === 'done' || x.status === 'redone').length} of ${r.parts.length} parts done</span>` : ''}<span class="pill">${esc(r.pill)}</span></div>${r.meta ? `<p class="pm mono"${r.repoFull ? ` title="${esc(r.repoFull)}"` : ''}>${esc(r.meta)}</p>` : ''}${r.text !== undefined ? phaseProse(r.text) : r.detail ? phaseProse(r.detail) : ''}${r.parts ? `<ol class="prts">${r.parts.map(partLine).join('')}</ol>` : ''}</div>`).join('')
    : `<p class="muted">${esc(p.note ?? 'This step has no phases yet. They appear here as the step reports them.')}</p>`;
  const noteLine = p.phases.length && p.note ? `<p class="muted small">${esc(p.note)}</p>` : '';
  // One flow: the steps in order joined by arrows (a back arrow where the run went back), and its health above it
  const health = p.health ? `<div class="phealth ${toneVar(p.health.tone)}"><i class="dot" aria-hidden="true"></i><span>${esc(p.health.text)}</span></div>` : '';
  const node = (c: TrailChip, n: number): string => `${n ? `<span class="psep" aria-hidden="true">${c.back ? '↩' : '→'}</span>` : ''}<span class="chip ptrail ${toneVar(c.tone)}"${c.title ? ` title="${esc(c.title)}"` : ''}>${esc(c.label)}</span>`;
  const trail = p.trail.length ? `${health}<div class="ptrails"><span class="lbl">Flow</span>${p.trail.map(node).join('')}</div>` : health;
  return `${trail}<div class="pchips"><span class="lbl">Step</span>${chips}</div><p class="muted small">Phases come from the step's own output. Each finished phase is also logged in Activity.</p>${noteLine}<div class="phases">${rows}</div>`;
}

const CHECK_GLYPH: Readonly<Record<MarkState | 'none', string>> = { met: '✓', not: '✗', partial: '~', none: '' };
const CHECK_ARIA: Readonly<Record<MarkState | 'none', string>> = { met: 'true', not: 'false', partial: 'mixed', none: 'false' };

/** Caveat 4: one criterion's box. A click toggles your own mark (met / not met); the title says whose mark it is. */
function renderCheck(c: NonNullable<TabRow['check']>): string {
  const who = c.by ? ` (${MARK_BY[c.by]})` : '';
  const title = c.state === 'none' ? 'Not checked yet: click to mark it met' : `${c.state === 'met' ? 'Met' : c.state === 'partial' ? 'Partly met' : 'Not met'}${who}: click to ${c.state === 'met' ? 'mark it not met' : 'mark it met'}`;
  return `<button type="button" class="cbox s-${c.state}" role="checkbox" aria-checked="${CHECK_ARIA[c.state]}" data-act="crit-toggle" data-data="${c.idx}" title="${esc(title)}">${CHECK_GLYPH[c.state]}</button>`;
}

function renderTabs(m: FocusModel): string {
  if (!m.tabs) return '';
  const body = m.tabs[m.tab];
  const progressOn = m.tab === 'progress' && m.progress;
  const timed = body.rows.some((r) => r.t !== undefined);
  const rowHtml = (r: TabRow): string => `<li class="${r.tone ? toneVar(r.tone) : ''}${r.check ? ' checkrow' : ''}">${timed ? `<span class="tm mono">${esc(r.t ?? '')}</span>` : ''}${r.check ? renderCheck(r.check) : ''}${r.file ? `<button type="button" class="fileline${r.file.busy ? ' pressed' : ''}" data-act="diff-file" data-data="${esc(r.file.data)}"${r.file.busy || r.file.disabled ? ' disabled' : ''}${r.file.busy ? ' aria-busy="true" data-busy="1"' : ''} title="${r.file.busy ? 'Opening…' : `Open the changes of ${esc(r.text)}`}"><span class="rt mono">${esc(r.text)}</span><span class="add mono tone-green">+${r.file.added}</span><span class="del mono tone-red">-${r.file.removed}</span></button>` : rowText(r)}${r.chip ? `<span class="chip${r.tone ? ` ${toneVar(r.tone)}` : ''}">${esc(r.chip)}</span>` : ''}${r.action ? button(r.action, 'rowact') : ''}${r.sub ? `<span class="rs">${esc(r.sub)}</span>` : ''}</li>`;
  const list = (rs: readonly TabRow[]): string => `<ul class="rows${m.tab === 'activity' ? ' feed' : ''}">${rs.map(rowHtml).join('')}</ul>`;
  const groups = body.groups?.length
    ? body.groups.map((g) => `<details class="tgroup" data-key="${esc(g.id)}"><summary>${SUMMARY_CHEV}<span class="gt mono">${esc(g.title)}</span>${g.sub ? `<span class="gs">${esc(g.sub)}</span>` : ''}${g.added !== undefined ? `<span class="gn">${g.rows.length} file${g.rows.length === 1 ? '' : 's'}</span><span class="add mono tone-green">+${g.added}</span><span class="del mono tone-red">-${g.removed ?? 0}</span>` : ''}${g.chip ? `<span class="chip ${toneVar(g.tone ?? 'grey')}">${esc(g.chip)}</span>` : ''}</summary>${list(g.rows)}</details>`).join('')
    : '';
  const rows = body.rows.length ? list(body.rows) : groups ? '' : `<p class="muted">${esc(body.empty)}</p>`;
  return [
    '<section class="card tabscard">',
    '<nav class="tabs" role="tablist">',
    TABS.filter((t) => t.id !== 'progress' || m.progress).map((t) => `<button type="button" role="tab" class="tab${t.id === m.tab ? ' on' : ''}" aria-selected="${t.id === m.tab}" data-act="tab" data-data="${t.id}">${esc(tabLabel(m, t))}</button>`).join(''),
    '</nav>',
    `<div class="tabbody">${!progressOn && body.busy ? busyLine(body.busy) : ''}${progressOn ? renderProgress(m.progress!) : ''}${progressOn || !body.note ? '' : `<p class="muted small">${esc(body.note)}</p>`}${progressOn ? '' : rows + groups}${!progressOn && body.merge ? renderMerge(body.merge, true) : ''}${body.actions?.length ? `<p class="row-actions">${body.actions.map((a) => button(a, 'ghost')).join('')}</p>` : ''}</div>`,
    '</section>',
  ].join('');
}

/** Also the question on top of Flow mode, so the two screens never ask differently. */
export function renderDecision(m: FocusModel): string {
  const d = m.decision;
  if (!d) return '';
  // Each changed file opens in VS Code's diff editor, the real file of the run's worktree on the right
  const files = d.files?.length ? `<div class="dfiles">${d.files.map((f) => `<button type="button" class="dfile mono" data-act="gate-file" data-data="${esc(f.path)}" title="Open the change of ${esc(f.path)}"><span class="dp">${esc(f.path)}</span><span class="da">${esc(f.add)}</span><span class="dd tone-red">${esc(f.del)}</span></button>`).join('')}</div>` : '';
  const chatNote = m.chat && (d.links ?? d.buttons).some((b) => b.id === 'chat-open') ? `Answer in chat opens <span class="mono">${esc(m.chat.title)}</span> with this question loaded; VS Code shows the exact action for you to confirm.` : '';
  const foot = d.foot ? `<p class="dfoot">${esc(d.foot)}</p>` : '';
  const detail = d.detail ? (d.detailMd ? `<div class="note md">${renderMarkdown(d.detail)}</div>` : `<blockquote class="note">${esc(d.detail)}</blockquote>`) : '';
  // A question reads context first, then its answers; one answer is one button ("Proceed"), not a single radio and Apply
  const only = d.choice ? singleOption(d.choice) : undefined;
  if (d.choice) {
    return [
      `<section class="decision ${toneVar(d.tone ?? m.tone)}">`,
      `<p class="dl"><i class="dot" aria-hidden="true"></i><span class="lbl tl">${esc(d.label ?? 'Needs you')}</span></p>`,
      `<p class="dq${d.text.length > 140 ? ' long' : ''}">${esc(d.text)}</p>`,
      d.sub ? `<p class="lbl dsub">${esc(d.sub)}</p>` : '',
      detail ? `<div class="dsec"><p class="lbl dsec-h">Context</p>${detail}</div>` : '',
      files ? `<div class="dsec"><p class="lbl dsec-h">The change</p>${files}</div>` : '',
      only ? '' : `<div class="dsec"><p class="lbl dsec-h">${d.choice.select === 'many' ? 'Pick the ones to apply' : 'Your answer'}</p>${renderChoice(d.choice, d.text, m.id)}</div>`,
      foot,
      only
        ? `<p class="row-actions"><button type="button" class="act primary" data-act="${esc(only.act)}"${only.data !== undefined ? ` data-data="${esc(only.data)}"` : ''}${only.does ? ` title="${esc(only.does)}"` : ''}>${esc(onlyLabel(only))}</button>${(d.links ?? []).map((b) => button(b, 'ghost')).join('')}</p>${only.does ? `<p class="dfoot small">${esc(only.does)}</p>` : ''}`
        : `<p class="row-actions"><button type="button" class="act primary" data-act="choice-apply">${esc(d.choice.apply)}</button>${(d.links ?? []).map((b) => button(b, 'ghost')).join('')}</p>`,
      chatNote ? `<p class="dfoot small">${chatNote}</p>` : '',
      '</section>',
    ].join('');
  }
  return [
    `<section class="decision ${toneVar(d.tone ?? m.tone)}">`,
    `<p class="dl"><i class="dot" aria-hidden="true"></i><span class="lbl tl">${esc(d.label ?? 'Needs you')}</span></p>`,
    `<p class="dq${d.text.length > 140 ? ' long' : ''}">${esc(d.text)}</p>`,
    d.sub ? `<p class="lbl dsub">${esc(d.sub)}</p>` : '',
    files,
    d.options?.length
      ? `<ul class="dopts">${d.options.map((o) => `<li class="dopt${o.lead ? ' lead' : ''}"><span class="on mono">${esc(o.name)}</span>${o.lead ? '<span class="chip">ranked first by the evidence</span>' : ''}<span class="onote">${esc(o.note)}</span></li>`).join('')}</ul>`
      : '',
    detail,
    // The box says what it is for (it read as an empty, unexplained panel)
    d.editor ? `<label class="lbl dsub" for="${esc(d.editor.id)}">${esc(d.editor.label)}</label><textarea id="${esc(d.editor.id)}" class="vtext" data-key="${esc(d.editor.key)}" aria-label="${esc(d.editor.label)}" placeholder="Only if you send it back: what should change"${d.editor.autofocus ? ' data-autofocus="1"' : ''} spellcheck="true">${esc(d.editor.text)}</textarea>` : '',
    foot,
    `<p class="row-actions">${d.buttons.map((b) => button(b, GHOST_IDS.has(b.id) ? 'ghost' : '')).join('')}</p>`,
    chatNote ? `<p class="dfoot small">${chatNote}</p>` : '',
    '</section>',
  ].join('');
}

/** The one answer a choice has, drawn as its own button. */
export function singleOption(c: ChoiceView): ChoiceView['options'][number] | undefined {
  if (c.select !== 'one' || c.options.length !== 1) return undefined;
  const o = c.options[0]!;
  return o.disabled || o.items?.length ? undefined : o;
}

const GENERIC_LABELS = /^(apply|ok|approve|continue|go on)$/i;
/** The single button's label: the option's own words; a bare "Approve"-like label reads "Proceed". */
export function onlyLabel(o: { label: string }): string {
  return GENERIC_LABELS.test(o.label.trim()) ? 'Proceed' : o.label;
}

/**
 * The card's answers: radio buttons (one) or checkboxes (many), the recommended one picked to start with and marked; an option that needs the
 * person's words says it opens the chat; a checklist that goes with an option (the repos) sits under it. Apply (in the row under it) carries out the pick.
 */
export function renderChoice(c: ChoiceView, question: string, itemId?: string): string {
  const type = c.select === 'many' ? 'checkbox' : 'radio';
  const name = `dchoice-${c.options.map((o) => o.id).join('|').length}`;
  const opt = (o: ChoiceView['options'][number]): string => {
    const items = o.items?.length
      ? `<span class="ditems">${o.items.map((x) => `<label class="ditem"><input type="checkbox" class="ditem-pick" value="${esc(x.id)}"${x.checked ? ' checked' : ''}> <span class="il">${renderInline(x.label)}</span></label>`).join('')}</span>`
      : '';
    return [
      `<label class="dopt${o.recommended ? ' lead' : ''}${o.disabled ? ' off' : ''}${o.tone ? ` tone-${o.tone}` : ''}">`,
      `<input type="${type}" name="${name}" class="dpick" value="${esc(o.id)}" data-opt-act="${esc(o.act)}"${o.data !== undefined ? ` data-opt-data="${esc(o.data)}"` : ''} data-label="${esc(o.label)}"${o.recommended ? ' data-rec="1" checked' : ''}${o.words || o.id === 'jobs-stop' || o.act === 'gate-refuse' ? ' data-solo="1"' : ''}${o.disabled ? ' disabled' : ''}>`,
      `<span class="ol">${esc(o.label)}</span>`,
      o.recommended ? '<span class="ochips"><span class="chip">Recommended</span></span>' : '<span></span>',
      o.does ? `<span class="onote">${esc(o.does)}</span>` : '',
      items,
      o.words ? `<textarea class="owords" rows="3" aria-label="${esc(`${o.label}: your words`)}" placeholder="${esc(o.act === 'gate-replan' || /rewind|Planning/.test(o.label) ? 'What the new plan should change' : 'What should be done instead: it is sent with your answer')}" spellcheck="true"></textarea>` : '',
      '</label>',
    ].join('');
  };
  return `<fieldset class="dchoice" data-select="${c.select}"${itemId ? ` data-item="${esc(itemId)}"` : ''} data-q="${esc(c.question ?? question)}">${c.question && c.question !== question ? `<legend class="lbl dsub">${esc(c.question)}</legend>` : ''}${c.options.map(opt).join('')}</fieldset>`;
}

/** The actions a non-PR header carries; the rest sit under the tabs. */
const HEADER_IDS: ReadonlySet<string> = new Set(['chat-open', 'open-itsm', 'open-jira', 'group-open-urls', 'promote-adhoc', 'adhoc-close', 'branch-join', 'open-pr-url']);

/** The actions the header does not carry (Refine, Linked PRs...), as quiet buttons under the tabs. */
function renderExtras(m: FocusModel): string {
  if (m.kind === 'pr' || !m.tabs) return '';
  const rest = m.actions.filter((a) => !HEADER_IDS.has(a.id));
  return rest.length ? `<p class="row-actions">${rest.map((a) => button(a, 'ghost')).join('')}</p>` : '';
}

/** The focus title. 2026-10-27: ad-hoc work's title is a button: a click edits it in place (the page script), Enter renames it and its chat. */
function titleHtml(m: FocusModel): string {
  if (m.kind !== 'adhoc') return `<h2 class="ft">${esc(m.title)}</h2>`;
  return `<h2 class="ft"><button type="button" class="ft-rename" data-act="adhoc-rename-edit" title="Rename this ad-hoc work and its chat">${esc(m.title)}</button></h2>`;
}

/** "123 credits · $1.23", what the item has cost so far; the tooltip splits it into its chats and J.O.B.S's own calls. */
function creditsPill(c: ItemCredits | undefined): string {
  if (!c) return '';
  const parts = [
    c.chats ? `Chats: ${creditsText(c.chat)} (${c.chats} chat${c.chats === 1 ? '' : 's'}, as VS Code counts them)` : '',
    c.jobs > 0 ? `J.O.B.S's own model calls: ${creditsText(c.jobs)} (estimated)` : '',
    '100 credits = $1. Green under $5, yellow from $5, red from $25. Shown here only, never sent anywhere.',
  ].filter(Boolean);
  return `<span class="fcredits mono tone-${creditsTone(c.credits)}" role="note" title="${esc(parts.join('\n'))}" aria-label="${esc(`Spent so far: ${creditsText(c.credits)}, ${creditsUsd(c.credits)}`)}">${esc(creditsText(c.credits))} · ${esc(creditsUsd(c.credits))}</span>`;
}

function renderHeader(m: FocusModel): string {
  const storyFirst = !!m.story && !m.tabs;
  const order = m.kind === 'pr' ? [] : ['chat-open', 'open-itsm', 'open-jira', 'group-open-urls', 'promote-adhoc', 'adhoc-close', 'open-pr-url'];
  const rank = (id: string): number => (order.includes(id) ? order.indexOf(id) : order.length);
  const acts = storyFirst ? m.actions.filter((a) => a.id !== 'chat-open' && a.id !== 'linked-prs') : [...m.actions].sort((a, b) => rank(a.id) - rank(b.id));
  const head = m.kind === 'pr' || storyFirst ? acts : acts.filter((a) => HEADER_IDS.has(a.id));
  const btns = head.map((a, n) => button(a, (n === 0 && !storyFirst) || a.primary ? '' : 'ghost')).join('');
  const lines = [m.head.branch ? `<p class="mono hbranch">${esc(m.head.branch)}</p>` : '', ...(m.head.worktree ? m.head.worktree.split('\n').map((l) => `<p class="mono hwt">${esc(l)}</p>`) : [])].join('');
  // B3: the estimate stands on the action's own note line, coloured by its share of what is left (green under 40%, yellow 40 to 50%, red over 50%); red warns and never blocks.
  const est = m.start?.estimate ?? m.estimate;
  const estLine = est ? `<p class="startnote est tone-${est.tone}" role="status" title="${esc(est.title)}">${esc(est.text)}</p>` : '';
  const startNote = (m.start?.note ? `<p class="startnote" role="status">${esc(m.start.note)}</p>` : '') + estLine;
  // B2b: the pipeline chat of an ITSM item with a Jira counterpart is the Jira ticket's (`Dev - ABC-135`), not the ITSM number's.
  const devKey = m.itsm?.jira ?? m.key;
  const itsmNote =
    m.itsm?.bare && m.start && (m.start.phase === 'assign' || m.start.phase === 'assigning' || m.start.phase === 'start' || m.start.phase === 'starting')
      ? `<p class="note2">One button, two clicks in the same place: Assign to me, then Triage. Triage opens <span class="mono">ITSM - ${esc(m.key)}</span> beside this screen and triages it: the ticket, its journal, the code and related Jira. A defect becomes a Jira ticket in the mapped project and runs the normal pipeline; this item stays here with its SLA.</p>`
      : undefined;
  const explain =
    itsmNote !== undefined
      ? itsmNote
      : m.itsm?.bare
        ? ''
        : storyFirst && m.start && (m.start.phase === 'assign' || m.start.phase === 'assigning')
      ? `<p class="note2">One button, two clicks in the same place. The first assigns you and moves the ticket to In Progress (toast with Undo). The button then turns into Start: the agent makes the branch from main and opens <span class="mono">Dev - ${esc(devKey)}</span> beside this screen. Double-check in between if you like.</p>`
      : storyFirst && m.start && (m.start.phase === 'start' || m.start.phase === 'starting')
        ? `<p class="note2">Start makes the branch from main and opens <span class="mono">Dev - ${esc(devKey)}</span> beside this screen. Double-check first if you like.</p>`
        : storyFirst && m.start && (m.start.phase === 'takeover' || m.start.phase === 'taking-over')
          ? `<p class="note2">Someone else has this ticket. One button, two clicks in the same place. Takeover assigns it to you and moves it to In Progress (toast with Undo, which gives it back). The button then turns into Continue: the agent checks out the ticket's existing branch and pulls it, so the previous owner's work carries on, then researches, plans and develops as usual in <span class="mono">Dev - ${esc(devKey)}</span>.</p>`
          : storyFirst && m.start && (m.start.phase === 'continue' || m.start.phase === 'continuing')
            ? `<p class="note2">Continue checks out the ticket's existing branch and pulls it (Checkout &amp; Pull), then Research, Planning and the rest, in <span class="mono">Dev - ${esc(devKey)}</span> beside this screen.</p>`
            : '';
  return [
    '<section class="card fcard">',
    '<button type="button" class="back quiet" data-act="back" aria-label="Back to the queue">← Back</button>',
    '<div class="fhead">',
    `<div class="fhl"><p class="fk"><span class="mono key">${esc(m.key)}</span><span class="lbl">${esc(m.head.meta)}</span></p>${titleHtml(m)}${lines}</div>`,
    m.credits ? `<div class="fright">${creditsPill(m.credits)}${storyFirst ? '' : `<div class="fbtns">${btns}</div>`}</div>` : storyFirst ? '' : `<div class="fbtns">${btns}</div>`,
    '</div>',
    storyFirst ? `<div class="fbtns">${m.start ? renderStart(m.start) : ''}${btns}</div>${startNote}${explain}` : estLine,
    m.bar ? renderBar(m.bar) : '',
    '</section>',
  ].join('');
}

export function renderFocus(m: FocusModel | undefined): string {
  if (!m) return '<div class="empty-focus"><p class="big">Nothing selected</p><p class="muted">Pick an item in the queue. What needs you is at the top.</p></div>';
  return [
    `<article class="focus ${toneVar(m.tone)}" data-id="${esc(m.id)}">`,
    renderHeader(m),
    m.busy ? busyLine(m.busy) : '',
    m.message ? `<p class="msg" role="status">${esc(m.message)}</p>` : '',
    renderDecision(m),
    m.tabs?.pr.merge ? '' : renderMerge(m.merge),
    m.story && !m.tabs ? (m.itsm?.bare ? renderItsmStory(m) : renderStory(m)) : '',
    !m.tabs ? renderDoubleCheck(m) : '',
    // B2b: an ITSM item with tabs shows its SLA above them and its ghost actions under them; a story-first one has its Activity card instead.
    m.tabs ? renderSla(m.itsm?.sla) : '',
    renderTabs(m),
    m.tabs && m.itsm?.actions.length ? `<p class="row-actions">${m.itsm.actions.map((a) => button(a, 'ghost')).join('')}</p>` : '',
    !m.tabs ? renderItsmActivity(m) : '',
    renderExtras(m),
    m.chat ? `<p class="muted small chatline">Chat: ${esc(m.chat.title)}${m.chat.recorded ? '' : ' (opens once, then comes back to the same chat)'}</p>` : '',
    '</article>',
  ].join('');
}

// ------------------------------------------------------------------------------------------------------------------- the pane's buttons

/** One button of the Focus pane, as the queue's right-click menu repeats it, with what the page posts for it. */
export interface PaneAction extends FocusAction {
  /** The kind of action across items (intersections are by it): the act, or `start-click:<phase>` for the one Start control. */
  key: string;
  /** The Start control's phase (`start-click`). */
  phase?: string;
  /** Merge, Move to Done: the pull request the button names (`data-id`) and, for Merge, the head commit shown (`data-sha`). */
  target?: string;
  sha?: string;
}

/** The pane's buttons that are no action on the item: moving inside the pane (tabs, steps, a file, a criterion's box, the bar), or sending text typed in it. */
export const PANE_ONLY_ACTS: ReadonlySet<string> = new Set(['tab', 'pstep', 'diff-file', 'gate-file', 'crit-toggle', 'rewind', 'back', 'adhoc-rename-edit', 'pr-approve', 'pr-request-changes', 'plan-approve', 'itsm-confirm', 'gate-revise', 'gate-replan', 'gate-other', 'done-publish', 'journal-open', 'choice-apply', 'q-apply', 'q-words', 'q-say', 'gate-manual']);

/**
 * Every action button `renderFocus` draws for this model, in the pane's order (header, decision, merge, story, double-check, tabs, ITSM):
 * the one list the queue's right-click menu and the bulk actions are made from. Kept in step with the renderers above (focus.test.ts checks it).
 */
export function focusActionsOf(m: FocusModel): PaneAction[] {
  const out: PaneAction[] = [];
  const seen = new Set<string>();
  const add = (a: FocusAction, extra: Partial<PaneAction> = {}): void => {
    const p: PaneAction = { ...a, key: a.id, ...extra };
    const id = `${p.key}|${p.data ?? ''}|${p.target ?? ''}`;
    if (PANE_ONLY_ACTS.has(a.id) || seen.has(id)) return;
    seen.add(id);
    out.push(p);
  };
  const storyFirst = !!m.story && !m.tabs;
  if (storyFirst && m.start && m.start.phase !== 'none') add({ id: 'start-click', label: m.start.label, disabled: m.start.disabled }, { key: `start-click:${m.start.phase}`, phase: m.start.phase });
  for (const a of storyFirst ? m.actions.filter((x) => x.id !== 'chat-open' && x.id !== 'linked-prs') : m.actions) add(a);
  // A choice card draws its options (and its links), not its buttons: the menu offers what the pane offers
  const d = m.decision;
  if (d?.choice) {
    for (const a of d.links ?? []) add(a);
    for (const o of d.choice.options) add({ id: o.act, label: o.label, ...(o.data !== undefined ? { data: o.data } : {}), ...(o.disabled ? { disabled: true } : {}) });
  } else for (const a of d?.buttons ?? []) add(a);
  const v = m.merge;
  if (v && (v.phase === 'idle' || v.phase === 'checking' || v.phase === 'merging')) add({ id: 'merge', label: v.phase === 'merging' ? 'Merging…' : 'Merge', disabled: !v.canMerge }, { target: v.id, sha: v.headSha });
  else if (v) {
    if (v.moveToDone && v.phase === 'merged') add({ id: 'done-open', label: `Move ${v.moveToDone.key} to Done` }, { target: v.id });
    if (v.draft && (v.phase === 'draft' || v.phase === 'publishing')) add({ id: 'done-cancel', label: 'Cancel', disabled: v.phase === 'publishing' }, { target: v.id });
  }
  if (!m.tabs) {
    if (m.story && !m.itsm?.bare) {
      for (const a of m.story.criteriaActions) add(a);
      if (m.doubleCheckOffer) add({ id: 'double-check', label: m.doubleCheckOffer.running ? 'Double-checking…' : 'Double-check before starting', disabled: m.doubleCheckOffer.running });
      else if (m.doubleCheck) add({ id: 'double-check-again', label: 'Check again' });
      for (const h of m.story.hints) if (h.kind !== 'double-check' && h.action === 'open-pr' && h.ref) add({ id: 'open-pr', label: `Open #${h.ref.number}`, data: `${h.ref.repo}#${h.ref.number}` });
    }
    if (m.doubleCheck) {
      add({ id: 'dc-chat', label: 'Open in chat' });
      if (m.doubleCheck.canPostQuestions) add({ id: 'post-questions', label: 'Post questions to Jira…' });
      add({ id: 'double-check-again', label: 'Check again' });
      if (m.start && m.start.phase !== 'started') add({ id: 'start-anyway', label: 'Start anyway' });
    }
    for (const a of m.itsm?.actions ?? []) add(a);
  } else {
    for (const a of m.tabs[m.tab].actions ?? []) add(a);
    for (const a of m.itsm?.actions ?? []) add(a);
  }
  return out;
}
