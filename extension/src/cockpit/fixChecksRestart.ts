// The cockpit's "Fix failing pipelines" restart, with its decisions in one `vscode`-free place so a test can drive it.
// The panel supplies the ports (recorded worktrees, the branch of a worktree, the run registry, the gate registry, GitHub, the sidecar scan, the
// Development launch); the rules come from devagent/pipeline/fixChecks.ts:
//   - the restart is taken only by a worktree of the PR's repo AND branch (`restartWorktree`);
//   - the pending question is replaced only after the old run ended (`settleThenReplace`);
//   - CI text reaches the task fenced, secret-scanned and capped (`fenceCiText`, through addressPlan.ts `fencedCheckReports`).

import { fencedCheckReports, fixChecksTask, type AddressPr } from './addressPlan.js';
import { restartWorktree, settleThenReplace } from '../devagent/pipeline/fixChecks.js';

export interface FixChecksPr extends AddressPr {
  failingChecks: readonly string[];
}

export interface FixChecksPorts {
  /** The ticket's recorded worktrees (repo -> folder). */
  worktrees(): Promise<Readonly<Record<string, string>>>;
  /** The branch checked out in a worktree folder; undefined when it cannot be read. */
  branchOf(path: string): Promise<string | undefined>;
  /** Is a run of this ticket in flight? */
  running(): boolean;
  /** Waits for the old run to end (polling); true when it did. */
  waitEnded(): Promise<boolean>;
  /** Closes the ticket's pending pipeline questions. */
  replaceGate(why: string): void;
  /** The check runs of the head commit (GitHub's `check-runs` body); rejects or gives undefined when unreadable. */
  checkRuns(): Promise<unknown>;
  /** True when the text probably holds a secret. */
  scan(text: string): Promise<boolean>;
  recordPlan(plan: string): Promise<void>;
  /** Starts Development again with the task (code kept). */
  start(task: string): void;
  say(message: string): void;
  trace(line: string): void;
  /** The run's line in the cockpit's ledger. */
  note(line: string): void;
  /** Wraps the long part in the cockpit's busy line, ending with the message `work` returns. */
  withBusy(label: string, work: () => Promise<string>): Promise<void>;
}

/**
 * True when the restart was handled here (the caller stops); false when it falls through to the Dev chat (no worktree of this run for the PR).
 */
export async function restartForChecksFlow(ports: FixChecksPorts, pr: FixChecksPr, key: string, name: string): Promise<boolean> {
  const k = key.toUpperCase();
  const worktrees = await ports.worktrees().catch(() => ({}) as Record<string, string>);
  if (!(await restartWorktree(worktrees, { repo: pr.repo, headRef: pr.headRef }, ports.branchOf))) return false;
  if (ports.running()) {
    ports.say(`${k}'s run is working on a step right now. Fix the pipelines of ${name} once it asks its next question, or stop it with Stop all.`);
    return true;
  }
  await ports.withBusy(`Sending ${k} back to Development to fix the pipelines of ${name}`, async () => {
    const settled = await settleThenReplace(
      async () => !ports.running() || (await ports.waitEnded()),
      () => ports.replaceGate(`the pipelines of ${name} failed: back to Development to fix them`),
    );
    if (!settled.replaced) return `${k}'s run did not end yet, so nothing was changed. Try again in a moment.`;
    const body = await ports.checkRuns().catch(() => undefined);
    const reports = await fencedCheckReports(body, ports.scan);
    const task = fixChecksTask({ repo: pr.repo, number: pr.number, title: pr.title, headRef: pr.headRef }, pr.failingChecks, reports);
    await ports.recordPlan(`## Fix the failing pipelines of ${name}\n\n${task}`).catch(() => undefined);
    const failing = pr.failingChecks.join(', ') || reports.map((r) => r.name).join(', ') || 'see the checks';
    ports.note(`[jobs-devagent] the pipelines of ${name} failed (${failing}): back to Development, on top of the change already on the branch`);
    ports.trace(`[jobs-cockpit] ${k}: pipelines of ${name} failed (${failing}); back to Development with the code kept (${reports.length} report(s) from GitHub)`);
    ports.start(task);
    return `${k}: back to Development to fix ${failing}, on top of the change already on the branch. The fix goes through Tests, Self-Review, Checks, Validation and the rest, and is pushed to ${name}.`;
  });
  return true;
}
