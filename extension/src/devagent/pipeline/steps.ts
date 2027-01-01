// The milestones of a Dev pipeline run, and the list a run RECORDS when it starts.
//   1 Research  2 Planning  3 Development  4 Tests  5 Self-Review  6 Checks  7 Validation  8 Documentation  9 Commit & Push  10 PR
// (then "bump Self-Review after Tests so the reviewer can look at the tests for improvements as well": it reads the change and its tests)
//Validation is the criteria checklist after Checks, ticked by
// the tests where they proved a criterion, by the person for the rest.
// Self-Review (J.O.B.S checks its own change before the person validates it) always runs: it asks nothing, so no autonomy skip covers it.
// The cockpit's lifecycle bar is drawn from the recorded list (`WorkRecord.steps`), so a toggle in the middle of a run never reshapes the bar:
//   - a milestone that is ONLY a question (Validation) is ABSENT when autonomy skips it;
//   - a milestone that still works when its question is skipped (Planning still writes the plan; Documentation, Commit & Push and PR still run) stays,
//     marked `auto: true` (the bar draws a small "auto" marker).
// Pure. `vscode`-free.

import type { RunStep } from '../../cockpit/ledger.js';
import type { SkipSettings } from '../../autonomy/perGate.js';

/** The milestones, in order, with the label the bar draws. */
export const STEP_DEFS: readonly { id: RunStep['id']; label: string }[] = [
  { id: 'research', label: 'Research' },
  { id: 'planning', label: 'Planning' },
  { id: 'development', label: 'Development' },
  { id: 'tests', label: 'Tests' },
  { id: 'self-review', label: 'Self-Review' },
  { id: 'checks', label: 'Checks' },
  { id: 'docs', label: 'Documentation' },
  { id: 'commit-push', label: 'Commit & Push' },
  { id: 'pr', label: 'PR' },
];

/** The skip setting that covers each step's question (a step with none never asks). */
const SKIP_OF: Partial<Record<RunStep['id'], keyof SkipSettings>> = {
  planning: 'planning',
  docs: 'docs',
  'commit-push': 'commitPush',
  pr: 'pr',
};

/** Steps that exist only to ask the person: with their question skipped they leave the bar. */
// Validation is the criteria checklist: with its question skipped the tests still tick it, and with no automated E2E it is asked anyway
const QUESTION_ONLY: ReadonlySet<RunStep['id']> = new Set([]);

/** a takeover run's first milestone: the previous owner's branch, checked out and brought up to date. */
export const CHECKOUT_STEP: RunStep = { id: 'checkout-pull', label: 'Checkout & Pull' };

/** The run's step list, fixed from the skips as they are when the run STARTS. A takeover run starts with Checkout & Pull. */
export function buildSteps(skips: SkipSettings, opts: { takeover?: boolean; /** Left out in the person's flow "Develop a ticket": they are not on the bar. */ without?: readonly string[] } = {}): RunStep[] {
  const out: RunStep[] = opts.takeover ? [{ ...CHECKOUT_STEP }] : [];
  for (const def of STEP_DEFS) {
    if (opts.without?.includes(def.id)) continue;
    const skip = SKIP_OF[def.id];
    const skipped = skip !== undefined && skips[skip];
    if (skipped && QUESTION_ONLY.has(def.id)) continue;
    out.push({ id: def.id, label: def.label, ...(skipped ? { auto: true } : {}) });
  }
  return out;
}
