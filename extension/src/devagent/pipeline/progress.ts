// A step's phases, for the cockpit's Progress tab. `emitPhase(runId, step, phase)` is the ONE helper every step uses to say what it
// is doing: it upserts the phase into the run's `WorkRecord.progress` (through the run's recorder, which the host binds to the work ledger) and, when a
// phase finishes or fails, writes one timestamped line to the Activity log ("[jobs-devagent] phase checks: typecheck (api) done"). A phase that is still
// queued or running only updates the record. Never throws: progress is a convenience, never a reason for a run to stop.
//
// The wave-2 team orchestrator (Opus work items, parallel Sonnet writers) emits its items through here as phases of `development` and `tests`, with
// `repo`, `writer` and `round` set. The session binds a run at its start and unbinds it at its end (`bindRun`).
// `vscode`-free.

import type { ChangeFile, RunStep, StepPhase, StepProgress } from '../../cockpit/ledger.js';

/** What a run writes to the cockpit's ledger. The host binds it to `WorkLedger` (`patchRun`); tests bind a fake. */
export interface RunRecorder {
  /** The run's milestones, fixed when it starts. */
  steps(steps: RunStep[]): void;
  /** Each repo's worktree of this run. */
  worktrees(list: { repo: string; path: string }[]): void;
  /** The +/- files of the pending gate's change (Validation, Commit & Push); `undefined` clears them. */
  gateFiles(files: ChangeFile[] | undefined): void;
  /** Every step's phases. */
  progress(progress: StepProgress[]): void;
}

interface Bound {
  recorder: RunRecorder;
  trace: (line: string) => void;
  now: () => Date;
  progress: StepProgress[];
  /** The steps this run has started, so a step entered again is known as a new round. */
  started: Set<string>;
}

const bound = new Map<string, Bound>();

/**
 * The steps BEFORE `step` (in
 * `order`) that this run left with a phase still open: failed or sent back, and no later phase of the same step finished (the `stepDone` rule).
 */
export function openBehind(runId: string, step: string, order: readonly string[]): { step: string; open: StepPhase[] }[] {
  const b = bound.get(runId);
  const at = order.indexOf(step);
  if (!b || at <= 0) return [];
  const out: { step: string; open: StepPhase[] }[] = [];
  for (const id of order.slice(0, at)) {
    const phases = b.progress.find((p) => p.step === id)?.phases ?? [];
    const open = phases.filter((p, n) => (p.status === 'failed' || p.status === 'sent-back') && !phases.slice(n + 1).some((x) => x.status === 'done'));
    if (open.length) out.push({ step: id, open: open.map((x) => ({ ...x })) });
  }
  return out;
}

/** A writer's files in a phase's line: "1 file: src/a.ts", "5 files: a, b, c, d and 1 more". */
export function filesLine(files: readonly { path: string; deleted?: boolean }[]): string {
  const n = files.length;
  const shown = files.slice(0, 4).map((f) => `${f.path}${f.deleted ? ' (deleted)' : ''}`).join(', ');
  return `${n} file${n === 1 ? '' : 's'}${n ? `: ${shown}${n > 4 ? ` and ${n - 4} more` : ''}` : ''}`;
}

/** Binds a run: from now `emitPhase(runId, ...)` writes through `recorder` and logs through `trace`. Returns the unbind. */
export function bindRun(runId: string, recorder: RunRecorder, trace: (line: string) => void, now: () => Date = () => new Date()): () => void {
  bound.set(runId, { recorder, trace, now, progress: [], started: new Set() });
  return () => void bound.delete(runId);
}

/** The phases recorded so far for a bound run (a copy). */
export function progressOf(runId: string): StepProgress[] {
  return (bound.get(runId)?.progress ?? []).map((p) => ({ step: p.step, phases: p.phases.map((x) => ({ ...x })) }));
}

/** One phase of a step: its id names it (the same id again updates it). A finished or failed phase is also one Activity line. */
export function emitPhase(runId: string, step: RunStep['id'], phase: StepPhase): void {
  const b = bound.get(runId);
  if (!b) return;
  try {
    let entry = b.progress.find((p) => p.step === step);
    if (!entry) {
      entry = { step, phases: [] };
      b.progress.push(entry);
    }
    const at = entry.phases.findIndex((x) => x.id === phase.id);
    if (at >= 0) entry.phases[at] = { ...entry.phases[at], ...phase };
    else entry.phases.push({ ...phase });
    b.recorder.progress(b.progress.map((p) => ({ step: p.step, phases: p.phases.map((x) => ({ ...x })) })));
    if (phase.status === 'done' || phase.status === 'failed' || phase.status === 'sent-back') {
      const where = phase.repo ? ` (${phase.repo})` : '';
      const why = phase.detail ? `: ${phase.detail.replace(/\s+/g, ' ').slice(0, 160)}` : '';
      b.trace(`[jobs-devagent] phase ${step}: ${phase.label}${where} ${phase.status === 'sent-back' ? 'sent back' : phase.status}${why} (${b.now().toISOString().slice(11, 19)})`);
    }
  } catch {
    // never throws
  }
}

/**
 * A step that starts again in the same run (a revise, a
 * Self-Review fix round, a hook fix) supersedes what its earlier round left failed or sent back: those phases read `redone`, not open. The first start
 * only records the step.
 */
export function startStep(runId: string, step: RunStep['id']): void {
  const b = bound.get(runId);
  if (!b) return;
  try {
    if (!b.started.has(step)) {
      b.started.add(step);
      return;
    }
    const entry = b.progress.find((p) => p.step === step);
    if (!entry?.phases.some((x) => x.status === 'failed' || x.status === 'sent-back')) return;
    // A failed or sent-back work item
    // (a writer's part) is dropped, since the next round writes its own; a failed phase is re-run under its own id and turns green in place when it passes
    entry.phases = entry.phases.filter((x) => !(x.writer && (x.status === 'failed' || x.status === 'sent-back'))).map((x) => (x.status === 'failed' || x.status === 'sent-back' ? { ...x, status: 'redone' as const } : x));
    b.recorder.progress(b.progress.map((p) => ({ step: p.step, phases: p.phases.map((x) => ({ ...x })) })));
  } catch {
    // never throws
  }
}
