// Candidate against baseline, and the one amber line of the Agents screen. Pure; `vscode`-free.
//   parity   : the candidate passes as many fixtures as the J.O.B.S default on the same model: the screen shows NOTHING;
//   better   : more (shown nowhere: there is nothing to warn about);
//   worse    : fewer: the amber line "Warning: X checks failed, degraded performance" (assign is never blocked);
//   not-run  : the candidate or the baseline did not complete (a credit cap, the kill switch, ...): NEVER a pass.
// There is no "not checked" state (TODO-2.5.0): with no result at all the screen is silent, so a run that could not start is said in the chat.

import type { Comparison, NotRunReason, SlotRun } from './types.js';

export function compare(candidate: SlotRun | undefined, baseline: SlotRun | undefined): Comparison {
  if (!candidate) return { kind: 'not-run', reason: 'no-result' };
  if (candidate.notRun) return { kind: 'not-run', reason: candidate.notRun };
  if (candidate.total === 0) return { kind: 'not-run', reason: 'no-fixtures' };
  if (!baseline || baseline.notRun || baseline.total === 0) return { kind: 'not-run', reason: 'no-baseline' };
  if (candidate.version !== baseline.version) return { kind: 'not-run', reason: 'no-baseline', detail: 'the baseline was measured on other fixtures' };
  const base = new Set(baseline.fixtures.filter((f) => f.outcome === 'pass').map((f) => f.id));
  const mine = new Set(candidate.fixtures.filter((f) => f.outcome === 'pass').map((f) => f.id));
  if (candidate.passed < baseline.passed) return { kind: 'worse', passed: candidate.passed, baseline: baseline.passed, total: candidate.total, regressions: [...base].filter((id) => !mine.has(id)) };
  if (candidate.passed > baseline.passed) return { kind: 'better', passed: candidate.passed, baseline: baseline.passed, total: candidate.total };
  return { kind: 'parity', passed: candidate.passed, total: candidate.total };
}

const NOT_RUN_TEXT: Record<NotRunReason, string> = {
  'credit-cap': 'credit cap',
  killed: 'J.O.B.S is stopped',
  secret: 'a probable secret was in a fixture',
  'no-model': 'the model is not available',
  error: 'the check could not start',
  'no-fixtures': 'no fixtures',
};

/** The line the Agents screen shows for one step row, or undefined for nothing (parity, better, no result, no baseline). */
export function checkLine(c: Comparison | undefined): string | undefined {
  if (!c) return undefined;
  if (c.kind === 'worse') {
    const n = Math.max(1, c.regressions.length);
    return `Warning: ${n} ${n === 1 ? 'test' : 'tests'} failed, degraded performance`;
  }
  if (c.kind === 'not-run' && c.reason !== 'no-baseline' && c.reason !== 'no-result' && c.reason !== 'no-fixtures') return `Checks not run: ${NOT_RUN_TEXT[c.reason]}`;
  return undefined;
}
