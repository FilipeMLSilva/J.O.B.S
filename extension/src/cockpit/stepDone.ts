//

import type { StepPhase, WorkRecord } from './ledger.js';

/**
 * Is this phase still open? A failed phase is; a phase sent back is, unless a later phase of the same step finished (the next round passed); a phase
 * still queued or running is open once the run is past its step. A phase done, or redone (superseded by the step's next round), is not.
 */
export function phaseOpen(phases: readonly StepPhase[], at: number, passed: boolean): boolean {
  const p = phases[at]!;
  if (p.status === 'done' || p.status === 'redone') return false;
  // A round that failed or was sent back is closed by a later round of the
  // same step that finished; a phase left queued or running in a step the run has left is a line the step never closed, not work left open
  if (p.status === 'failed' || p.status === 'sent-back') return !phases.slice(at + 1).some((x) => x.status === 'done');
  return false;
}

/** The open phases of one step (`passed`: the run is past that step, or finished). */
export function openPhasesOf(phases: readonly StepPhase[], passed: boolean): StepPhase[] {
  return phases.filter((_, n) => phaseOpen(phases, n, passed));
}

export interface OpenStep {
  id: string;
  label: string;
  open: StepPhase[];
}

/**
 * The steps of a run that are behind it (or all of them, once it finished) with phases still open and not confirmed by the person. `upTo`: the index in
 * the run's steps it is at (exclusive); undefined means every step.
 */
export function openSteps(raw: (Pick<WorkRecord, 'steps' | 'progress' | 'confirmedSteps'> & Partial<Pick<WorkRecord, 'kind' | 'status' | 'stage'>>) | undefined, upTo?: number): OpenStep[] {
  // the bar's order (an older run's recorded steps redrawn in today's order): `upTo` is a position on that bar
  const record = inCurrentOrder(raw);
  if (!record?.steps?.length) return [];
  const confirmed = new Set(record.confirmedSteps ?? []);
  const out: OpenStep[] = [];
  if (record.progress?.length) {
    record.steps.forEach((s, n) => {
      if (upTo !== undefined && n >= upTo) return;
      if (confirmed.has(s.id)) return;
      const got = record.progress?.find((p) => p.step === s.id);
      // An earlier run's phases are its history, not work this run left open
      const phases = got && !got.earlier ? got.phases : [];
      const open = openPhasesOf(phases, true);
      if (open.length) out.push({ id: s.id, label: s.label, open });
    });
  }
  if (upTo === undefined) for (const s of notReached(record)) if (!confirmed.has(s.id)) out.push({ id: s.id, label: s.label, open: [{ id: `unreached:${s.id}`, label: 'not reached', status: 'queued' }] });
  return out;
}

const STAGE_ALIAS: Readonly<Record<string, string>> = { documentation: 'docs', commit: 'commit-push', 'git-commit': 'commit-push', push: 'commit-push', 'docs-commit': 'docs', setup: 'planning', write: 'development', hooks: 'checks', checker: 'checks' };
const norm = (s: string | undefined): string => (s ?? '').toLowerCase().replace(/&/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * The steps a FINISHED run never reached: it ended at Commit & Push (committed, not pushed) and the PR step was
 * never run. Those are open too, so the run waits on the person (resume it, or confirm it stops there) instead of passing for done.
 */
export function notReached(raw: Partial<Pick<WorkRecord, 'kind' | 'status' | 'stage' | 'steps'>> | undefined): { id: string; label: string }[] {
  const record = inCurrentOrder(raw);
  if (!record?.steps?.length || record.kind !== 'run' || record.status !== 'done' || !record.stage) return [];
  const k = norm(record.stage);
  const want = STAGE_ALIAS[k] ?? k;
  const at = record.steps.findIndex((s) => s.id === want || norm(s.label) === want);
  return at < 0 ? [] : record.steps.slice(at + 1).map((s) => ({ id: s.id, label: s.label }));
}

/** One line naming the open steps and why: "Development (Opus integration: still 2 fix(es) open); Self-Review (round 1: sent back)". */
export function openStepsLine(steps: readonly OpenStep[]): string {
  return steps
    .map((s) => `${s.label} (${s.open.slice(0, 3).map((p) => `${p.label}${p.detail ? `: ${p.detail.replace(/\s+/g, ' ').slice(0, 80)}` : ''}`).join('; ')}${s.open.length > 3 ? `; ${s.open.length - 3} more` : ''})`)
    .join('; ');
}

/** The pipeline's milestones in the order the pipeline runs them now (devagent/pipeline/steps.ts STEP_DEFS). */
const CURRENT_ORDER = ['checkout-pull', 'research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs', 'commit-push', 'pr'];

/**
 * A run recorded its milestones when it started, in the
 * order of that day. Its bar is drawn in today's order (Tests before Self-Review, then Checks), and without a Validation step (the criteria checklist
 * is the end of Checks). The labels and the `auto` marks the run recorded are kept.
 */
export function inCurrentOrder<R extends Partial<Pick<WorkRecord, 'steps'>>>(record: R | undefined): R | undefined {
  const steps = record?.steps;
  // Validation is the end of Checks: a run that recorded it as a step of its own draws without it
  if (!steps?.length || !steps.every((s) => CURRENT_ORDER.includes(s.id) || s.id === 'validation')) return record;
  const kept = steps.filter((s) => s.id !== 'validation');
  const sorted = [...kept].sort((a, b) => CURRENT_ORDER.indexOf(a.id) - CURRENT_ORDER.indexOf(b.id));
  return sorted.every((s, i) => s === steps[i]) && sorted.length === steps.length ? record : { ...record!, steps: sorted };
}
