//

import type { PlanStore } from '../devagent/pipeline/planStore.js';
import { planInstructionsRefusal } from '../devagent/pipeline/plan.js';
import type { RunMemory } from '../devagent/pipeline/runMemory.js';
import type { PipelineRunInput } from '../devagent/pipeline/session.js';

export interface BackToPlanningDeps {
  /** Closes every pending question of the ticket as replaced (`GateRegistry.replace`). */
  replace(key: string, why: string): unknown;
  running(key: string): boolean;
  wait?(ms: number): Promise<void>;
  memory: RunMemory;
  store: PlanStore;
  /** Removes `plan-<KEY>.md` (the plan question shows it; the planner writes the new one there). */
  removePlanFile(key: string): Promise<void>;
  /** The run's recorded worktrees. */
  worktrees(key: string): Promise<string[]>;
  /** A worktree back to where its branch started (cockpit/letGoGit.ts `resetWorktree`). */
  resetWorktree(path: string): Promise<{ said: string }>;
  /** Starts the run again (the `jobs.devAgent` command). */
  start(input: PipelineRunInput): unknown;
}

export interface BackToPlanningRequest {
  key: string;
  /** The text box: what to change in the plan. */
  words: string;
  /** The person's choice: keep the code change in the worktrees, or drop it. */
  keepChange: boolean;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function backToPlanning(req: BackToPlanningRequest, d: BackToPlanningDeps): Promise<string> {
  const key = req.key.toUpperCase();
  const words = req.words.trim();
  if (!words) return 'Write what to change in the box first: it is what the planner is sent back with.';
  const tooLong = planInstructionsRefusal(words);
  if (tooLong) return tooLong;
  d.replace(key, 'going back to Planning with your instructions');
  for (let n = 0; n < 80 && d.running(key); n++) await (d.wait ?? sleep)(250);
  if (d.running(key)) return `${key}'s run did not end yet, so nothing was changed. Try again in a moment.`;
  // The plan it replaces goes to the planner: the approved one from run storage, else the run memory's.
  const memo = await d.memory.read(key).catch(() => undefined);
  const previous = ((await d.store.read(key).catch(() => undefined))?.text ?? memo?.plan ?? '').trim();
  if (memo) await d.memory.write(key, { ...memo, plan: undefined, planAt: undefined, planApproved: false, planStructured: undefined }).catch(() => undefined);
  await d.removePlanFile(key).catch(() => undefined);
  const said: string[] = [];
  if (req.keepChange) said.push('The code change is kept in the worktrees; the new plan\'s Development starts from it');
  else {
    const wts = await d.worktrees(key).catch(() => [] as string[]);
    for (const wt of wts) said.push((await d.resetWorktree(wt)).said);
    if (!wts.length) said.push('no worktree of the run was recorded, so no code was dropped');
  }
  void d.start({ ticketKey: key, rewind: 'planning', instructions: words, ...(previous ? { previous } : {}) });
  return `${key}: back to Planning with your words${previous ? ' and the previous plan' : ''}. ${said.join('. ')}. The run starts again there.`;
}
