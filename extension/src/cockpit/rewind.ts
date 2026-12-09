// "clicking each of the stages up top reverts to that step. If I click Planning, everything is undone and it goes back to
// re-planning. You can't skip forward, only back." The pure rules: which stages of a run's bar can be clicked, and what going back to each
// one undoes. Nothing that was pushed is undone (Commit & Push and the PR are never a target, and once the branch is pushed no stage is).
// No `vscode` import.

import type { BarStage } from './focus.js';

export type RewindStep = 'research' | 'planning' | 'development' | 'self-review' | 'validation' | 'tests' | 'checks' | 'docs';

// Validation is the end of Checks (a rewind to it starts at Checks)
const ORDER: readonly RewindStep[] = ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs'];

export function isRewindStep(s: unknown): s is RewindStep {
  return typeof s === 'string' && (ORDER as readonly string[]).includes(s);
}

/** The step a rewind goes to; Validation (an older name, or the gate's step) is Checks. */
export function rewindStepOf(s: unknown): RewindStep | undefined {
  if (s === 'validation') return 'checks';
  return isRewindStep(s) ? s : undefined;
}

export const REWIND_STEPS: readonly RewindStep[] = ORDER;

/** What going back to a step does. `memo`: what the run memory forgets; `discardCode`: the worktrees go back to the branch's start; `from`: the run resumes there with the code kept. */
export interface RewindPlan {
  memo: 'all' | 'plan' | 'keep';
  discardCode: boolean;
  from?: RewindStep;
  lines: string[];
}

export function rewindPlan(step: RewindStep, label: string): RewindPlan {
  const restart = `The run starts again at ${label}; the steps after it run again, with their questions.`;
  switch (step) {
    case 'research':
      return { memo: 'all', discardCode: true, lines: ['Forgotten: the research and the plan.', 'Discarded from the run\'s worktrees: every uncommitted change and local commit (a backup is kept first, and how to restore it is said).', restart] };
    case 'planning':
      return { memo: 'plan', discardCode: true, lines: ['Kept: the research.', 'Forgotten: the plan (a new one is written and asked again).', 'Discarded from the run\'s worktrees: every uncommitted change and local commit (a backup is kept first, and how to restore it is said).', restart] };
    case 'development':
      return { memo: 'keep', discardCode: true, lines: ['Kept: the research and the approved plan.', 'Discarded from the run\'s worktrees: every uncommitted change and local commit (a backup is kept first; the change is written again).', restart] };
    default:
      return { memo: 'keep', discardCode: false, from: step, lines: ['Kept: the research, the approved plan and the code in the worktrees.', restart] };
  }
}

export interface RewindStage {
  id?: string;
  name: string;
  state: BarStage['state'];
}

/**
 * The stages that can be clicked: a rewind step at or before where the run is (the stage it waits or failed at included), only when the run is
 * not busy working (a question or a stop is fine) and nothing was pushed. Returns the stage ids with the hover text.
 */
export function rewindTargets(bar: readonly RewindStage[], o: { busy: boolean }): Map<string, string> {
  const out = new Map<string, string>();
  if (o.busy) return out;
  // A run that pushed (or finished) goes back too; its next push updates
  // the same pull request
  let cur = bar.findIndex((s) => s.state === 'current' || s.state === 'waiting' || s.state === 'failed');
  if (cur < 0) cur = bar.findIndex((s) => s.state === 'todo') - 1;
  if (cur < 0) cur = bar.length - 1;
  bar.forEach((s, n) => {
    if (n > cur || !isRewindStep(s.id)) return;
    out.set(s.id, `Go back to ${s.name}: ${rewindPlan(s.id, s.name).lines.join(' ')} Asks first.`);
  });
  return out;
}
