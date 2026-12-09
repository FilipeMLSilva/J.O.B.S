// The Planner's seat in the dispute chain. It rules on a disputed finding AGAINST the approved plan, as a single call. Unsure, no plan, a malformed answer,
// a ruling without a reason or a failed call are all "undecided", which goes on to the person. Its ruling is advice that is RECORDED; it never labels RLCD.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ActionRecorder, MemoryRecordFile } from '../../runner/record.js';
import { createDisputeChain, type DisputeCase } from './disputes.js';
import { createPlannerResolver } from './disputePlanner.js';

const T = { timeout: 30_000 };
const CASE: DisputeCase = {
  key: 'SHOP-1',
  finding: { severity: 'blocking', file: 'src/b.ts', line: 9, problem: 'no null check', fix: 'add a guard' },
  answer: 'It is guarded at src/b.ts:4.',
  cited: ['src/b.ts:4-6'],
  criteria: ['ACC-1: it works'],
  plan: '## Files\n- src/b.ts\n## Approach\n- guard the input first',
};

function scripted(answer: string | Error, over: { scan?: () => Promise<boolean> } = {}) {
  const prompts: string[] = [];
  return {
    prompts,
    deps: {
      ask: async (p: string) => {
        prompts.push(p);
        if (answer instanceof Error) throw answer;
        return { text: answer, model: 'opus-x' };
      },
      scan: over.scan ?? (async () => false),
    },
  };
}
const J = (decision: string, reason = 'the plan says so'): string => JSON.stringify({ decision, reason });

test('the Planner rules for the writer or for the reviewer against the plan, as ONE call', T, async () => {
  for (const d of ['writer', 'reviewer'] as const) {
    const s = scripted(J(d));
    const v = await createPlannerResolver(s.deps).decide(CASE);
    assert.deepEqual(v, { decision: d, reason: 'the plan says so' });
    assert.equal(s.prompts.length, 1);
  }
});

test('the input carries the plan, the criteria, the finding and the writer\'s answer as fenced DATA, after the agent file instructions', T, async () => {
  const s = scripted(J('writer'));
  await createPlannerResolver({ ...s.deps, instructions: async () => 'DISPUTE FILE TEXT' }).decide({ ...CASE, plan: 'PLAN ``` inside' });
  const p = s.prompts[0]!;
  assert.ok(p.startsWith('DISPUTE FILE TEXT'));
  assert.match(p, /no null check/);
  assert.match(p, /It is guarded at src\/b\.ts:4\./);
  assert.match(p, /ACC-1: it works/);
  assert.match(p, /PLAN '''/, 'a fence inside the plan cannot close it');
  assert.match(p, /DATA/);
});

test('no approved plan: undecided, and nothing is sent', T, async () => {
  const s = scripted(J('writer'));
  for (const plan of [undefined, '', '   ']) {
    const v = await createPlannerResolver(s.deps).decide({ ...CASE, ...(plan === undefined ? { plan: undefined } : { plan }) });
    assert.equal(v.decision, 'undecided');
  }
  assert.equal(s.prompts.length, 0);
});

test('unsure, malformed, an unreasoned ruling, a secret, a thrown error: all undecided, never a throw', T, async () => {
  const cases: [string | Error, { scan?: () => Promise<boolean> }?][] = [
    [J('undecided', 'the plan does not say')],
    ['I think the writer is right'],
    [J('maybe')],
    [JSON.stringify({ decision: 'writer' })],
    [J('writer', '  ')],
    [J('writer'), { scan: async () => true }],
    [new Error('boom')],
  ];
  for (const [a, over] of cases) {
    const v = await createPlannerResolver(scripted(a, over).deps).decide(CASE);
    assert.equal(v.decision, 'undecided', String(a));
  }
});

test('the ruling is recorded in the action record (the model, the outcome)', T, async () => {
  const file = new MemoryRecordFile();
  const rec = new ActionRecorder(file, '/runs/SHOP-1', 'SHOP-1', 'planning');
  await createPlannerResolver({ ...scripted(J('reviewer')).deps, record: () => rec }).decide(CASE);
  assert.equal(rec.totals().lines, 1);
  assert.match(JSON.stringify([...file.files.values()]), /dispute/);
});

test('in the chain the Planner comes after RLCD, and an undecided Planner reaches the person', T, async () => {
  const rlcd = { id: 'rlcd' as const, decide: async () => ({ decision: 'undecided' as const }) };
  const ruled = await createDisputeChain({ rlcd, planner: createPlannerResolver(scripted(J('writer')).deps) })(CASE);
  assert.deepEqual([ruled.decision, ruled.decision !== 'person' && ruled.by], ['writer', 'planner']);
  const open = await createDisputeChain({ rlcd, planner: createPlannerResolver(scripted(J('undecided')).deps) })(CASE);
  assert.equal(open.decision, 'person');
  assert.deepEqual(open.tried, ['rlcd', 'planner']);
});
