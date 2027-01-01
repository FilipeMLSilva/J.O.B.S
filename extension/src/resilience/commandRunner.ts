// Runs one `gh` or `git` command under the resilience policy (the design notes, F3). `NodeCommandRunner` calls this around its
// single-try `runOnce`. In order: the command gets a time limit; a transient failure is repeated a bounded number of times with
// a growing wait; every retry, every give-up and every failure that has a known next step leaves a sanitised report (a
// retry that worked too: that is the point); and the final stderr says the cause AND the next step.
//
// Reports for failures that a repeat cannot fix (not installed, not signed in, a rate limit) are written once per process per
// class: a person without `gh` would otherwise produce a report per call. `vscode`-free.

import { classifyFailure, isTransientResult, kindFor, nextStep, planFor, TIMED_OUT_CODE, type CommandOutcome, type FailureClass } from './commandPolicy.js';
import { resilience, type ResilienceSink } from './report.js';
import { retryTransient } from './retry.js';
import { ghTurn } from '../pace/gh.js';
import { tunable } from './tunables.js';

export interface PolicyDeps {
  sink?: ResilienceSink;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const reportedOnce = new Set<string>();

/** Test hook: forget which one-per-process reports were already written. */
export function resetReportedOnce(): void {
  reportedOnce.clear();
}

/** `runOnce(timeoutMs)` is one try of the command, resolving (never rejecting) with its outcome. */
export async function runWithPolicy(command: string, args: string[], runOnce: (timeoutMs: number | undefined) => Promise<CommandOutcome>, deps: PolicyDeps = {}): Promise<CommandOutcome> {
  const plan = planFor(command, args);
  if (!plan) return runOnce(undefined);

  const sink = deps.sink ?? resilience;
  const timeoutMs = tunable(plan.timeoutKey);
  const attempts = plan.repeatable ? tunable(plan.attemptsKey) : 1;
  let timeouts = 0;
  let firstFailure: CommandOutcome | undefined;
  const once1 = plan.program === 'gh' ? (): Promise<CommandOutcome> => ghTurn(args, plan.repeatable, () => runOnce(timeoutMs)) : (): Promise<CommandOutcome> => runOnce(timeoutMs);
  const result = await retryTransient<CommandOutcome>(once1, {
    attempts,
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    ...(deps.random ? { random: deps.random } : {}),
    // A timeout is repeated once: three tries of two minutes each is not "graceful", it is a hang with extra steps.
    transient: ({ value }) => {
      if (!value || value.code === 0) return false;
      if (value.code === TIMED_OUT_CODE && ++timeouts > 1) return false;
      return isTransientResult(plan, value);
    },
    succeeded: ({ value }) => value?.code === 0,
    onRetry: ({ outcome }) => {
      firstFailure ??= outcome.value;
    },
  });

  const last = (result.value ?? { code: 1, stdout: '', stderr: String(result.error ?? 'unknown error') }) as CommandOutcome;
  if (last.code === 0) {
    if (result.recovered) {
      sink.report({ kind: kindFor(plan, 'transient'), outcome: 'recovered', attempts: result.attempts, subject: plan.subject, via: 'retry', stage: plan.program, sample: firstFailure?.stderr ?? '' });
    }
    return last;
  }

  const cls: FailureClass | undefined = classifyFailure(plan, last);
  if (!cls) return last; // a failure that is not ours to explain (the command's own, specific message stands)
  const step = nextStep(plan, cls, result.attempts, timeoutMs);
  const stderr = `${[last.stderr.trimEnd(), step].filter(Boolean).join('\n')}\n`;
  const retried = result.attempts > 1;
  const once = ['not-installed', 'auth', 'rate-limit'].includes(cls);
  const key = `${plan.program}:${cls}`;
  if (!once || !reportedOnce.has(key)) {
    if (once) reportedOnce.add(key);
    sink.report({ kind: kindFor(plan, cls), outcome: 'gave-up', attempts: result.attempts, subject: plan.subject, via: retried ? 'retry' : 'none', stage: plan.program, sample: last.stderr });
  }
  return { ...last, stderr };
}
