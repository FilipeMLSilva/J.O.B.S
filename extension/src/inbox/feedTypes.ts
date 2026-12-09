// The live inbox feed's shapes and ports. Free of `vscode`. The snapshots mirror
// `jobs-core/src/inbox_diff.rs` (Rust decides what changed; this side only reads
// `gh` and the Jira board and shows). Nothing in the feed calls a model.

export interface CommentSnap {
  id: number;
  user: string;
  mentionsMe: boolean;
  /** The file an inline review comment is on (issue comments have none). */
  path?: string;
  /** The comment this one replies to (same id space as `id`). */
  replyTo?: number;
}

export interface ReviewSnap {
  id: number;
  user: string;
  state: string;
}

export interface CheckSnap {
  name: string;
  /** `null` while the check is still running. */
  conclusion: string | null;
}

export interface PrSnap {
  /** `host/owner/name#number`. */
  key: string;
  /** `[host/]owner/name`, as `gh --repo` takes it. */
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  state: 'open' | 'closed' | 'merged';
  headSha: string;
  mine: boolean;
  reviewRequested: boolean;
  assigned: boolean;
  mentionAt: string | null;
  /** The head branch and the labels, kept for the `branch:` and `label:` ignore patterns (absent in an older snapshot). */
  headRef?: string;
  labels?: string[];
  comments: CommentSnap[];
  reviews: ReviewSnap[];
  checks: CheckSnap[];
  /** The checks are the pull request's own (runs started by hand or on a timer left out); a snapshot without it is read again once. */
  prChecksOnly?: boolean;
}

export interface TicketSnap {
  key: string;
  summary: string;
  status: string;
  assignee: string | null;
  url: string;
}

export interface FeedSnapshot {
  /** Absent when that source has never been read (or failed this time): never an empty record. */
  prs?: Record<string, PrSnap>;
  tickets?: Record<string, TicketSnap>;
}

export const EVENT_TYPES = [
  'new_commits',
  'new_comment',
  'review_requested',
  'changes_requested',
  'approved',
  'ci_failed',
  'ci_passed',
  'merged',
  'closed',
  'mentioned',
  'assigned',
  'status_changed',
  'ticket_added',
  'comment_addressed',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type Tone = 'needs_you' | 'good_news' | 'info';

export interface FileChange {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
}

/** One typed event from the sidecar's `inbox/diff`, with its template sentence. */
export interface FeedEvent {
  kind: 'pr' | 'ticket';
  item: string;
  type: EventType;
  title: string;
  url: string;
  actor: string | null;
  tone: Tone;
  count: number | null;
  from: string | null;
  to: string | null;
  commits: { sha: string; message: string; author: string }[];
  files: FileChange[];
  additions: number;
  deletions: number;
  compared: boolean;
  summary: string;
  /** A short label from the summarize model ("CI failed on lint"), when it gave a valid one. */
  name?: string;
  /** Backlog refine-first: a `ticket_added` for a ticket in the backlog that is worth refining. Set by `backlog/trigger.ts`, never by the sidecar. */
  backlog?: boolean;
}

export interface StoredEvent extends FeedEvent {
  /** When this poll saw it (ms). */
  at: number;
}

export interface DiffAnswer {
  events: FeedEvent[];
  compareNeeded: { item: string; repo: string; from: string; to: string }[];
  baseline: { prs: boolean; tickets: boolean };
}

export interface HttpState {
  /** `Last-Modified` of the last good `/notifications` answer. */
  notifLastModified?: string;
  /** The newest `updated_at` of a thread already looked at. */
  notifCursor?: string;
  /** `ETag` per request path. */
  etags: Record<string, string>;
}

export interface BoardTicket extends TicketSnap {
  sprint: boolean;
  /** `added`: created in the window. `updated`: changed in the window. */
  recent?: 'added' | 'updated';
  updated?: string;
  created?: string;
  priority?: string;
  /** M6: the priority's Jira id, and its place in Jira's own priority list (0 = the highest) out of how many: the queue colours a Backlog row by POSITION, because Data Center schemes are custom. */
  priorityId?: string;
  priorityPos?: number;
  priorityCount?: number;
  issuetype?: string;
  /** Who created it (the person a new backlog ticket names), labels and components: for the queue state and the ignore patterns. */
  reporter?: string;
  labels?: string[];
  components?: string[];
  /** Its Jira Team (`team:` in jobs.tickets.ignore); `null` when the site has a Team field and the ticket has none; absent when not read. */
  team?: { id: string; name: string } | null;
  /** Its status sits in a column PO mode's board reads as Ready (a Kanban board): Dev's Ready group. */
  ready?: boolean;
  /** not a row of the board's planning view: in none of its open sprints and not on its backlog, or an issue type the backlog
   * does not list (the Jira board section's "Hide ..." switches: Epics, Sagas, Tests). The queue shows it only when it is the person's or has a branch with changes. */
  offBacklog?: boolean;
  /** Flagged in Jira (an impediment). */
  flagged?: boolean;
}

export interface Board {
  fetchedAt: number;
  /** The Jira user the board was read as: the queue state names which tickets are yours. */
  me?: string;
  projectKey: string;
  tickets: BoardTicket[];
}

/** Everything the feed keeps on disk, in J.O.B.S storage. */
export interface FeedState {
  version: 1;
  snapshot: FeedSnapshot;
  events: StoredEvent[];
  /** Events with `at` after this are unread. */
  seenAt: number;
  http: HttpState;
  me: { github?: string; jira?: string };
  board?: Board;
  lastPollAt?: number;
  pollIntervalSec?: number;
  backoff: { until: number; attempts: number };
}

export function emptyState(): FeedState {
  return { version: 1, snapshot: {}, events: [], seenAt: 0, http: { etags: {} }, me: {}, backoff: { until: 0, attempts: 0 } };
}

export interface FeedStorePort {
  load(): Promise<FeedState | undefined>;
  save(state: FeedState): Promise<void>;
}

export interface FeedErrors {
  prs?: string;
  board?: string;
  diff?: string;
}

/** What the views show. */
export interface FeedView {
  fetchedAt: number | undefined;
  unread: number;
  /** Newest first. */
  events: StoredEvent[];
  prs: PrSnap[];
  board: Board | undefined;
  errors: FeedErrors;
  /** Set while backing off after a 403/429. */
  backoffUntil: number | undefined;
  refused?: string;
  seenAt: number;
}

export interface FocusPort {
  focused(): boolean;
}

export interface FeedSettings {
  focusedMinutes: number;
  unfocusedMinutes: number;
  sound: boolean;
  projectKey: string;
}

/** The PR side: `gh` only. */
export interface PrFeedPort {
  poll(input: { prs: Record<string, PrSnap> | undefined; http: HttpState; me?: string }): Promise<PrPollResult>;
  compare(repo: string, from: string, to: string): Promise<unknown>;
}

export interface PrPollResult {
  /** The whole PR snapshot after this poll. Absent only if nothing could be read. */
  prs: Record<string, PrSnap> | undefined;
  changed: boolean;
  http: HttpState;
  me: string | undefined;
  pollIntervalSec: number | undefined;
  /** PRs whose details could not be read this time (their old snapshot is kept). */
  failed: string[];
  /** How many `gh` requests answered 304 / 200. */
  stats: { notModified: number; ok: number };
}

/** The Jira side: the shared Atlassian connection. */
export interface BoardPort {
  ready(): boolean;
  /** `warning` is set when only part of the board could be read (for example no sprint on a Kanban project). */
  load(projectKey: string, now: number, knownMe?: string): Promise<{ tickets: BoardTicket[]; me?: string; warning?: string }>;
  issue(key: string): Promise<IssueDetail>;
}

export interface IssueDetail {
  key: string;
  summary: string;
  status: string;
  assignee: string | null;
  description: string;
  priority?: string;
  issuetype?: string;
  updated?: string;
}

export interface FeedSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/**
 * Thrown when GitHub refuses THIS account (a 403 that is not a rate limit: the token lacks a scope, the repo is not visible to it, SSO is
 * not authorised for it). It is NOT a `RateLimitError`: waiting does not fix it, so it starts no backoff. The message is plain.
 */
export class AccessDeniedError extends Error {
  constructor(
    readonly status: number,
    readonly host: string,
    /** `owner/name` when the request was for a repository. */
    readonly resource: string | undefined,
    /** GitHub said SSO (`x-github-sso`, or a SAML message). */
    readonly sso: boolean,
    /** GitHub's own words, shortened; may be empty. */
    detail: string,
    ssoUrl?: string,
  ) {
    super(
      `No access to ${resource ?? host} with this account: check the token's scopes or SSO.${ssoUrl ? ` Authorize the token for SSO at ${ssoUrl}.` : ''}${detail ? ` GitHub says: ${detail.slice(0, 160)}` : ''}`,
    );
    this.name = 'AccessDeniedError';
  }
}

/** Thrown when GitHub says to slow down (403 with a rate limit, or 429). */
export class RateLimitError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | undefined,
    readonly status: number,
  ) {
    super(message);
    this.name = 'RateLimitError';
  }
}
