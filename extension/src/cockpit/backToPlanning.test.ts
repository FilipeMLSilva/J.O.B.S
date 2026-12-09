// "Back to Planning" from the Validation card. The text box is the planner's revision input and the planner is given its previous plan; the run goes back to
// Planning through the existing rewind path (the question closed as replaced, the run ended, the plan forgotten, the run started again at Planning); the code change is kept
// or dropped as the person chose.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryPlanStore } from '../devagent/pipeline/planStore.js';
import type { RunMemo } from '../devagent/pipeline/runMemory.js';
import type { PipelineRunInput } from '../devagent/pipeline/session.js';
import { backToPlanning, type BackToPlanningDeps } from './backToPlanning.js';

const T = { timeout: 30_000 };

function rig(over: Partial<BackToPlanningDeps> & { runningFor?: number } = {}) {
  const log: string[] = [];
  const started: PipelineRunInput[] = [];
  let memo: RunMemo | undefined = { ticket: 'h', plan: '## Files\n- memo plan', planApproved: true, planAt: 1 };
  let running = over.runningFor ?? 0;
  const store = new MemoryPlanStore();
  const deps: BackToPlanningDeps = {
    replace: (key, why) => void log.push(`replace:${key}:${why}`),
    running: () => running-- > 0,
    wait: async () => undefined,
    memory: { read: async () => memo, write: async (_k, m) => void (memo = m), clear: async () => void (memo = undefined) },
    store,
    removePlanFile: async (key) => void log.push(`rm-plan-file:${key}`),
    worktrees: async () => ['/wt/a', '/wt/b'],
    resetWorktree: async (p) => (log.push(`reset:${p}`), { said: `reset ${p}` }),
    start: (input) => void started.push(input),
    ...over,
  };
  return { deps, log, started, store, memoNow: () => memo };
}

test('the words and the previous plan go to the planner, the run starts again at Planning, and the question is closed as replaced', T, async () => {
  const r = rig();
  await r.store.save({ key: 'SHOP-1', text: '## Files\n- stored approved plan', approvedAt: 5 });
  const out = await backToPlanning({ key: 'shop-1', words: 'the cart must also be cleared', keepChange: true }, r.deps);
  assert.deepEqual(r.started, [{ ticketKey: 'SHOP-1', rewind: 'planning', instructions: 'the cart must also be cleared', previous: '## Files\n- stored approved plan' }]);
  assert.ok(r.log[0]!.startsWith('replace:SHOP-1:going back to Planning'));
  assert.match(out, /SHOP-1: back to Planning/);
});

test('the plan is forgotten (so a new one is written and asked) and its file removed', T, async () => {
  const r = rig();
  await backToPlanning({ key: 'SHOP-1', words: 'x', keepChange: true }, r.deps);
  assert.equal(r.memoNow()?.plan, undefined);
  assert.equal(r.memoNow()?.planApproved, false);
  assert.ok(r.log.includes('rm-plan-file:SHOP-1'));
});

test('with no stored plan the run memory\'s plan is the previous one', T, async () => {
  const r = rig();
  await backToPlanning({ key: 'SHOP-1', words: 'x', keepChange: true }, r.deps);
  assert.equal(r.started[0]!.previous, '## Files\n- memo plan');
});

test('Keep the change: no worktree is touched and it says so; Drop the change: every worktree of the run is reset', T, async () => {
  const keep = rig();
  const kept = await backToPlanning({ key: 'SHOP-1', words: 'x', keepChange: true }, keep.deps);
  assert.ok(!keep.log.some((l) => l.startsWith('reset:')));
  assert.match(kept, /code change is kept/i);
  const drop = rig();
  const dropped = await backToPlanning({ key: 'SHOP-1', words: 'x', keepChange: false }, drop.deps);
  assert.deepEqual(drop.log.filter((l) => l.startsWith('reset:')), ['reset:/wt/a', 'reset:/wt/b']);
  assert.match(dropped, /reset \/wt\/a/);
});

test('no words, nothing is done: the box is the planner\'s revision input', T, async () => {
  const r = rig();
  const out = await backToPlanning({ key: 'SHOP-1', words: '   ', keepChange: true }, r.deps);
  assert.match(out, /Write what to change/);
  assert.deepEqual([r.log, r.started], [[], []]);
});

test('a run that is still working after the wait changes nothing and starts nothing', T, async () => {
  const r = rig({ runningFor: 1000 });
  const out = await backToPlanning({ key: 'SHOP-1', words: 'x', keepChange: false }, r.deps);
  assert.match(out, /did not end yet/);
  assert.deepEqual(r.started, []);
  assert.ok(!r.log.some((l) => l.startsWith('reset:')), 'nothing is dropped when the run did not stop');
  assert.equal(r.memoNow()?.planApproved, true);
});

test('Words longer than the planner takes are refused in words, nothing is cut, nothing started', T, async () => {
  const r = rig();
  const out = await backToPlanning({ key: 'SHOP-1', words: 'x'.repeat(8001), keepChange: true }, r.deps);
  assert.match(out, /^Refused, nothing was sent back: the instructions are 8001 characters and the planner takes at most 8000\./);
  assert.deepEqual(r.started, []);
  assert.deepEqual(r.log, [], 'the question was not replaced either');
  const ok = await backToPlanning({ key: 'SHOP-1', words: 'y'.repeat(6000), keepChange: true }, rig().deps);
  assert.match(ok, /back to Planning/);
});
