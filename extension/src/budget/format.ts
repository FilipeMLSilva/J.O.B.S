// Pure formatting for the budget view. A figure that is not a real number in
// the payload is shown as unavailable, never estimated; cost is always
// unavailable because `vscode.lm` reports no dollar figure.

import type { BudgetLimits, BudgetSnapshot, BudgetStatusPayload } from './ports.js';

export const NEAR_FRACTION = 0.8;

const COST_LINE = 'Cost: unavailable (Copilot via vscode.lm reports no dollar figure)';

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function limitWord(limit: number): string {
  return limit > 0 ? String(limit) : 'no limit';
}

export function unavailableSnapshot(limits: BudgetLimits, reason: string): BudgetSnapshot {
  return {
    text: 'J.O.B.S budget: unavailable',
    detail: [
      `Budget: unavailable (${reason})`,
      `Per-run limit: ${limitWord(limits.maxModelRequestsPerRun)} model requests`,
      `Per-day limit: ${limitWord(limits.maxModelRequestsPerDay)} model requests`,
      COST_LINE,
    ],
    level: 'unavailable',
  };
}

export function snapshotFromStatus(limits: BudgetLimits, status: Partial<BudgetStatusPayload> | undefined): BudgetSnapshot {
  if (!status || !isCount(status.requests)) {
    return unavailableSnapshot(limits, 'the sidecar did not report today\'s usage');
  }
  const perDay = limits.maxModelRequestsPerDay;
  const perRun = limits.maxModelRequestsPerRun;
  const used = status.requests;

  let level: BudgetSnapshot['level'] = 'ok';
  if (perDay > 0 && used >= perDay) {
    level = 'breached';
  } else if (perDay > 0 && used >= perDay * NEAR_FRACTION) {
    level = 'near';
  }

  const text = perDay > 0 ? `J.O.B.S budget: ${used}/${perDay} requests today` : `J.O.B.S budget: ${used} requests today (no limit)`;

  const detail = [
    perDay > 0 ? `Model requests today: ${used} of ${perDay}` : `Model requests today: ${used} (no daily limit)`,
    `Per-run limit: ${limitWord(perRun)} model requests`,
    isCount(status.runs) ? `Runs today: ${status.runs}` : 'Runs today: unavailable',
    isCount(status.inputChars) && isCount(status.outputChars)
      ? `Characters today: ${status.inputChars} sent, ${status.outputChars} received`
      : 'Characters today: unavailable',
    isCount(status.breachesToday) && status.breachesToday > 0
      ? `Runs stopped by the budget today: ${status.breachesToday}`
      : 'Runs stopped by the budget today: 0',
    COST_LINE,
  ];
  return { text, detail, level };
}
