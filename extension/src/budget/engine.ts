// Pure orchestration for the budget view (the design notes D5): read the
// limits from settings, ask the sidecar for today's counted usage, hand a
// snapshot to the view. Enforcement itself is in the sidecar (jobs-audit's
// BudgetGuard); this only shows it.

import { snapshotFromStatus, unavailableSnapshot } from './format.js';
import { creditLines, type CreditService } from './credits.js';
import type { BudgetSettings, BudgetSidecar, BudgetSnapshot, BudgetStatusPayload, BudgetView } from './ports.js';

export interface BudgetEngineOptions {
  sidecar: BudgetSidecar;
  settings: BudgetSettings;
  view: BudgetView;
  storagePath: string;
  /** Extra detail lines (requests by model role). */
  extraDetail?: () => string[];
  /** Item 2: the credit budget; its lines and level join the snapshot. */
  credits?: CreditService;
}

export class BudgetEngine {
  private last: BudgetSnapshot | undefined;

  constructor(private readonly options: BudgetEngineOptions) {}

  /** Re-reads settings and usage and updates the view. Never throws. */
  async refresh(): Promise<BudgetSnapshot> {
    const { sidecar, settings, view, storagePath } = this.options;
    const limits = settings.read();
    let snapshot: BudgetSnapshot;
    try {
      const status = await sidecar.request<Partial<BudgetStatusPayload>>('budget/status', {
        storagePath,
        maxModelRequestsPerRun: limits.maxModelRequestsPerRun,
        maxModelRequestsPerDay: limits.maxModelRequestsPerDay,
      });
      snapshot = snapshotFromStatus(limits, status);
    } catch (err) {
      snapshot = unavailableSnapshot(limits, err instanceof Error ? err.message : String(err));
    }
    if (this.options.credits) {
      const c = creditLines(this.options.credits);
      const rank = { unavailable: 0, ok: 1, near: 2, breached: 3 } as const;
      snapshot = { ...snapshot, detail: [...snapshot.detail, ...c.lines], level: rank[c.level] > rank[snapshot.level] ? c.level : snapshot.level };
    }
    const extra = this.options.extraDetail?.() ?? [];
    if (extra.length > 0) snapshot = { ...snapshot, detail: [...snapshot.detail, ...extra] };
    this.last = snapshot;
    view.update(snapshot);
    return snapshot;
  }

  /** `J.O.B.S: Show budget`: refresh, then show the detail. */
  async showBudget(): Promise<void> {
    const snapshot = await this.refresh();
    this.options.view.showDetail(snapshot);
  }

  get lastSnapshot(): BudgetSnapshot | undefined {
    return this.last;
  }
}
