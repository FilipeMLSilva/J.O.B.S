// D5: the `jobs.budget.*` limits as `pipeline/runLive` / `adhoc/run` /
// `po/*Start` params. The sidecar's `budget_rpc::limits_from_params` reads
// exactly these two keys; an absent source sends nothing, so the sidecar's
// own defaults apply (an explicit 0 means "no limit").

import type { BudgetLimits } from '../budget/ports.js';

export interface BudgetParams {
  maxModelRequestsPerRun?: number;
  maxModelRequestsPerDay?: number;
}

export function budgetParams(read?: () => BudgetLimits): BudgetParams {
  if (!read) return {};
  const limits = read();
  return {
    maxModelRequestsPerRun: limits.maxModelRequestsPerRun,
    maxModelRequestsPerDay: limits.maxModelRequestsPerDay,
  };
}

/** Defaults of `jobs.budget.*`; shared by the extension's settings reader and the headless config. */
export const DEFAULT_MAX_REQUESTS_PER_RUN = 25;
/** None unless the person sets one (budgets differ by person and month). */
export const DEFAULT_MAX_REQUESTS_PER_DAY = 0;

function nonNegative(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/** `jobs.budget.*` limits from any key/value reader (VS Code settings or the headless config). */
export function budgetLimitsFrom(get: (key: 'maxModelRequestsPerRun' | 'maxModelRequestsPerDay') => unknown): BudgetLimits {
  return {
    maxModelRequestsPerRun: nonNegative(get('maxModelRequestsPerRun'), DEFAULT_MAX_REQUESTS_PER_RUN),
    maxModelRequestsPerDay: nonNegative(get('maxModelRequestsPerDay'), DEFAULT_MAX_REQUESTS_PER_DAY),
  };
}
