// C6 (the design notes Stage C): the seams for the standup summary and the
// Jira worklog. Pure logic over narrow ports, tested with fakes; index.ts is
// the only file that imports `vscode`.

export interface StandupSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface StandupDegradedGate {
  refusalFor(needs: ('sidecar' | 'mcp')[]): string | undefined;
}

export interface StandupUi {
  /** Which period to cover; undefined when dismissed. */
  pickPeriod(title: string): Promise<PeriodKind | undefined>;
  showMarkdown(markdown: string): void;
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** Worklog drafts are waiting on the approval popup: point at it. */
  approvalWaiting(): void;
}

export type PeriodKind = 'today' | 'yesterday' | 'since-yesterday';

declare const approvedBrand: unique symbol;

/**
 * A worklog entry whose approval the sidecar confirmed from the decision
 * ledger. The brand makes it impossible to hand the poster an ad-hoc object:
 * the only producer is `StandupEngine.postApproved`, which builds it from a
 * `standup/authorized` answer and nothing else.
 */
export interface ApprovedWorklog {
  readonly [approvedBrand]: true;
  readonly decisionId: string;
  readonly key: string;
  readonly timeSpent: string;
  readonly minutes: number;
  /** ISO timestamp the work started, in the shape Jira's worklog accepts. */
  readonly startedIso: string;
  readonly comment: string;
  readonly runId: string;
}

/** Posts one worklog entry to Jira. Never called without an approved entry. */
export interface WorklogWriter {
  write(entry: ApprovedWorklog): Promise<void>;
}

/** The window the sidecar builds the standup over. */
export interface Window {
  sinceMs: number;
  untilMs: number;
  label: string;
}

export interface SummaryAnswer {
  text: string;
  entries: { key: string; startedMs: number; minutes: number; timeSpent: string; comment: string }[];
  unattributedMinutes: number;
  decisions: Record<string, number>;
  eventCount: number;
  modelRequests: number;
}

/** The decision kind of a worklog approval popup (C6). */
export const WORKLOG_DECISION_KIND = 'worklog_post';

export interface ProposeAnswer {
  status: string;
  message?: string;
  drafts: {
    decisionId: string;
    key: string;
    timeSpent: string;
    minutes: number;
    comment: string;
    /** The popup the sidecar raised; its `kind` is `worklog_post` (M4), never `review_post`. */
    decision?: { kind?: string };
  }[];
  alreadyPosted?: string[];
  unattributedMinutes?: number;
}

export interface AuthorizedAnswer {
  authorized: {
    decisionId: string;
    key: string;
    timeSpent: string;
    minutes: number;
    startedIso: string;
    comment: string;
    runId: string;
  }[];
  waiting: number;
  refused?: string;
}
