// C1 inbox engine (the design notes): fetch on VS Code open and once a day,
// group through the sidecar, hold the latest snapshot for the view.
//
// "No timers when the window is closed": the only timer is one pending
// `setTimeout` for the next daily fetch, owned by this object, re-armed after
// each fetch and cleared by `dispose()`. A closed window has no extension
// host, so nothing runs; a reopened one fetches again on open.
//
// Nothing here writes: `gh pr list` and the tracker's search tool are reads.
// A source that fails is reported as failed, not shown as empty, so a missing
// PR list is never mistaken for "no pull requests".

import type { RepoResolver } from '../live/ports.js';
import { ignoreMatcher, partitionIgnored } from '../viewers/filter.js';
import type {
  Clock,
  InboxErrors,
  InboxResult,
  InboxSnapshot,
  InboxStatePort,
  PrDto,
  PrListPort,
  TicketRow,
  TicketSearchPort,
  TimerPort,
} from './types.js';

export const DAY_MS = 24 * 60 * 60 * 1000;

export interface InboxSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface InboxDegradedGate {
  refusalFor(needs: ('sidecar' | 'mcp')[]): string | undefined;
}

export interface InboxEngineDeps {
  sidecar: InboxSidecar;
  degraded: () => InboxDegradedGate | undefined;
  storagePath: string;
  repos: RepoResolver;
  prs: PrListPort;
  tickets: TicketSearchPort;
  clock: Clock;
  timers: TimerPort;
  state: InboxStatePort;
  onChange?: (snapshot: InboxSnapshot) => void;
  log?: (message: string) => void;
  /** False while the window is in PO mode. Then the open fetch and the daily fetch make no request (`Open inbox` is the person's own act and still runs). Absent: always active. */
  active?: () => boolean;
  /** What the cockpit hides, applied before the sidecar groups: `jobs.prs.ignore`, `jobs.tickets.ignore`, and the issue types and labels to hide. Absent: nothing hidden. */
  filters?: () => InboxFilters;
}

export interface InboxFilters {
  prs: readonly string[];
  tickets: readonly string[];
  hiddenTypes: readonly string[];
  hiddenLabels: readonly string[];
}

/** The PRs and tickets the filters keep. A ticket of a hidden type or carrying a hidden label is left out; an ignore pattern hides what it matches. Pure. */
export function applyInboxFilters(prs: readonly PrDto[], tickets: readonly TicketRow[], f: InboxFilters): { prs: PrDto[]; tickets: TicketRow[] } {
  const lower = (xs: readonly string[]): Set<string> => new Set(xs.map((x) => x.trim().toLowerCase()).filter(Boolean));
  const types = lower(f.hiddenTypes);
  const labels = lower(f.hiddenLabels);
  const shown = tickets.filter((t) => !(t.issuetype && types.has(t.issuetype.trim().toLowerCase())) && !(t.labels ?? []).some((l) => labels.has(l.trim().toLowerCase())));
  const prMatch = ignoreMatcher(f.prs);
  const ticketMatch = ignoreMatcher(f.tickets);
  return {
    prs: partitionIgnored(prs, (p) => ({ id: `${p.repo}#${p.number}`, title: p.title, repo: p.repo, number: p.number, ...(p.branch ? { branch: p.branch } : {}), ...(p.author ? { person: p.author } : {}) }), prMatch).kept,
    tickets: partitionIgnored(shown, (t) => ({ id: t.key, key: t.key, title: t.summary, ...(t.status ? { status: t.status } : {}), ...(t.issuetype ? { type: t.issuetype } : {}), ...(t.labels ? { labels: t.labels } : {}) }), ticketMatch).kept,
  };
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class InboxEngine {
  private latest: InboxSnapshot | undefined;
  private inflight: Promise<InboxSnapshot> | undefined;
  private timer: unknown;
  private disposed = false;

  constructor(private readonly deps: InboxEngineDeps) {}

  get snapshot(): InboxSnapshot | undefined {
    return this.latest;
  }

  /** Fetch now (the VS Code open) and arm the daily fetch. */
  start(): void {
    this.autoRefresh('open fetch').finally(() => this.armDaily());
  }

  private get isActive(): boolean {
    return this.deps.active?.() ?? true;
  }

  private autoRefresh(what: string): Promise<unknown> {
    if (!this.isActive) return Promise.resolve(); // PO mode: no Dev request
    return this.refresh({ interactive: false }).catch((err: unknown) => this.deps.log?.(`[jobs-inbox] ${what} failed: ${message(err)}`));
  }

  /** The mode changed: Dev fetches at once when it became active; PO makes no request. */
  modeChanged(): void {
    if (this.disposed) return;
    void this.autoRefresh('fetch on mode change');
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private armDaily(): void {
    if (this.disposed) return;
    if (this.timer !== undefined) this.deps.timers.clearTimeout(this.timer);
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = undefined;
      this.autoRefresh('daily fetch').finally(() => this.armDaily());
    }, DAY_MS);
  }

  /**
   * One fetch. `interactive` is true for the user's own `Open inbox`, which may
   * connect the tracker (and so prompt for a token); the automatic fetches may
   * not, so an open never throws an unexpected input box at the user.
   */
  refresh(opts: { interactive: boolean }): Promise<InboxSnapshot> {
    this.inflight ??= this.fetchOnce(opts).finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private finish(snapshot: InboxSnapshot): InboxSnapshot {
    this.latest = snapshot;
    this.deps.state.setLastFetch(snapshot.fetchedAt);
    this.deps.onChange?.(snapshot);
    return snapshot;
  }

  private async currentMode(): Promise<string> {
    const { sidecar, storagePath } = this.deps;
    try {
      return (await sidecar.request<{ mode: string }>('mode/get', {})).mode;
    } catch {
      await sidecar.request('mode/init', { storagePath });
      return (await sidecar.request<{ mode: string }>('mode/get', {})).mode;
    }
  }

  private async fetchOnce(opts: { interactive: boolean }): Promise<InboxSnapshot> {
    const { sidecar, storagePath, clock } = this.deps;
    const fetchedAt = clock.now();
    const refusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (refusal) {
      return this.finish({ fetchedAt, result: this.latest?.result, errors: {}, refused: refusal });
    }
    try {
      if ((await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped) {
        return this.finish({ fetchedAt, result: this.latest?.result, errors: {}, refused: 'J.O.B.S is stopped. Resume it to fetch.' });
      }
    } catch (err) {
      return this.finish({ fetchedAt, result: this.latest?.result, errors: {}, refused: `The sidecar did not answer: ${message(err)}` });
    }

    const errors: InboxErrors = {};
    let mode = 'dev';
    try {
      mode = await this.currentMode();
    } catch (err) {
      errors.prs = `could not read the mode: ${message(err)}`;
    }
    const dev = mode !== 'po';

    const [prs, unfinished, tickets] = await Promise.all([
      dev && !errors.prs ? this.fetchPrs() : Promise.resolve({ items: [] as PrDto[] } as { items: PrDto[]; error?: string }),
      dev ? this.fetchUnfinished() : Promise.resolve({ items: [] as unknown[] } as { items: unknown[]; error?: string }),
      this.fetchTickets(opts.interactive),
    ]);
    Object.assign(errors, prs.error ? { prs: prs.error } : {}, unfinished.error ? { unfinished: unfinished.error } : {}, tickets.error ? { tickets: tickets.error } : {});

    let result: InboxResult | undefined;
    const shown = this.deps.filters ? applyInboxFilters(prs.items, tickets.items, this.deps.filters()) : { prs: prs.items, tickets: tickets.items };
    try {
      result = await sidecar.request<InboxResult>('inbox/group', {
        storagePath,
        prs: shown.prs,
        tickets: shown.tickets,
        unfinished: unfinished.items,
      });
    } catch (err) {
      return this.finish({ fetchedAt, result: this.latest?.result, errors: { ...errors, prs: errors.prs ?? `grouping failed: ${message(err)}` } });
    }
    return this.finish({ fetchedAt, result, errors });
  }

  private async fetchPrs(): Promise<{ items: PrDto[]; error?: string }> {
    try {
      const repo = await this.deps.repos.resolveRepo();
      return { items: await this.deps.prs.list(repo) };
    } catch (err) {
      return { items: [], error: message(err) };
    }
  }

  private async fetchUnfinished(): Promise<{ items: unknown[]; error?: string }> {
    try {
      const answer = await this.deps.sidecar.request<{ unfinished: unknown[] }>('adhoc/unfinished', { storagePath: this.deps.storagePath });
      return { items: answer.unfinished ?? [] };
    } catch (err) {
      return { items: [], error: message(err) };
    }
  }

  private async fetchTickets(interactive: boolean): Promise<{ items: TicketRow[]; error?: string }> {
    const { tickets } = this.deps;
    if (!interactive && !tickets.ready()) {
      return { items: [], error: 'Jira is not connected yet. Run "J.O.B.S: Open inbox" once to connect it.' };
    }
    const mcpRefusal = this.deps.degraded()?.refusalFor(['mcp']);
    if (mcpRefusal) return { items: [], error: mcpRefusal };
    try {
      const [assigned, created] = await Promise.all([tickets.assigned(), tickets.recentlyCreated()]);
      return { items: [...assigned, ...created] };
    } catch (err) {
      return { items: [], error: message(err) };
    }
  }
}
