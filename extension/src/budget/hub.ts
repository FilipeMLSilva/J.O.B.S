// The one budget hub the cockpit, the dispatch and the Planner's context read. It holds the run ledger (what every run cost), the budget
// source (portal $, else J.O.B.S's own records, else none) and answers "what will this action cost?" BY CODE (spend.ts): no model call.
// Set once at start-up (`setBudgetHub`); everything reading it works with no hub (no bar, "No estimate yet: 0 of 5"). vscode-free.

import { BudgetSourceService, barView, type BudgetBarView, type BudgetShow, type BudgetSource } from './source.js';
import { calibrationOf, deliveredTicketCosts, memoryDeliveryStore, estimateFor, estimateView, type Calibration, usd, RunLedger, spendLine, ACTION_KINDS, type ActionKind, type DeliveryRecord, type DeliveryStore, type EstimateView, type TicketSpend } from './spend.js';

/** The repo or project a run is narrowed by: a pull request's repo for a review, else the Jira project of the key. */
export function scopeOf(kind: ActionKind, key: string, repo?: string): string {
  if (kind === 'review' && repo) return repo;
  const m = /^([A-Za-z][A-Za-z0-9_]+)-\d+$/.exec(key.trim());
  return m ? m[1]!.toUpperCase() : '';
}

export class BudgetHub {
  constructor(
    readonly runs: RunLedger,
    readonly source: BudgetSourceService,
    private readonly deliveries: DeliveryStore = memoryDeliveryStore(),
    private readonly now: () => number = Date.now,
    /** What J.O.B.S logged (USD) in the current month up to `at`, from its own credit rows. Absent: no calibration. */
    private readonly logged?: (at: number) => number,
  ) {}

  /** The portal's spend this month over what J.O.B.S logged up to that read. Only a portal read of this UTC month calibrates. */
  calibration(): Calibration | undefined {
    const s = this.source.get();
    if (!this.logged || !s || s.kind !== 'portal' || s.fetchedAt === undefined) return undefined;
    const month = (t: number): string => new Date(t).toISOString().slice(0, 7);
    if (month(s.fetchedAt) !== month(this.now())) return undefined;
    try {
      return calibrationOf(s.used, this.logged(s.fetchedAt));
    } catch {
      return undefined;
    }
  }

  /**
   * A ticket was delivered through J.O.B.S (Move to PR = 'pr', Closed = 'closed'): its spend is summed (per step and model) into a local record and the
   * ONE Activity line is returned. Never sent anywhere else: no ticket system, PR or ServiceNow text carries it (spendGuard, markWrite). Undefined when
   * the ticket has no recorded spend. Never throws.
   */
  deliver(key: string, step: 'pr' | 'closed'): DeliveryRecord | undefined {
    try {
      const s = this.runs.spentOn(key);
      if (s.usd <= 0) return undefined;
      const rec: DeliveryRecord = { key: s.key, at: this.now(), step, usd: s.usd, steps: s.steps, models: s.models, line: spendLine(s) };
      this.deliveries.append(rec);
      this.listeners.forEach((l) => l());
      return rec;
    } catch {
      return undefined;
    }
  }

  /** The Activity lines of a ticket's deliveries, oldest first (for its Activity tab). */
  deliveryLines(key: string): { at: number; text: string }[] {
    const k = key.toUpperCase();
    return this.deliveries.load().filter((r) => r.key.toUpperCase() === k).map((r) => ({ at: r.at, text: r.line }));
  }

  private readonly listeners = new Set<() => void>();

  /** The cockpit redraws when the budget changes. Returns the unsubscribe. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** Re-reads the source (the portal, else J.O.B.S's records) and tells the listeners. Never throws. */
  async refresh(): Promise<void> {
    try {
      await this.source.refresh();
    } catch {
      // the source reports its own failures
    }
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // a redraw never breaks a refresh
      }
    }
  }

  /** The bar's view: real portal figures, a grey bar while there are none, or undefined when there is no budget to wait for. */
  bar(show?: BudgetShow): BudgetBarView | undefined {
    const problem = this.source.portalReason();
    // No portal set up, or the person said they have none (jobs.budget.portal.enabled false reads as unconfigured): no bar at all.
    if (problem === 'unconfigured') return undefined;
    return barView(this.source.get(), { ...(problem ? { problem } : {}), now: this.now(), ...(show ? { show } : {}) });
  }

  /** The developer portal's sign-in is gone (the cockpit says "Budget Login is Stale" and the Refresh prompts for it). */
  needsSignIn(): boolean {
    return this.source.needsSignIn();
  }

  remaining(): number | undefined {
    return this.source.get()?.remaining;
  }

  /** The estimate line of one action: mechanical, from recorded actuals. */
  estimate(kind: ActionKind, scope: string, key?: string): EstimateView {
    // A Start is estimated per delivered ticket, less what this ticket already spent
    const delivered = kind === 'start' ? deliveredTicketCosts(this.deliveries.load()) : undefined;
    const spent = kind === 'start' && key ? this.runs.spentOn(key).usd : 0;
    return estimateView(estimateFor(this.runs, kind, scope, delivered, spent), kind, this.remaining(), this.calibration());
  }

  /** A run was dispatched: it starts collecting its model calls' actual costs. */
  begin(kind: ActionKind, key: string, repo?: string): string {
    return this.runs.begin(kind, key, scopeOf(kind, key, repo));
  }

  /** A run that bypassed `jobs.dispatchInChat` (autonomous, direct, a tool call): recorded once, never twice for the same run. Never throws. */
  beginOnce(kind: ActionKind, key: string, repo?: string, anyKey = false): string | undefined {
    try {
      return this.runs.beginOnce(kind, key, scopeOf(kind, key, repo), anyKey);
    } catch {
      return undefined;
    }
  }

  spentOn(key: string): TicketSpend {
    return this.runs.spentOn(key);
  }

  /**
   * What the Planner may READ: the budget left and the mechanical estimate of each kind of action (never produced by it). Plain lines for its
   * context; written nowhere else (a ticket system refuses them: itsm/spendGuard.ts).
   */
  plannerLines(scopeByKind: Partial<Record<ActionKind, string>> = {}): string[] {
    const s: BudgetSource | undefined = this.source.get();
    const lines = [s ? `Budget left: ${usd(s.remaining)} of ${usd(s.limit)}${s.kind === 'estimated' ? " (estimated from J.O.B.S's own records)" : s.stale ? ' (developer portal, an earlier read: it could not be read now)' : ' (developer portal)'}` : 'Budget left: not known'];
    for (const k of ACTION_KINDS) lines.push(`Estimate, ${k}: ${this.estimate(k, scopeByKind[k] ?? '').text} (computed from recorded runs; read-only for you)`);
    return lines;
  }

  deliveryLine(key: string): string | undefined {
    const s = this.runs.spentOn(key);
    return s.usd > 0 ? spendLine(s) : undefined;
  }
}

let hub: BudgetHub | undefined;
export const setBudgetHub = (h: BudgetHub | undefined): void => void (hub = h);
export const getBudgetHub = (): BudgetHub | undefined => hub;
