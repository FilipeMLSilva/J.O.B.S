// B8b M1: the person's own per-step model or agent pick REPLACES the Planner's choice for a sub-plan, and the run's Activity says so.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyPersonPicks, pickOf } from './picks.js';
import type { StructuredPlan, SubPlan } from '../pipeline/planContract.js';

const T = { timeout: 20_000 };
const sub = (id: string, over: Partial<SubPlan> = {}): SubPlan => ({ id, dependsOn: [], agent: 'development', model: 'claude-opus-5.5', items: [], capabilities: ['edit.worktree'], criteria: [1], ...over });
const plan = (subs: SubPlan[]): StructuredPlan => ({ plan: 'p', items: [], criteriaMapping: [], capabilities: [], risks: [], subPlans: subs });

test('B8b M1: a person pick replaces the Planner choice and is said; no pick leaves the plan alone', T, () => {
  const out = applyPersonPicks(plan([sub('x'), sub('y', { agent: 'J.O.B.S Researcher' })]), { model: (s) => (s.id === 'x' ? 'claude-sonnet-5.5' : undefined), agent: (s) => (s.id === 'y' ? 'dev' : undefined) });
  assert.equal(out.plan.subPlans![0]!.model, 'claude-sonnet-5.5');
  assert.equal(out.plan.subPlans![0]!.agent, 'development', 'untouched');
  assert.equal(out.plan.subPlans![1]!.agent, 'dev');
  assert.equal(out.plan.subPlans![1]!.model, 'claude-opus-5.5');
  assert.equal(out.lines.length, 2);
  assert.match(out.lines[0]!, /sub-plan x: your model pick claude-sonnet-5\.5 replaces the Planner's claude-opus-5\.5/);
  assert.match(out.lines[1]!, /sub-plan y: your agent pick dev replaces the Planner's J\.O\.B\.S Researcher/);
  const same = applyPersonPicks(plan([sub('x')]), { model: () => 'claude-opus-5.5' });
  assert.deepEqual(same.lines, [], 'a pick equal to the plan changes nothing');
  assert.deepEqual(applyPersonPicks(plan([sub('x')]), undefined).lines, []);
  assert.equal(applyPersonPicks(plan([sub('x')]), { model: () => '  ' }).plan.subPlans![0]!.model, 'claude-opus-5.5', 'a blank pick is no pick');
});

test('B8b M1: a plan with no sub-plans is one sub-plan: pickOf resolves its Default against the person pick', T, () => {
  const one: StructuredPlan = { plan: 'p', items: [], criteriaMapping: [], capabilities: [], risks: [] };
  const r = pickOf(one, { model: () => 'claude-sonnet-5.5' });
  assert.equal(r.length, 1);
  assert.equal(r[0]!.id, 'main');
  assert.equal(r[0]!.model, 'claude-sonnet-5.5');
  assert.equal(r[0]!.agent, 'Default');
});
