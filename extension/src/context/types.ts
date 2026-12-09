// The master @jobs session's persisted state. One long-lived conversation whose state
// survives a window reload: mode, active tickets, the decisions log, the handoffs in flight and a rolling summary. `vscode`-free.

export type MasterMode = 'dev' | 'po';

/** The boundaries at which J.O.B.S proposes a compaction (item 5). */
export const COMPACTION_TRIGGERS = ['ticket-delivered', 'mode-switch', 'topic-shift', 'near-cap', 'idle-return'] as const;
export type CompactionTrigger = (typeof COMPACTION_TRIGGERS)[number];

export interface TicketState {
  key: string;
  /** The pipeline state in a few words: `planned`, `coding`, `checks passed`, `PR opened`, `delivered`. */
  stage: string;
  at: number;
}

export interface PendingItem {
  id: string;
  kind: 'decision' | 'approval';
  text: string;
  at: number;
}

export interface DecisionEntry {
  at: number;
  text: string;
  reason: string;
}

export type HandoffRole = 'dev-writer' | 'checker' | 'reviewer' | 'po-refiner' | 'docs';
export const HANDOFF_ROLES: readonly HandoffRole[] = ['dev-writer', 'checker', 'reviewer', 'po-refiner', 'docs'];

export type HandoffStatus = 'running' | 'done' | 'blocked' | 'failed';

/** A handoff as the master knows it: a short entry, never the transcript. */
export interface HandoffEntry {
  id: string;
  role: HandoffRole;
  ticket: string;
  status: HandoffStatus;
  startedAt: number;
  updatedAt: number;
  /** How many times this handoff was resumed instead of started cold. */
  resumed: number;
  /** The fixed report, short. Empty until the first milestone or the end. */
  report: string;
  /** The milestone reached last. */
  milestone?: string;
  /** One short note per milestone reached: the master hears about a milestone once, not about every agent event. */
  milestones: { name: string; at: number; note: string }[];
  /** Where the full transcript is on disk. */
  transcript: string;
  /** The goal the work was handed over with (for a PR review: `owner/repo#12`), so a dedicated chat can start or resume it. */
  goal?: string;
  /** Set once the handoff was opened in its own Copilot chat (Stage J item 12): the History title and how many turns were taken there. */
  chat?: { title: string; openedAt: number; turns: number };
  /** The session of the handoff's own chat, when J.O.B.S learnt it (chats/sessionIdentity.ts): `Uri.toString()` of its session resource. */
  sessionResource?: string;
  /** The session's id (the host's own, else the resource's last path segment). */
  sessionId?: string;
  /** Where the chat runs: `local` (VS Code's Local harness: sub-agent hand-off works), `copilot` (the agent host), or `unknown`. */
  harness?: 'local' | 'copilot' | 'unknown';
}

export interface LinkEntry {
  label: string;
  /** A file path (trace, report, transcript). */
  path: string;
}

/** One logged chat turn, kept for the compaction summary only. */
export interface TurnLogEntry {
  at: number;
  role: 'user' | 'assistant';
  text: string;
}

export interface SummaryState {
  text: string;
  at: number;
  /** Turns folded into this summary so far. */
  turns: number;
}

/** What `undo` of a compaction needs: the state before it. */
export interface CompactionRecord {
  at: number;
  trigger: CompactionTrigger;
  auto: boolean;
  /** `model` when the summary model wrote it; `mechanical` when the fallback did. */
  by: 'model' | 'mechanical';
  before: { summary: SummaryState | undefined; floor: number; anchor: string; turnLog: TurnLogEntry[] };
  undone?: boolean;
}

export interface MasterState {
  version: 1;
  sessionId: string;
  createdAt: number;
  lastActiveAt: number;
  mode?: MasterMode;
  autonomous: boolean;
  tickets: TicketState[];
  pending: PendingItem[];
  decisions: DecisionEntry[];
  handoffs: HandoffEntry[];
  preferences: string[];
  links: LinkEntry[];
  summary?: SummaryState;
  /** Replay floor: the usable chat history turns before this index are folded into the summary. */
  floor: number;
  /** Fingerprint of the last folded turn, so a floor from another chat is not applied. */
  anchor: string;
  /** Usable chat history turns seen on the last request (this turn's exchange included once it ends). */
  historyLen: number;
  /** Fingerprint of the newest turn counted in `historyLen`: the anchor a compaction folds up to. */
  lastHash: string;
  /** Last measured master context size, in tokens (the model's own count, else chars/4). */
  contextTokens: number;
  /** Re-inject the full template state before the next turn (activation, compaction). */
  injectPending: boolean;
  turnLog: TurnLogEntry[];
  compactions: CompactionRecord[];
  /** The territory (repo or file area) last worked in, for topic-shift detection. */
  territory?: string;
  /** The ticket the conversation was last about. */
  lastTicket?: string;
  /** Triggers the person declined in this window session: never proposed again until the next session. */
  declined: CompactionTrigger[];
  /** Window session counter, so `declined` can be cleared on activation. */
  windowSession: string;
}

export function emptyState(now: number, sessionId: string): MasterState {
  return {
    version: 1,
    sessionId,
    createdAt: now,
    lastActiveAt: now,
    autonomous: false,
    tickets: [],
    pending: [],
    decisions: [],
    handoffs: [],
    preferences: [],
    links: [],
    floor: 0,
    anchor: '',
    historyLen: 0,
    lastHash: '',
    contextTokens: 0,
    injectPending: true,
    turnLog: [],
    compactions: [],
    declined: [],
    windowSession: '',
  };
}
