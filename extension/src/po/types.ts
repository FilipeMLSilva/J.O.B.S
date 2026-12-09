// PO-mode story refinement (the design notes P4/P5): TS mirror of the wire
// shapes jobs-core/src/po_rpc.rs builds with `json!` (camelCase wrappers).
// Every decision about what may run lives in the sidecar; these types only
// describe what comes back.

/** Where a doc-filled option came from: file + heading anchor + the verbatim sentence. */
export interface PoCitation {
  file: string;
  anchor: string;
  heading: string;
  quote: string;
}

export interface PoOption {
  label: string;
  recommended: boolean;
  citation: PoCitation | null;
}

/** One stop: 2-4 options, the recommended one first, plus free text in the UI. */
export interface PoQuestion {
  id: string;
  prompt: string;
  context: string;
  options: PoOption[];
}

export interface PoProgress {
  answered: number;
  total: number;
}

/** Same shape as A7's `Answer` (`option` is 1-based). */
export type PoAnswer =
  | { kind: 'chosen'; option: number; why: string | null }
  | { kind: 'other'; text: string; why: string | null };

export interface PoAwaiting {
  status: 'awaiting_answer';
  sessionId: string;
  progress: PoProgress;
  question: PoQuestion;
}

export interface PoComplete {
  status: 'complete';
  sessionId: string;
  progress: PoProgress;
  storyText: string;
  logMarkdown: string;
  storyPath: string;
  logPath: string;
}

export interface PoRefused {
  status: 'refused';
  mode: string;
  reason: string;
}

export type PoState = PoAwaiting | PoComplete | PoRefused;

export interface OpenSession {
  sessionId: string;
  title: string;
  answered: number;
  total: number;
}

// --- P6: story creation (`J.O.B.S: Create story`) --------------------------

/** Where the first draft of a raw idea came from. */
export interface PoDraftInfo {
  source: 'model' | 'fallback';
  reason?: string;
}

/** A `po/create*` stop: same as a refine stop, plus the draft's origin on the first one. */
export type PoCreateAwaiting = PoAwaiting & { draft?: PoDraftInfo };

/** The finished story; `valid` is the sidecar's schema check (As a / I want / So that + G/W/T). */
export interface PoCreateComplete extends PoComplete {
  valid: boolean;
  problems: string[];
  draft?: PoDraftInfo;
}

export type PoCreateState = PoCreateAwaiting | PoCreateComplete | PoRefused;

export type WriteAction = 'create' | 'update';

/** What the PO decided to do with a finished story. `skip` never touches Jira. */
export type WriteChoice =
  | { kind: 'create'; projectKey: string }
  | { kind: 'update'; issueKey: string }
  | { kind: 'skip' };

export interface PoApproved {
  status: 'approved';
  approvalId: string;
  action: WriteAction;
  summary: string;
}

/** The only thing that can start a Jira write: handed out once per logged approval. */
export interface PoWriteGo {
  status: 'go';
  approvalId: string;
  action: WriteAction;
  projectKey: string | null;
  issueKey: string | null;
  summary: string;
  description: string;
}
