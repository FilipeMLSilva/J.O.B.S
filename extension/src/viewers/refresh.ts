// The Refresh button of the PRs Viewer and the Ticket Viewer, as a small state machine with no `vscode` in it.
//
// - One fetch at a time: a second click while one is running (or a double click) joins it; it never starts a second.
// - It respects a backoff: while GitHub (or Jira) said "wait", a click does no network at all and says until when.
// - A failure is a failure: `failed` carries the reason, the data on screen is kept (never replaced by an empty page), and a
//   sanitised report goes through the resilience path.
// - "Last updated" moves only when a fetch finished, even if it found nothing new (a 304 still updates it).
// - It never blocks: `trigger` returns a promise nobody has to await, and it never throws.
// - Stage S3: every trigger names its SOURCE. `manual` (the freshness button, `jobs.*.refresh`) and `open` (the page opening)
//   ignore the 60 s gap; `focus` (the panel or the window came back) and `timer` are skipped when a fetch started or finished less
//   than `minGapMs` ago. A backoff beats every source, and a trigger while a fetch runs joins it (single flight) whatever its source.

import { backoffDelay } from '../inbox/cadence.js';
import { RateLimitError, type FeedView } from '../inbox/feedTypes.js';
import type { ResilienceEvent } from '../resilience/report.js';
import type { PrListing } from './types.js';

export type TriggerSource = 'manual' | 'open' | 'focus' | 'timer';

/** Two focus refreshes are at least this far apart. */
export const FOCUS_GAP_MS = 60_000;
/** The data is "Stale" after this long without an update. */
export const STALE_AFTER_MS = 5 * 60_000;

export interface RefreshState {
  busy: boolean;
  /** When the last fetch finished (ms). For data painted from the disk cache: when that data was read. */
  lastUpdated?: number;
  /** True while the page shows data from the disk cache that no fetch of this session has confirmed. */
  fromCache?: boolean;
  /** Why the last refresh failed. Cleared by the next one that works. */
  failed?: string;
  /** Set while a backoff holds: no fetch is made before this time (ms). */
  waitUntil?: number;
}

export interface RefreshDeps {
  /** `prs` or `tickets`: the subject of the report. */
  name: 'prs' | 'tickets' | 'itsm' | 'budget';
  /** The one on-demand fetch. It throws on failure; an error carrying `retryAfterMs` is a rate limit. */
  load(): Promise<void>;
  /** A backoff already in force (GitHub's `Retry-After`), or undefined. */
  backoffUntil?: () => number | undefined;
  now: () => number;
  /** The gap `focus` and `timer` triggers keep after the last fetch. Default 60 s. */
  minGapMs?: number;
  report?: (event: ResilienceEvent) => void;
  onChange?: (state: RefreshState) => void;
  /** S0: false while the window is in the other mode. Then only a `manual` trigger fetches; `open` / `focus` / `timer` do nothing. Absent: always active. */
  active?: () => boolean;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The first line of a failure, cut to one short line. */
export function briefFailure(text: string, max = 160): string {
  const line = (text.split('\n').find((l) => l.trim()) ?? text).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

/** Why a read failed, in words the person can act on. A message J.O.B.S already wrote in plain words is kept; a technical one (an HTTP
 * status, a socket code, a URL, a long dump) is translated, or cut to its first line when it is not known. */
export function plainCause(raw: string, service = 'The server'): string {
  const technical = raw.length > 120 || raw.includes('\n') || /HTTP \d{3}|\bE[A-Z]{4,}\b|https?:\/\/|[{}]|getaddrinfo|fetch failed|socket hang up|gh auth login|Bad credentials|Could not resolve to a Repository/.test(raw);
  if (!technical) return raw.trim();
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|fetch failed|getaddrinfo|socket hang up|network/i.test(raw)) return `${service} could not be reached (network or VPN?)`;
  if (/HTTP 401|Bad credentials|gh auth login|not logged in|authentication/i.test(raw)) return `${service} sign-in has expired: sign in again`;
  if (/HTTP 403|forbidden|\bSAML\b|\bSSO\b/i.test(raw)) return 'access was refused';
  if (/HTTP 404|Not Found|Could not resolve to a Repository/i.test(raw)) return 'not found, or no access';
  if (/HTTP 5\d\d|Bad Gateway|Service Unavailable/i.test(raw)) return `${service} had a server error`;
  return briefFailure(raw, 100);
}

export class RefreshController {
  private current: RefreshState = { busy: false };
  private inflight: Promise<RefreshState> | undefined;
  private attempts = 0;
  /** Fetches started, for tests and the report. */
  fetches = 0;
  /** Triggers skipped because of the gap, for tests. */
  skipped = 0;
  /** Triggers skipped because the window is in the other mode, for tests. */
  gated = 0;
  private lastStartedAt: number | undefined;

  constructor(private readonly deps: RefreshDeps) {}

  get state(): RefreshState {
    return { ...this.current };
  }

  private set(patch: Partial<RefreshState>): void {
    this.current = { ...this.current, ...patch };
    for (const k of Object.keys(patch) as (keyof RefreshState)[]) if (patch[k] === undefined) delete this.current[k];
    this.deps.onChange?.(this.state);
  }

  /**
   * A credential, a host or a setting changed, so the failure on screen and the wait in force describe a world that is gone.
   * They are cleared, and so is the 60 s gap (a fix must show on the next refresh, a focus one included, not after the backoff).
   * The data on screen stays; nothing is fetched here.
   */
  reset(): void {
    this.attempts = 0;
    this.lastStartedAt = undefined;
    this.set({ failed: undefined, waitUntil: undefined });
  }

  /** A read made by the page opening (not by the button) also counts as an update. */
  markUpdated(at: number): void {
    this.set({ lastUpdated: at, fromCache: undefined });
  }

  /** The page was painted from the disk cache, read at `at`: the data is on screen but not confirmed (so it reads "Stale"). */
  seedFromCache(at: number): void {
    if (this.current.lastUpdated === undefined || this.current.fromCache) this.set({ lastUpdated: at, fromCache: true });
  }

  /**
   * Starts a refresh, or joins the one that runs, or (for `focus` and `timer`) does nothing because the last fetch is too recent.
   * Never throws, never blocks the caller.
   */
  trigger(source: TriggerSource = 'manual'): Promise<RefreshState> {
    if (this.inflight) return this.inflight;
    if (source !== 'manual' && this.deps.active && !this.deps.active()) {
      this.gated++;
      return Promise.resolve(this.state);
    }
    if ((source === 'focus' || source === 'timer') && this.withinGap()) {
      this.skipped++;
      return Promise.resolve(this.state);
    }
    this.inflight = this.run().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  /** True when a fetch started or finished less than the gap ago. An unconfirmed cache does not count as recent. */
  private withinGap(): boolean {
    const gap = this.deps.minGapMs ?? FOCUS_GAP_MS;
    const now = this.deps.now();
    const finished = this.current.fromCache ? undefined : this.current.lastUpdated;
    const last = Math.max(finished ?? -Infinity, this.lastStartedAt ?? -Infinity);
    return Number.isFinite(last) && now - last < gap;
  }

  private async run(): Promise<RefreshState> {
    const now = this.deps.now();
    const until = Math.max(this.current.waitUntil ?? 0, this.deps.backoffUntil?.() ?? 0);
    if (until > now) {
      this.set({ waitUntil: until, busy: false });
      return this.state;
    }
    this.set({ busy: true, waitUntil: undefined });
    this.fetches++;
    this.lastStartedAt = now;
    try {
      await this.deps.load();
      this.attempts = 0;
      const held = this.deps.backoffUntil?.() ?? 0;
      // The fetch ended in a wait (a 429 was just answered): nothing was read, so "last updated" stays where it was.
      if (held > this.deps.now()) this.set({ busy: false, failed: undefined, waitUntil: held });
      else this.set({ busy: false, failed: undefined, lastUpdated: this.deps.now(), fromCache: undefined });
    } catch (err) {
      const retry = (err as { retryAfterMs?: unknown } | null)?.retryAfterMs;
      const limited = err instanceof Error && err.name === 'RateLimitError';
      this.attempts++;
      if (limited) {
        const until2 = this.deps.now() + backoffDelay(this.attempts, typeof retry === 'number' ? retry : undefined);
        this.set({ busy: false, failed: briefFailure(message(err)), waitUntil: until2 });
      } else {
        this.set({ busy: false, failed: briefFailure(message(err)) });
      }
      try {
        this.deps.report?.({ kind: 'inbox_poll_backoff', outcome: limited ? 'fell-back' : 'gave-up', attempts: this.attempts, subject: this.deps.name, via: limited ? 'stale-cache' : 'none', stage: limited ? 'rate-limit' : 'viewer-refresh', sample: message(err) });
      } catch {
        // Reporting never breaks what it reports on.
      }
    }
    return this.state;
  }
}

/** "14:03:22", the time shown next to Refresh. */
export function clockLabel(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** The line next to the Refresh button (1.5.0 wording; the viewers now use `freshness`). */
export function refreshLine(s: RefreshState | undefined, now: number): { text: string; tone: 'ok' | 'fail' | 'wait' } {
  if (!s) return { text: 'Not updated yet', tone: 'ok' };
  const when = s.lastUpdated !== undefined ? `Last updated ${clockLabel(s.lastUpdated)}` : 'Not updated yet';
  if (s.failed && s.waitUntil !== undefined && s.waitUntil > now) return { text: `Refresh failed: ${s.failed} Next try possible at ${clockLabel(s.waitUntil)}. ${when}`, tone: 'fail' };
  if (s.failed) return { text: `Refresh failed: ${s.failed} ${when}`, tone: 'fail' };
  if (s.waitUntil !== undefined && s.waitUntil > now) return { text: `The server asked us to wait: next refresh possible at ${clockLabel(s.waitUntil)}. ${when}`, tone: 'wait' };
  return { text: when, tone: 'ok' };
}

/**
 * The freshness line, which IS the refresh button (stage S3). Stale: "Stale · Press to refresh". Fresh: "Updated N min ago" (with a
 * refresh icon the page draws). While a fetch runs: "Refreshing". Stale means: never confirmed this session (nothing yet, or data
 * painted from the disk cache), the last refresh failed, or older than `staleAfterMs`. `note` carries the failure or the wait, so the
 * old data stays on screen with the reason beside it.
 */
export interface FreshnessView {
  text: string;
  stale: boolean;
  busy: boolean;
  tone: 'fresh' | 'stale' | 'fail' | 'wait';
  /** A second line: why it is stale, when that is known. */
  note?: string;
  /** When the data on screen was read (ms), for the page to keep "N min ago" current. */
  at?: number;
}

export function freshness(s: RefreshState | undefined, now: number, staleAfterMs: number = STALE_AFTER_MS): FreshnessView {
  const at = s?.lastUpdated;
  const waiting = s?.waitUntil !== undefined && s.waitUntil > now;
  const stale = !s || at === undefined || s.fromCache === true || s.failed !== undefined || now - at > staleAfterMs;
  let note: string | undefined;
  if (s?.failed) note = `Refresh failed: ${s.failed}${waiting ? ` Next try possible at ${clockLabel(s.waitUntil!)}.` : ''}${at !== undefined ? ` Showing what was read at ${clockLabel(at)}.` : ''}`;
  else if (waiting) note = `The server asked us to wait: next refresh possible at ${clockLabel(s!.waitUntil!)}.`;
  else if (s?.fromCache && at !== undefined) note = `Showing what was read at ${clockLabel(at)}.`;
  const out = (text: string, tone: FreshnessView['tone'], busy = false): FreshnessView => ({ text, stale, busy, tone, ...(note ? { note } : {}), ...(at !== undefined ? { at } : {}) });
  if (s?.busy) return out('Refreshing', stale ? 'stale' : 'fresh', true);
  if (stale) return out('Stale · Press to refresh', s?.failed ? 'fail' : waiting ? 'wait' : 'stale');
  const min = Math.floor(Math.max(0, now - at!) / 60_000);
  return out(min < 1 ? 'Updated just now' : min < 60 ? `Updated ${min} min ago` : `Updated ${Math.floor(min / 60)} h ago`, waiting ? 'wait' : 'fresh');
}

// ------------------------------------------------------------------------------------------------------------- flows
// What one on-demand refresh does in each viewer, with the ports passed in so a test can drive it without VS Code.

export interface PrsRefreshPorts {
  /** A reason the refresh must not run at all (J.O.B.S is stopped, the sidecar is down), or undefined. Local and fast; never the network. */
  gate?: () => Promise<string | undefined>;
  /** The Inbox feed's on-demand poll (conditional requests, honours a backoff). Started alongside the listing, never waited for. */
  feed?: { refreshOnDemand(): Promise<Pick<FeedView, 'backoffUntil' | 'refused'>> };
  /** Reads every open pull request. */
  list(): Promise<PrListing>;
}

/**
 * PRs Viewer: read the listing. The Inbox feed's poll (which also reads the Jira board) is started at the same time and NOT waited for:
 * a pull request refresh takes as long as the pull request listing, no longer. A backoff in force is checked by the controller before
 * this runs. A repo that could not be read fails the refresh (its message is kept on screen); a rate limit on the listing is thrown as
 * one, so the controller starts a backoff.
 */
export async function refreshPrs(p: PrsRefreshPorts): Promise<void> {
  const why = await p.gate?.();
  if (why) throw new Error(why);
  // Fire and forget: its own failures belong to the Inbox, not to this refresh.
  if (p.feed) void p.feed.refreshOnDemand().catch(() => undefined);
  const listing = await p.list();
  const limited = listing.groups.find((g) => g.rateLimited);
  if (limited) throw new RateLimitError(limited.error ?? 'GitHub asked us to slow down.', limited.rateLimited?.retryAfterMs, 429);
  const bad = listing.groups.filter((g) => g.error);
  if (bad.length > 0) throw new Error(prsFailure(bad, listing.groups.length));
}

/** One short line for the repos that could not be read: how many, and the most common reason (each repo's own error is in the log). */
export function prsFailure(bad: readonly { repo: string; error?: string }[], total: number): string {
  const causes = new Map<string, number>();
  for (const g of bad) {
    const c = plainCause(g.error ?? '', 'GitHub');
    causes.set(c, (causes.get(c) ?? 0) + 1);
  }
  const cause = [...causes.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  const which = bad.length === 1 ? bad[0]!.repo : bad.length === total ? 'any repository' : `${bad.length} of ${total} repositories`;
  return `Could not read ${which}: ${cause}`;
}

/** Ticket Viewer: read the board again. Any error fails the refresh and leaves the board on screen as it was. */
export async function refreshTickets(p: { board(): Promise<unknown> }): Promise<void> {
  await p.board();
}
