import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// Clicking a stage of the run's bar goes back to it; only back, never forward, and nothing pushed is undone.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rewindPlan, rewindTargets, type RewindStage } from './rewind.js';
import { renderBar } from './focus.js';

// The Validation question ends Checks
const IDS = ['research', 'planning', 'development', 'tests', 'self-review', 'checks', 'docs', 'commit-push', 'pr'];
const bar = (at: number, state: RewindStage['state'] = 'waiting'): RewindStage[] => IDS.map((id, n) => ({ id, name: id, state: n < at ? 'done' : n === at ? state : 'todo' }));

test('only the stages at or before where the run is can be clicked; never while it works, never Commit & Push or PR; 2.5.5: also once it pushed', () => {
  assert.deepEqual([...rewindTargets(bar(1), { busy: false }).keys()], ['research', 'planning'], 'waiting at Planning: Planning itself and Research');
  assert.deepEqual([...rewindTargets(bar(5, 'failed'), { busy: false }).keys()], ['research', 'planning', 'development', 'tests', 'self-review', 'checks']);
  assert.equal(rewindTargets(bar(4), { busy: true }).size, 0, 'busy working: nothing');
  assert.deepEqual([...rewindTargets(bar(7), { busy: false }).keys()], IDS.slice(0, 7), 'at Commit & Push: every step before it, not Commit & Push');
  assert.deepEqual([...rewindTargets(bar(8), { busy: false }).keys()], IDS.slice(0, 7), 'pushed: any step before Commit & Push (the next push updates the same pull request)');
  assert.match(rewindTargets(bar(1), { busy: false }).get('planning')!, /^Go back to planning: Kept: the research\. Forgotten: the plan/);
});

test('what each step undoes: Research forgets all, Planning the plan, Development the code; later steps keep the code and resume there', () => {
  assert.deepEqual([rewindPlan('research', 'R').memo, rewindPlan('research', 'R').discardCode], ['all', true]);
  assert.deepEqual([rewindPlan('planning', 'P').memo, rewindPlan('planning', 'P').discardCode], ['plan', true]);
  assert.deepEqual([rewindPlan('development', 'D').memo, rewindPlan('development', 'D').discardCode, rewindPlan('development', 'D').from], ['keep', true, undefined]);
  assert.deepEqual([rewindPlan('tests', 'T').memo, rewindPlan('tests', 'T').discardCode, rewindPlan('tests', 'T').from], ['keep', false, 'tests']);
});

test('Self-Review is a clickable stage like Validation: the code is kept and the run resumes there', () => {
  // Tests comes before Self-Review
  assert.deepEqual([...rewindTargets(bar(4), { busy: false }).keys()], ['research', 'planning', 'development', 'tests', 'self-review'], 'at Self-Review: it and every step before it');
  const p = rewindPlan('self-review', 'Self-Review');
  assert.deepEqual([p.memo, p.discardCode, p.from], ['keep', false, 'self-review']);
  assert.match(rewindTargets(bar(5), { busy: false }).get('self-review')!, /^Go back to self-review: Kept: the research, the approved plan and the code/);
});

test('a clickable stage is drawn as a button with the rewind act; the others are not', () => {
  const html = renderBar([{ name: 'Research', id: 'research', state: 'done', rewind: 'Go back to Research' }, { name: 'Planning', id: 'planning', state: 'todo' }]);
  assert.match(html, /<li class="stage done rw" role="button" tabindex="0" data-act="rewind" data-data="research" title="Go back to Research">/);
  assert.match(html, /<li class="stage todo"><i/);
});

import { barOf } from './focus.js';

test('While a live action is checked, the run\'s step waits (yellow) and Planning works (blue); the working stage is drawn blue', () => {
  const steps = IDS.map((id) => ({ id, label: id })) as never;
  const rec = { kind: 'run', stage: 'development', status: 'running', steps } as const;
  const plain = barOf(rec as never)!;
  assert.deepEqual(plain.slice(0, 3).map((s) => s.state), ['done', 'done', 'current']);
  const checking = barOf({ ...rec, liveCheck: { by: 'planner', action: 'aws lambda update-function-configuration', since: 1 } } as never)!;
  assert.deepEqual(checking.slice(0, 4).map((s) => s.state), ['done', 'current', 'waiting', 'todo']);
  assert.match(renderBar(checking), /<li class="stage current" aria-current="step"><i aria-hidden="true"><\/i><span>planning<\/span>/);
});

test('The bar shows Self-Review between Development and Validation, current while it runs, from the recorded steps or the stage list', async () => {
  const { buildSteps } = await import('../devagent/pipeline/steps.js');
  const { NONE_SKIPPED } = await import('../autonomy/perGate.js');
  const { parseStage, advance, reviseResetStage } = await import('./ledger.js');
  assert.equal(reviseResetStage('[jobs-devagent] self-review sent the change back to Development'), 'Development', 'a blocking review sends the bar back to Development');
  const stage = advance('Development', parseStage('[jobs-devagent] step self-review')!);
  assert.equal(stage, 'Self-Review');
  assert.equal(advance(stage, parseStage('[jobs-devagent] self-review: round 1 of 2 by opus: fix, 1 finding(s) about the tests and the commit')!), 'Self-Review', 'its own lines hold the bar');
  const recorded = barOf({ kind: 'run', stage, status: 'running', steps: buildSteps(NONE_SKIPPED) })!;
  assert.deepEqual(recorded.slice(3, 6).map((s) => [s.id, s.name, s.state]), [['tests', 'Tests', 'done'], ['self-review', 'Self-Review', 'current'], ['checks', 'Checks', 'todo']]);
  const legacy = barOf({ kind: 'run', stage, status: 'running' })!;
  assert.deepEqual(legacy[4], { name: 'Self-Review', id: 'self-review', state: 'current' });
  assert.match(renderBar(recorded), /<li class="stage current" aria-current="step"><i aria-hidden="true"><\/i><span>Self-Review<\/span>/);
});

test('A run sent back (stage bar, re-plan from the chat, adopted work) moves the bar back to that step; re-plan and adoption lines are Activity only', async () => {
  const { WorkLedger, MemoryLedgerStore, reviseResetStage } = await import('./ledger.js');
  assert.equal(reviseResetStage('[jobs-devagent] rewind: back to planning with your instructions for the plan'), 'Planning');
  assert.equal(reviseResetStage('[jobs-devagent] rewind: back to self-review; the change in the worktree is kept (2 file(s)), Development is not run again'), 'Self-Review');
  const L = new WorkLedger(new MemoryLedgerStore());
  L.startRun('ABC-1', 'ABC-1');
  L.noteLine('ABC-1', '[jobs-devagent] step validation');
  L.noteLine('ABC-1', '[jobs-devagent] rewind: back to planning with your instructions for the plan');
  assert.equal(L.list()[0]!.stage, 'Planning');
  for (const line of ['[jobs-devagent] adopted: 2 files changed, 1 local commit in acme/acme-app (not pushed)', '[jobs-devagent] replan: run the tests and commit', '[jobs-devagent] replaced: going back to Planning', '[jobs-devagent] sync: found work of ABC-1'])
    L.noteLine('ABC-1', line);
  assert.equal(L.list()[0]!.stage, 'Planning', 'quoted words ("commit", "tests") never move the bar');
  assert.match(L.list()[0]!.log ?? '', /adopted: 2 files changed, 1 local commit in acme\/acme-app/);
});

// B8d D4 (D3 ruling 4): rewind.ts no longer keeps its own copy of the bar-state union (it had the removed 2.4.4 'unconfirmed'): it uses the shared BarStage type.
test('D4: rewind.ts takes the bar state from the shared BarStage type, with no copy of the old union', () => {
  const src = readFileSync(join(__dirname, 'rewind.ts'), 'utf8');
  assert.doesNotMatch(src, /unconfirmed/);
  assert.match(src, /BarStage\['state'\]/);
});

test('A rewind to Validation (an older name, the gate\'s step) goes to Checks; anything else unknown is refused', async () => {
  const { rewindStepOf, isRewindStep } = await import('./rewind.js');
  assert.equal(rewindStepOf('validation'), 'checks');
  assert.equal(rewindStepOf('tests'), 'tests');
  assert.equal(rewindStepOf('pr'), undefined);
  assert.equal(isRewindStep('validation'), false);
});
