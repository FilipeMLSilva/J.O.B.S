// Test doubles for budget/*.

import type { BudgetLimits, BudgetSettings, BudgetSidecar, BudgetSnapshot, BudgetView } from './ports.js';

export class FakeBudgetSidecar implements BudgetSidecar {
  calls: Array<{ method: string; params: unknown }> = [];
  failWith: Error | undefined;
  answer: unknown = {
    requests: 12,
    runs: 3,
    inputChars: 4000,
    outputChars: 9000,
    breachesToday: 0,
    limits: { perRun: 25, perDay: 300 },
    cost: 'unavailable',
  };

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    if (this.failWith) {
      throw this.failWith;
    }
    return this.answer as T;
  }
}

export class FakeBudgetSettings implements BudgetSettings {
  constructor(public limits: BudgetLimits = { maxModelRequestsPerRun: 25, maxModelRequestsPerDay: 300 }) {}
  read(): BudgetLimits {
    return this.limits;
  }
}

export class FakeBudgetView implements BudgetView {
  updates: BudgetSnapshot[] = [];
  details: BudgetSnapshot[] = [];
  update(snapshot: BudgetSnapshot): void {
    this.updates.push(snapshot);
  }
  showDetail(snapshot: BudgetSnapshot): void {
    this.details.push(snapshot);
  }
}
