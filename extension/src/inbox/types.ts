// C1 (the design notes): the inbox's shapes and ports. Free of `vscode`; the
// production wiring is panel.ts. Rust (`inbox/group`) decides the grouping and
// the TASK-0000 flag; this side only fetches (gh for pull requests, the
// Atlassian MCP for tickets) and shows.

export interface PrDto {
  number: number;
  title: string;
  url: string;
  repo: string;
  branch?: string;
  author?: string;
}

export interface TicketRow {
  key: string;
  summary: string;
  status?: string;
  /** M6: Jira's own priority name, when the search returned it. */
  priority?: string;
  issuetype?: string;
  labels?: string[];
  kind: 'assigned' | 'new';
}

export interface InboxPr extends PrDto {
  /** `github`, or `ledger` for an unfinished ad-hoc run that was not in the fetched list. */
  source: string;
}

export interface InboxGroup {
  /** The ticket key, or `null` for the unlinked group (PRs with no `[KEY]` prefix). */
  key: string | null;
  prs: InboxPr[];
  tickets: TicketRow[];
  unfinished: boolean;
  flag: string | null;
}

export interface InboxCounts {
  prs_in: number;
  prs_grouped: number;
  prs_keyed: number;
  prs_unlinked: number;
  tickets: number;
}

/** The `inbox/group` answer. */
export interface InboxResult {
  groups: InboxGroup[];
  counts: InboxCounts;
  mode: string;
  prsHidden: string | null;
}

export interface InboxErrors {
  prs?: string;
  tickets?: string;
  unfinished?: string;
}

export interface InboxSnapshot {
  fetchedAt: number;
  result: InboxResult | undefined;
  /** What could not be fetched. A failed source is shown as failed, never as empty. */
  errors: InboxErrors;
  /** Set when the whole refresh was refused (degraded, stopped). */
  refused?: string;
}

export interface PrListPort {
  list(repo: string): Promise<PrDto[]>;
}

export interface TicketSearchPort {
  /** True when the tracker connection is already up, so an automatic fetch will not prompt for a token. */
  ready(): boolean;
  assigned(): Promise<TicketRow[]>;
  recentlyCreated(): Promise<TicketRow[]>;
}

export interface Clock {
  now(): number;
}

export interface TimerPort {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface InboxStatePort {
  lastFetch(): number | undefined;
  setLastFetch(ms: number): void;
}
