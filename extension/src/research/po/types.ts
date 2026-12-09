// The shapes of PO research: the text under research, typed findings, citations, and the live state of a run. Pure data, no `vscode`.
// Fenced design rule (the design notes3-s5-brief.md): the PO is not the source of truth for how the system behaves, the code is; every claim carries a
// citation the verifier can check; "not found" and "inconclusive" are real answers.

/** The ticket text the PO wrote, as research reads it. The intent (What, Why) is the person's; research never writes it. */
export interface PoTicketText {
  key: string;
  /** The Jira project key (`SHOP`). */
  project: string;
  title: string;
  what: string;
  why: string;
  accs: string[];
  edgeCases: string[];
  components?: string[];
  epic?: string;
  /** The person confirmed What and Why (a draft's own record); undefined for a ticket made outside J.O.B.S. */
  intentConfirmed?: boolean;
  classificationSet?: boolean;
  /** One state per edge case, in order: a person's mark, or open. */
  edgeStates?: ('settled' | 'inconclusive' | 'open')[];
  /** The ticket carries the Refine by Devs tag. */
  refineByDevs?: boolean;
}

/** The five places research looks, in the order the live view draws them. */
export type PlaceId = 'code-history' | 'codebase' | 'repo-docs' | 'confluence' | 'jira-related';
export const PLACES: readonly PlaceId[] = ['code-history', 'codebase', 'repo-docs', 'confluence', 'jira-related'];
export const PLACE_LABEL: Record<PlaceId, string> = {
  'code-history': 'Code history',
  codebase: 'Codebase',
  'repo-docs': 'Repo docs',
  confluence: 'Confluence',
  'jira-related': 'Jira',
};

export const FINDING_KINDS = ['contradiction', 'sources-disagree', 'already-exists', 'duplicate', 'missing-edge-case', 'untestable-ac', 'scope', 'unknown-term', 'unsupported-claim'] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];
export type Severity = 'blocker' | 'should-fix' | 'note';
export type Confidence = 'settled' | 'inconclusive';

/** A reference to evidence. Every kind is checkable by code (`verifier.ts`), none is taken on trust. */
export type Citation =
  /** A file (code, test, config, doc, ADR) at the research commit, lines `line..endLine` containing `quote`. */
  | { kind: 'code'; path: string; line: number; endLine?: number; quote: string }
  /** A commit of the repository's history; `quote` (optional) is part of its subject. */
  | { kind: 'commit'; sha: string; quote?: string }
  /** A Jira ticket; `quote` (optional) is part of its summary, description or a comment. */
  | { kind: 'ticket'; key: string; quote?: string }
  /** A Confluence page by id; `quote` (optional) is part of its text. */
  | { kind: 'page'; id: string; quote?: string }
  /** What the PO wrote in this ticket (so a contradiction can show both sides). */
  | { kind: 'po-text'; quote: string }
  /** "Found nowhere": the verifier searches again in the places named. */
  | { kind: 'absence'; term: string; searched: ('code' | 'docs' | 'confluence')[] };

export interface FindingFix {
  /** A proposed edit to a NON-intent field (`acc`, `edgeCase`) or a suggestion for What/Why that only the person's door can apply. */
  field: 'what' | 'why' | 'acc' | 'edgeCase' | 'classification';
  text: string;
}

export interface Finding {
  /** Stable within a run: `<kind>:<short hash of the subject>`. */
  id: string;
  kind: FindingKind;
  severity: Severity;
  /** Plain language, customer terms, no jargon, no file names. */
  title: string;
  /** "What this means for the customer". */
  meaning: string;
  evidence: Citation[];
  confidence: Confidence;
  fix?: FindingFix;
  /** Who found it: the deterministic checks or the model. */
  by: 'rule' | 'model';
}

/** A finding the model proposed, before it is checked. Loose on purpose: it is untrusted. */
export interface RawFinding {
  kind?: unknown;
  severity?: unknown;
  title?: unknown;
  meaning?: unknown;
  confidence?: unknown;
  evidence?: unknown;
  fix?: unknown;
}

export type SourceState = 'next' | 'reading' | 'done' | 'failed';

export interface SourceRow {
  place: PlaceId;
  state: SourceState;
  /** One line: what was found, or "nothing found", or why it failed. */
  result: string;
  /** The main citation of the result (a file:line, a commit, a key, a page id), when there is one. */
  citation?: string;
  /** Blocks gathered. */
  blocks: number;
}

export type RunStatus = 'pending' | 'running' | 'answered-now' | 'stopped' | 'done' | 'budget-stopped' | 'failed';

export interface DroppedCount {
  unsupported: number;
  /** Findings that rested only on a document a newer decision superseded. */
  stale: number;
  /** Plain reasons for the log (never shown as fact). */
  reasons: string[];
}

/**
 * research's verdict on one edge case of the ticket (`n`, 1-based, and its
 * text when researched). `settled` only when a cited source decides it and the citation checks out; anything else is `inconclusive`. `why` is plain words;
 * `place` the place to look (a file and line, a ticket, a page).
 */
export interface EdgeVerdict {
  n: number;
  text: string;
  state: Confidence;
  why: string;
  place?: string;
}

export interface RunSnapshot {
  ticket: string;
  /** A verdict per edge case of the text researched (absent: none were asked, or an older run). */
  edges?: EdgeVerdict[];
  status: RunStatus;
  /** True when the findings come from a run that did not finish (Answer now, Stop, budget). */
  partial: boolean;
  /** "Looking for: ..." */
  looking: string[];
  /** The place being read now, 1-based, and the total (`now in <source>, k of n places`). */
  now?: { place: PlaceId; k: number; n: number };
  rows: SourceRow[];
  /** The growing evidence list: one numbered line per place that found something, with its citation (frame: "Evidence 3 so far"). */
  evidence: { n: number; citation: string; text: string }[];
  evidenceCount: number;
  findings: Finding[];
  dropped: DroppedCount;
  /** The amber line while sources disagree. */
  disagreement?: string;
  /** What was read, by citation (frame: "Sources read (6)"), and the one-line count ("2 files, 3 docs, 1 ticket"). */
  sourcesRead: string[];
  sourcesLine: string;
  /** Said when a source could not run or a note matters (Confluence not connected, the code was not fetched). */
  notes: string[];
  modelCalls: { planned: number; used: number };
  /** Why the run stopped early, in words. */
  stoppedBecause?: string;
  startedAt: number;
  finishedAt?: number;
}
