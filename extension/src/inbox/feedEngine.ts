// The live inbox: polls `gh` and the Jira board on a cadence, diffs deterministically in the sidecar, keeps the
// snapshots and the event list in J.O.B.S storage, and tells the views what is unread. The only model call is the optional
// summary hook (Stage I): one request per poll that has new events, on the summarize model, never on an unchanged poll.
//
// Timers: ONE pending `setTimeout`, re-armed after each poll or focus change and cleared by `dispose()`, so a
// closed window (no extension host) runs nothing. Cadence is 10 min focused / 30 min unfocused, never faster than
// GitHub's `X-Poll-Interval`, and a 403/429 backs off (honouring `Retry-After`). A manual refresh always runs.
//
// A failed source is shown as failed, never as empty: its old snapshot is kept and nothing is diffed for it.

import { resilience } from '../resilience/report.js';
import { assertRepo } from '../live/allowList.js';
import type { RepoResolver } from '../live/ports.js';
import { parseRepoRef } from '../repoRef.js';
import { backoffDelay, nextDelay } from './cadence.js';
import type { InboxDegradedGate } from './engine.js';
import {
  emptyState,
  RateLimitError,
  type BoardPort,
  type BoardTicket,
  type DiffAnswer,
  type FeedErrors,
  type FeedSettings,
  type FeedSidecar,
  type FeedSnapshot,
  type FeedState,
  type FeedStorePort,
  type FeedView,
  type FeedEvent,
  type FocusPort,
  type PrFeedPort,
  type PrSnap,
  type StoredEvent,
  type TicketSnap,
} from './feedTypes.js';
import type { Clock, TimerPort } from './types.js';

const MAX_EVENTS = 200;
const EVENT_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MIN_ARM_MS = 1000;

export interface FeedDeps {
  sidecar: FeedSidecar;
  degraded: () => InboxDegradedGate | undefined;
  repos: RepoResolver;
  /** The GitHub host to use when the workspace folder is not one repository (`jobs.github.host`, else gh's signed-in host; `undefined` is github.com). */
  defaultHost?: () => Promise<string | undefined>;
  /** Builds the PR reader for a host (production: `gh` through the guarded runner). */
  prFeed: (host: string) => PrFeedPort;
  board: BoardPort;
  store: FeedStorePort;
  clock: Clock;
  timers: TimerPort;
  focus: FocusPort;
  settings: () => FeedSettings;
  onChange?: (view: FeedView) => void;
  /** plain-language sentences for a poll's new events (the summarize model). Never throws; an event it cannot improve keeps its template. Called with no events never. */
  summarize?: (events: StoredEvent[]) => Promise<StoredEvent[]>;
  /**
   * Stage S4: true when an event is about something the person's ignore patterns hide (`jobs.prs.ignore`, `jobs.tickets.ignore`). The
   * event is dropped before it is stored, summarised, counted as unread, toasted, chimed or offered for a refine. Read live at each poll.
   */
  ignoreEvent?: (event: FeedEvent, ctx: { pr?: PrSnap; ticket?: BoardTicket }) => boolean;
  /**
   */
  active?: () => boolean;
  /** New events from a poll, for the chime. */
  onNewEvents?: (events: StoredEvent[], ctx: { focused: boolean; /** The signed-in GitHub login, when the poll knew it. */ me?: string }) => void;
  log?: (message: string) => void;
  /** Something that rides the same polling (the ITSM read): called, never awaited, each time a poll is about to run (a timer poll or a manual one). */
  alongside?: (manual: boolean) => void;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function minutes(ms: number): string {
  return ms < 60_000 ? `${Math.max(1, Math.ceil(ms / 1000))} s` : `${Math.round(ms / 60000)} min`;
}

function ticketMap(tickets: BoardTicket[]): Record<string, TicketSnap> {
  const out: Record<string, TicketSnap> = {};
  for (const t of tickets) out[t.key] = { key: t.key, summary: t.summary, status: t.status, assignee: t.assignee, url: t.url };
  return out;
}

export class FeedEngine {
  private state: FeedState | undefined;
  private errors: FeedErrors = {};
  private refused: string | undefined;
  /** The board of the poll that is running (or the last one), for the ignore patterns. */
  private boardNow: BoardTicket[] | undefined;
  private inflight: Promise<FeedView> | undefined;
  private inflightManual = false;
  private queuedManual: Promise<FeedView> | undefined;
  private timer: unknown;
  private started = false;
  private disposed = false;
  private host: string | undefined;
  private feeds = new Map<string, PrFeedPort>();
  /** A failure episode is in progress (already reported). */
  private failing = false;

  constructor(private readonly deps: FeedDeps) {}

  get view(): FeedView {
    const s = this.state ?? emptyState();
    const prs = Object.values(s.snapshot.prs ?? {});
    return {
      fetchedAt: s.lastPollAt,
      unread: s.events.filter((e) => e.at > s.seenAt).length,
      events: [...s.events].sort((a, b) => b.at - a.at),
      prs,
      board: s.board,
      errors: this.errors,
      backoffUntil: s.backoff.until > this.deps.clock.now() ? s.backoff.until : undefined,
      refused: this.refused,
      seenAt: s.seenAt,
    };
  }

  private emit(): void {
    this.deps.onChange?.(this.view);
  }

  private async load(): Promise<FeedState> {
    if (!this.state) {
      try {
        this.state = (await this.deps.store.load()) ?? emptyState();
      } catch (err) {
        this.deps.log?.(`[jobs-inbox] could not read the feed state, starting clean: ${message(err)}`);
        this.state = emptyState();
      }
    }
    return this.state;
  }

  /** Poll now unless the last poll is still fresh, then keep the schedule. */
  start(): void {
    if (this.started || this.disposed) return;
    this.started = true;
    void this.load()
      .then((s) => {
        this.emit();
        const settings = this.deps.settings();
        const delay = nextDelay({ now: this.deps.clock.now(), lastPollAt: s.lastPollAt, focused: this.deps.focus.focused(), settings, pollIntervalSec: s.pollIntervalSec, backoffUntil: s.backoff.until });
        return s.lastPollAt !== undefined && delay > 0 ? undefined : this.refresh({ manual: false });
      })
      .catch((err: unknown) => this.deps.log?.(`[jobs-inbox] first poll failed: ${message(err)}`))
      .finally(() => this.arm());
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** The mode changed: Dev polls at once when it became active; otherwise the one timer is cleared and nothing is requested until Dev is back. */
  modeChanged(): void {
    if (!this.started || this.disposed) return;
    if (!this.isActive) {
      this.arm();
      return;
    }
    this.refresh({ manual: false })
      .catch((err: unknown) => this.deps.log?.(`[jobs-inbox] poll on mode change failed: ${message(err)}`))
      .finally(() => this.arm());
  }

  private get isActive(): boolean {
    return this.deps.active?.() ?? true;
  }

  /** The window gained or lost focus: the cadence changes, so the one timer is re-armed. */
  setFocused(_focused: boolean): void {
    if (!this.started) return;
    this.arm();
  }

  /** A cadence setting changed: re-arm the one timer with the new delay now, not after the old one fires (up to 30 minutes later). */
  rearm(): void {
    this.arm();
  }

  /**
   * Something the feed remembers is no longer true, so forget it and start from what is true now.
   *  - `host`: the repo or the host changed. The remembered host, the per-host readers, the PR baseline, the ETags and the identity go.
   *  - `credentials`: a new sign-in or token. The ETags (earned by the old account) and the GitHub identity go.
   *  - `jira`: a new Jira token or connector. The Jira identity goes.
   *  - `failures`: anything a fix could clear (a proxy, a project key). Only the failure state goes.
   * Every one of them also clears the persisted backoff and the failure episode, so a fix shows up on the next poll, not 30 minutes
   * later, and re-arms the timer from the cleared state. It does not poll: the caller decides when.
   */
  async reconfigure(change: { host?: boolean; credentials?: boolean; jira?: boolean; failures?: boolean }): Promise<void> {
    try {
      await this.inflight; // a running poll would write its own result over ours
    } catch {
      // its failure belongs to that poll
    }
    const s = await this.load();
    if (change.host) {
      this.host = undefined;
      this.feeds.clear();
      delete s.snapshot.prs;
      delete s.pollIntervalSec;
    }
    if (change.host || change.credentials) {
      s.http = { etags: {} };
      delete s.me.github;
    }
    if (change.jira) delete s.me.jira;
    s.backoff = { attempts: 0, until: 0 };
    this.errors = {};
    this.refused = undefined;
    this.failing = false;
    await this.save(s);
    this.emit();
    this.arm();
  }

  private arm(): void {
    if (this.disposed || !this.started) return;
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.isActive) return; // PO mode: no Dev request is scheduled
    const s = this.state ?? emptyState();
    const delay = Math.max(
      MIN_ARM_MS,
      nextDelay({ now: this.deps.clock.now(), lastPollAt: s.lastPollAt, focused: this.deps.focus.focused(), settings: this.deps.settings(), pollIntervalSec: s.pollIntervalSec, backoffUntil: s.backoff.until }),
    );
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = undefined;
      this.refresh({ manual: false })
        .catch((err: unknown) => this.deps.log?.(`[jobs-inbox] poll failed: ${message(err)}`))
        .finally(() => this.arm());
    }, delay);
  }

  /** One poll. `manual` ignores the cadence and any backoff, and may connect Jira (and so ask for the token). */
  refresh(opts: { manual: boolean }): Promise<FeedView> {
    if (!opts.manual && !this.isActive) return Promise.resolve(this.view); // PO mode: an automatic Dev poll is not made
    if (this.inflight && opts.manual && !this.inflightManual) {
      // A background poll is already running. It would skip Jira when Jira is not connected and ignore nothing a person
      // asked for, so joining it would swallow the click: wait for it, then run the manual poll (one follow-up for any number of clicks).
      this.queuedManual ??= this.inflight
        .catch(() => undefined)
        .then(() => {
          this.queuedManual = undefined;
          return this.refresh({ manual: true });
        });
      return this.queuedManual;
    }
    if (!this.inflight) {
      try {
        this.deps.alongside?.(opts.manual);
      } catch (err) {
        this.deps.log?.(`[jobs-inbox] the poll's companion failed to start: ${message(err)}`);
      }
      this.inflightManual = opts.manual;
      this.inflight = this.pollOnce(opts.manual).finally(() => {
        this.inflight = undefined;
        this.inflightManual = false;
        this.arm();
      });
    }
    return this.inflight;
  }

  /**
   * The Refresh button of a viewer. It honours a backoff (`Retry-After`): while GitHub said wait, no request is made and the
   * view says until when. A poll already running is joined when nothing a person asked for would be lost by it (Jira is
   * connected); otherwise it is one manual poll. The poll uses the stored ETags, so a 304 costs nothing.
   */
  async refreshOnDemand(): Promise<FeedView> {
    const s = await this.load();
    if (s.backoff.until > this.deps.clock.now()) {
      this.emit();
      return this.view;
    }
    if (this.inflight && this.deps.board.ready()) return this.inflight;
    return this.refresh({ manual: true });
  }

  /** The user has looked: everything so far is read. */
  async markSeen(): Promise<void> {
    const s = await this.load();
    s.seenAt = this.deps.clock.now();
    await this.save(s);
    this.emit();
  }

  private async save(s: FeedState): Promise<void> {
    try {
      await this.deps.store.save(s);
    } catch (err) {
      this.deps.log?.(`[jobs-inbox] could not save the feed state: ${message(err)}`);
    }
  }

  private async hostOf(): Promise<string> {
    if (this.host) return this.host;
    let repo: string;
    try {
      repo = assertRepo(await this.deps.repos.resolveRepo());
    } catch (err) {
      // The feed reads notifications, so it needs only the host: a folder that holds several repositories must not stop it. Not kept, a folder can change.
      if (!this.deps.defaultHost) throw err;
      return (await this.deps.defaultHost()) ?? 'github.com';
    }
    const ref = parseRepoRef(repo);
    if (!ref) throw new Error('could not tell which GitHub host this workspace uses');
    this.host = ref.host;
    return ref.host;
  }

  private async pollOnce(manual: boolean): Promise<FeedView> {
    const s = await this.load();
    const now = this.deps.clock.now();
    if (!manual && s.backoff.until > now) return this.view;

    const { sidecar, degraded } = this.deps;
    this.refused = degraded()?.refusalFor(['sidecar']);
    if (this.refused) {
      this.emit();
      return this.view;
    }
    try {
      if ((await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped) this.refused = 'J.O.B.S is stopped. Resume it to poll.';
    } catch (err) {
      this.refused = `The sidecar did not answer: ${message(err)}`;
    }
    if (this.refused) {
      this.emit();
      return this.view;
    }

    const errors: FeedErrors = {};
    // The first failure of an episode (a source that failed, or a rate limit) is reported once; the next report waits for a poll that worked.
    let failure: string | undefined;
    let mode = 'dev';
    try {
      mode = (await sidecar.request<{ mode: string }>('mode/get', {})).mode;
    } catch {
      // Unreadable mode is treated as Dev; the Rust gate still decides what may be shown.
    }

    // ---- GitHub
    let prResult: Awaited<ReturnType<PrFeedPort['poll']>> | undefined;
    let feed: PrFeedPort | undefined;
    let limited: RateLimitError | undefined;
    if (mode !== 'po') {
      try {
        const host = await this.hostOf();
        feed = this.feeds.get(host);
        if (!feed) {
          feed = this.deps.prFeed(host);
          this.feeds.set(host, feed);
        }
        prResult = await feed.poll({ prs: s.snapshot.prs, http: s.http, me: s.me.github });
        if (prResult.failed.length > 0) errors.prs = `${prResult.failed.length} pull request(s) could not be read this time and will be tried again.`;
      } catch (err) {
        if (err instanceof RateLimitError) {
          limited = err;
          errors.prs = `GitHub asked us to slow down (HTTP ${err.status}). ${err.message}`;
        } else {
          errors.prs = message(err);
          failure = errors.prs;
        }
      }
    }

    // ---- Jira board
    let boardTickets: BoardTicket[] | undefined;
    let boardMe: string | undefined;
    let board: FeedState['board'] = s.board;
    const { projectKey } = this.deps.settings();
    if (!projectKey) {
      errors.board = 'Set jobs.jira.projectKey to see the board.';
    } else if (!manual && !this.deps.board.ready()) {
      errors.board = 'Jira is not connected yet. Run "J.O.B.S: Open inbox" once to connect it.';
    } else {
      try {
        const loaded = await this.deps.board.load(projectKey, now, s.me.jira);
        board = { fetchedAt: now, projectKey, tickets: loaded.tickets, ...(loaded.me ?? s.me.jira ? { me: (loaded.me ?? s.me.jira)! } : {}) };
        boardMe = loaded.me;
        if (loaded.warning) errors.board = loaded.warning;
        else boardTickets = loaded.tickets;
      } catch (err) {
        errors.board = message(err);
        failure ??= errors.board;
      }
    }

    // ---- The deterministic diff, in the sidecar
    const old: FeedSnapshot = s.snapshot;
    const next: FeedSnapshot = {
      ...(prResult?.prs ? { prs: prResult.prs } : {}),
      ...(boardTickets ? { tickets: ticketMap(boardTickets) } : {}),
    };
    const github = prResult?.me ?? s.me.github;
    const jira = boardMe ?? s.me.jira;
    const me: FeedState['me'] = { ...(github ? { github } : {}), ...(jira ? { jira } : {}) };
    let events: StoredEvent[] = [];
    let diffOk = true;
    if (next.prs || next.tickets) {
      try {
        this.boardNow = boardTickets ?? s.board?.tickets;
        events = (await this.diff(old, next, me, feed)).map((e) => ({ ...e, at: now }));
      } catch (err) {
        diffOk = false;
        if (err instanceof RateLimitError) {
          limited = err;
          errors.prs = `GitHub asked us to slow down (HTTP ${err.status}). ${err.message}`;
        } else {
          errors.diff = `could not work out what changed: ${message(err)}`;
          failure ??= errors.diff;
        }
      }
    }

    // ---- Keep state. A failed diff keeps the old baseline AND the old request state, so nothing is lost.
    if (diffOk) {
      s.snapshot = { ...(next.prs ? { prs: next.prs } : old.prs ? { prs: old.prs } : {}), ...(next.tickets ? { tickets: next.tickets } : old.tickets ? { tickets: old.tickets } : {}) };
      if (prResult) {
        s.http = prResult.http;
        if (prResult.pollIntervalSec) s.pollIntervalSec = prResult.pollIntervalSec;
      }
      s.me = me;
      if (events.length > 0) s.events = [...events, ...s.events].filter((e) => now - e.at <= EVENT_TTL_MS).slice(0, MAX_EVENTS);
    }
    if (board) s.board = board;
    if (limited) {
      s.backoff = { attempts: s.backoff.attempts + 1, until: now + backoffDelay(s.backoff.attempts + 1, limited.retryAfterMs) };
      errors.prs += ` Next try in ${minutes(s.backoff.until - now)}.`;
    } else if (prResult) {
      s.backoff = { attempts: 0, until: 0 };
    }
    s.lastPollAt = now;
    if (failure !== undefined || limited) {
      if (!this.failing) {
        this.failing = true;
        resilience.report({ kind: 'inbox_poll_backoff', outcome: 'fell-back', attempts: Math.max(1, s.backoff.attempts), via: 'stale-cache', stage: limited ? 'rate-limit' : 'poll', sample: limited ? `HTTP ${limited.status}` : (failure as string) });
      }
    } else if (prResult || !projectKey) {
      this.failing = false;
    }
    this.errors = errors;
    this.refused = undefined;
    await this.save(s);
    this.emit();
    if (events.length > 0) this.deps.onNewEvents?.(events, { focused: this.deps.focus.focused(), ...(github ? { me: github } : {}) });
    return this.view;
  }

  private async diff(old: FeedSnapshot, next: FeedSnapshot, me: FeedState['me'], feed: PrFeedPort | undefined): Promise<StoredEvent[]> {
    const { sidecar } = this.deps;
    const params: Record<string, unknown> = { old, new: next, me };
    let answer = await sidecar.request<DiffAnswer>('inbox/diff', params);
    if (answer.compareNeeded.length > 0 && feed) {
      const compares: Record<string, unknown> = {};
      for (const need of answer.compareNeeded) {
        try {
          compares[need.item] = await feed.compare(need.repo, need.from, need.to);
        } catch (err) {
          if (err instanceof RateLimitError) throw err;
          // No compare: the event still reports new commits, just without the file list.
          this.deps.log?.(`[jobs-inbox] compare ${need.item} failed: ${message(err)}`);
        }
      }
      if (Object.keys(compares).length > 0) answer = await sidecar.request<DiffAnswer>('inbox/diff', { ...params, compares });
    }
    const ignore = this.deps.ignoreEvent;
    const shown = ignore
      ? answer.events.filter((e) => {
          const pr = next.prs?.[e.item] ?? old.prs?.[e.item];
          const ticket = this.boardNow?.find((t) => t.key === e.item);
          return !ignore(e, { ...(pr ? { pr } : {}), ...(ticket ? { ticket } : {}) });
        })
      : answer.events;
    const events = shown.map((e) => ({ ...e, at: 0 }));
    if (!this.deps.summarize || events.length === 0) return events;
    try {
      return await this.deps.summarize(events);
    } catch (err) {
      this.deps.log?.(`[jobs-inbox] summaries failed, the template sentences are used: ${message(err)}`);
      return events;
    }
  }
}
