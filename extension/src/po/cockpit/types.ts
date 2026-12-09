// S1: the shapes of the PO cockpit surface (po/cockpit/). Free of `vscode`. What the focus panel and the Overview draw is DATA here, handed in by
// ports (a real Jira read in production, a fake in tests and in the E2E rig), so the render functions are pure and every dynamic string is escaped once, there.

import type { RefineMove, RefinePhase } from '../actions/types.js';
import type { TrackerTone } from '../tracker/types.js';

export type StageState = 'done' | 'current' | 'waiting';

/**
 * The PO lifecycle bar.Drafts, Refine by Devs (the
 * label every created ticket carries), Refined (the developers posted their technical refinement: the PO reads it), Ready (the board's Ready column).
 */
export const LIFECYCLE_STAGES = ['Drafts', 'Refine by Devs', 'Refined', 'Ready'] as const;

export interface ProjectCounts {
  backlog: number;
  ready: number;
  inProgress: number;
  inReview: number;
  done: number;
}

/** One project card of the Overview. `needYou` comes from the tracker, the counts from Jira (counts.ts). */
export interface OverviewProject {
  key: string;
  /** "checkout": Jira's project name, when known. */
  name?: string;
  counts: ProjectCounts;
  needYou: number;
}

export interface TimelineRow {
  /** "9 m", "1 h", "3 d". */
  when: string;
  who: string;
  text: string;
  /** Small chips at the right edge: Comment, Change, History, New. */
  tags: string[];
  tone?: TrackerTone;
  /** A change by someone: the field's value before and after (the row opens on the diff). */
  change?: { field: string; before: string; after: string };
  /** A comment cut short on its line: the whole text (the row opens on it). */
  full?: string;
}

export type EdgeState = 'settled' | 'inconclusive';

/** One place the research agent reads: code history, codebase, repo docs, Confluence, Jira. */
export interface ResearchPlace {
  label: string;
  detail: string;
  state: 'done' | 'now' | 'next' | 'failed';
}

/** One finding of a research run, as the panel shows it: plain words first, the citations (technical) under them. */
export interface FindingCard {
  id: string;
  /** "Contradiction", "Sources disagree"... */
  kind: string;
  severity: 'blocker' | 'should-fix' | 'note';
  title: string;
  /** What this means for the customer. */
  meaning: string;
  confidence: 'settled' | 'inconclusive';
  /** Technical lines, for the Evidence tab: `file:line - "quote"`, a commit, a ticket, a page. */
  evidence: string[];
  /** A proposed edit to a field that is not the intent, or a suggestion only the person can apply. */
  fix?: string;
  /** The fix is an edit the person can accept in one click (an ACC or an edge case), never the intent. */
  fixAcceptable?: boolean;
  /** The person overruled it, with a written reason the developers see. */
  overruled?: { by: string; reason: string };
}

/** One line of the Definition of Ready: what holds, or what is open and how to close it. No score. */
export interface ReadinessLineView {
  id: string;
  label: string;
  state: 'ok' | 'open';
  detail: string;
}

/** The Definition of Ready of a ticket or draft, as the panel lists it. */
export interface ReadinessView {
  ready: boolean;
  lines: ReadinessLineView[];
  /** What the research button does now: run it, run it again (a run exists), or nothing (it is running). */
  research: 'run' | 'rerun' | 'running';
  /** The person skipped research: their reason ("No reason given" when they gave none). */
  skipped?: string;
  /** How the last research ended when it did not finish (cancelled, refused, stopped, failed): the research row says it in place. */
  researchNote?: string;
}

/** The live research run on a ticket (S5 builds the engine; S1 draws whatever run state it is handed, and nothing when there is none). */
export interface ResearchRun {
  /** What it is looking for. */
  looking: string;
  /** Where it is now: "now in Confluence, 4 of 5 places". */
  where: string;
  places: ResearchPlace[];
  /** The question it is answering, and for whom. */
  asker?: string;
  question?: string;
  /** A line when what it found so far disagrees ("Docs and code disagree so far"). */
  caution?: string;
  /** S5a: the run is going (Evidence says "n so far"), or finished. */
  running?: boolean;
  /** Said when the answer is partial (Answer now, Stop, a place that failed, a cap). */
  partial?: string;
  /** How a run that did not finish ended (stopped, failed, the budget), for the research row's note; absent while it runs or when it finished. */
  ended?: string;
  /** "Sources read (n)": what was read, one line each, and the count line ("2 files, 3 docs, 1 ticket"). */
  sources?: { count: number; line: string; items: string[] };
  findings?: FindingCard[];
  /** Notes the PO should see (Confluence not connected, the code was not fetched). */
  notes?: string[];
  /** How many findings were dropped because their citations did not verify (counted, never shown as fact). */
  droppedLine?: string;
  /** The PO Research part the description carries (what research found that stands, the skip, the overrules), as it will be written. */
  description?: string;
  /** research's verdict on each edge case, in words ("2 settled, 1 for a developer"). */
  edgeLine?: string;
}

/** What a research run adds to a ticket's detail. */
export type PoResearchPatch = Pick<PoDetail, 'research' | 'evidence' | 'impact'>;

export interface EvidenceRow {
  ref: string;
  text: string;
}

/** What a "changed by someone" item shows: the agent's contextualisation first, then the before and after. */
export interface ChangeView {
  changeId: string;
  by: string;
  /** "1 h ago". */
  ago: string;
  field: string;
  headline: string;
  /** "History", "Changed", "Size", "ACCs", "Intent": the agent's rows, in this order. */
  found: { label: string; text: string }[];
  before: string;
  after: string;
  /** Under the diff: "Acceptance criterion 2 still says 140 characters." */
  caution?: string;
}

/** The developer's question (a comment or a question), with the suggestions the PO may send in one click. */
export interface QuestionView {
  text: string;
  waiting: string;
  suggestions: string[];
  /** A prefilled answer the PO may edit; never sent by itself. */
  draft?: string;
}

/** Everything the focus panel knows about one ticket (or draft), read from Jira and J.O.B.S's own state. */
export interface PoDetail {
  key: string;
  project: string;
  projectName?: string;
  title: string;
  issueType?: string;
  status?: string;
  statusTone?: TrackerTone;
  epic?: string;
  /** "Reporter" or "Asked by". */
  personRole?: string;
  person?: string;
  labels: string[];
  components: string[];
  priority?: string;
  /** Index into LIFECYCLE_STAGES of the current stage; LIFECYCLE_STAGES.length = all done (Ready). */
  stage: number;
  what?: string;
  /** The description as Jira stores it (the provenance footer left out): an Edit draft's check that nobody changed it meanwhile. */
  rawDescription?: string;
  /** Who validated What and Why, when: only a person's. */
  intent?: { who: string; when: string; source: string; improved?: boolean };
  why?: string;
  edge: { text: string; state: EdgeState }[];
  accs: string[];
  activity: TimelineRow[];
  decisions: { when: string; text: string }[];
  evidence: EvidenceRow[];
  question?: QuestionView;
  change?: ChangeView;
  /** The impact line under "What this means". */
  impact?: string;
  research?: ResearchRun;
  /** S5 finish: the Definition of Ready list (read with the detail). */
  readiness?: ReadinessView;
  /** The phases J.O.B.S noted for this ticket's refinement (the Progress tab's Refinement chip). */
  refinement?: RefinePhase[];
  /** The moves between those phases (the Progress tab's trail). */
  refinementTrail?: RefineMove[];
}

export type PoTab = 'what' | 'why' | 'edge' | 'accs' | 'class' | 'activity' | 'progress' | 'decisions' | 'evidence';
export const PO_TABS: readonly { id: PoTab; label: string }[] = [
  { id: 'what', label: 'What' },
  { id: 'why', label: 'Why' },
  { id: 'edge', label: 'Edge cases' },
  { id: 'accs', label: 'ACCs' },
  { id: 'class', label: 'Classification' },
  { id: 'activity', label: 'Activity' },
  { id: 'progress', label: 'Progress' },
  { id: 'decisions', label: 'Decisions' },
  { id: 'evidence', label: 'Evidence' },
];

export type OverviewSort = 'needs' | 'key';
export const SORT_LABEL: Readonly<Record<OverviewSort, string>> = { needs: 'Needs you first', key: 'Project key' };

/** "Filled from chat": what an action run in the chat just changed in the panel. */
export interface FilledFromChat {
  key: string;
  text: string;
  area?: string;
  at: number;
}
