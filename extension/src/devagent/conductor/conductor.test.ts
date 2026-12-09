// B8b M2 + M3: the conductor runs the plan's sub-plans as a DAG (cap, one writer per worktree, failure isolation), and a sub-plan gets only its own toolset.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conduct, MAX_AT_ONCE, type ConductorPorts, type SubRunContext } from './conductor.js';
import { territoryOf, TerritoryError } from './territory.js';
import type { SubPlan } from '../pipeline/planContract.js';

const T = { timeout: 20_000 };
const sub = (id: string, over: Partial<SubPlan> = {}): SubPlan => ({ id, repo: `repo-${id}`, dependsOn: [], agent: 'development', model: 'Default', items: [], capabilities: ['edit.worktree'], criteria: [1], ...over });
const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

/** A scripted run port: each sub-plan takes `ticks` event-loop turns; it records start/finish order and the concurrency seen per worktree and overall. */
function scripted(opts: { ticks?: number; fail?: string[]; throws?: string[] } = {}) {
  const started: string[] = [];
  const finished: string[] = [];
  const ctxs = new Map<string, SubRunContext>();
  let now = 0;
  let peak = 0;
  const perTree = new Map<string, number>();
  let treePeak = 0;
  const ports: ConductorPorts = {
    async run(ctx) {
      started.push(ctx.sub.id);
      ctxs.set(ctx.sub.id, ctx);
      now++;
      peak = Math.max(peak, now);
      perTree.set(ctx.worktree, (perTree.get(ctx.worktree) ?? 0) + 1);
      treePeak = Math.max(treePeak, perTree.get(ctx.worktree)!);
      for (let i = 0; i < (opts.ticks ?? 3); i++) await tick();
      now--;
      perTree.set(ctx.worktree, perTree.get(ctx.worktree)! - 1);
      finished.push(ctx.sub.id);
      if (opts.throws?.includes(ctx.sub.id)) throw new Error(`${ctx.sub.id} blew up`);
      return opts.fail?.includes(ctx.sub.id) ? { ok: false as const, reason: `${ctx.sub.id} failed its checks` } : { ok: true as const };
    },
    record: () => undefined,
  };
  return { ports, started, finished, ctxs, peak: () => peak, treePeak: () => treePeak };
}

test('B8b M2: sub-plans run in dependsOn order', T, async () => {
  const s = scripted();
  const r = await conduct([sub('c', { dependsOn: ['b'] }), sub('b', { dependsOn: ['a'] }), sub('a')], s.ports);
  assert.deepEqual(s.started, ['a', 'b', 'c']);
  assert.deepEqual(r.outcomes.map((o) => o.status), ['done', 'done', 'done']);
  assert.deepEqual(r.needsYou, []);
});

test('B8b M2: at most MAX_AT_ONCE (3) run at once; the rest queue in plan order and all complete', T, async () => {
  assert.equal(MAX_AT_ONCE, 3);
  const s = scripted();
  const subs = Array.from({ length: 6 }, (_, i) => sub(`s${i}`));
  const r = await conduct(subs, s.ports);
  assert.equal(s.peak(), 3);
  assert.equal(r.peak, 3);
  assert.deepEqual(s.started, ['s0', 's1', 's2', 's3', 's4', 's5'], 'queued in plan order');
  assert.equal(r.outcomes.filter((o) => o.status === 'done').length, 6);
});

test('B8b M2: a plan with 12 sub-plans runs at most 3 at a time and all 12 complete (no limit on the total)', T, async () => {
  const s = scripted({ ticks: 2 });
  const subs = Array.from({ length: 12 }, (_, i) => sub(`s${i}`, i >= 6 ? { dependsOn: [`s${i - 6}`] } : {}));
  const r = await conduct(subs, s.ports);
  assert.equal(s.peak(), 3);
  assert.equal(s.finished.length, 12);
  assert.ok(r.outcomes.every((o) => o.status === 'done'));
  for (let i = 6; i < 12; i++) assert.ok(s.finished.indexOf(`s${i - 6}`) < s.started.indexOf(`s${i}`), `s${i} started after s${i - 6} finished`);
});

test('B8b M2: a 3-sub-plan plan on 3 repos runs all 3 in parallel', T, async () => {
  const s = scripted();
  const r = await conduct([sub('a', { repo: 'x' }), sub('b', { repo: 'y' }), sub('c', { repo: 'z' })], s.ports);
  assert.equal(s.peak(), 3);
  assert.equal(r.peak, 3);
});

test('B8b M2: two sub-plans on the same repo never run together (one writer per worktree), even when ready and under the cap', T, async () => {
  const s = scripted();
  const r = await conduct([sub('a', { repo: 'shop' }), sub('b', { repo: 'SHOP' }), sub('c', { repo: undefined }), sub('d', { repo: undefined })], s.ports);
  assert.equal(s.treePeak(), 1);
  assert.equal(s.peak(), 2, 'shop and the primary repo run side by side, never two in one');
  assert.ok(r.outcomes.every((o) => o.status === 'done'));
  assert.ok(s.finished.indexOf('a') < s.started.indexOf('b') && s.finished.indexOf('c') < s.started.indexOf('d'));
});

test('B8b M2: a failing sub-plan stops its dependents (transitively) and goes to Needs you; independent ones continue', T, async () => {
  const s = scripted({ fail: ['a'] });
  const r = await conduct([sub('a'), sub('b', { dependsOn: ['a'] }), sub('c', { dependsOn: ['b'] }), sub('d'), sub('e', { dependsOn: ['d'] })], s.ports);
  const by = Object.fromEntries(r.outcomes.map((o) => [o.id, o.status]));
  assert.deepEqual(by, { a: 'failed', b: 'skipped', c: 'skipped', d: 'done', e: 'done' });
  assert.deepEqual(s.started.sort(), ['a', 'd', 'e']);
  assert.equal(r.needsYou.length, 3);
  assert.match(r.needsYou[0]!, /^a: failed \(a failed its checks\)/);
  assert.match(r.needsYou[1]!, /^b: did not run \(it depends on a, which failed\)/);
  assert.match(r.needsYou[2]!, /^c: did not run \(it depends on b, which was stopped\)/);
});

test('B8b M2: a sub-plan whose run throws fails only itself', T, async () => {
  const s = scripted({ throws: ['a'] });
  const r = await conduct([sub('a'), sub('b')], s.ports);
  assert.equal(r.outcomes[0]!.status, 'failed');
  assert.match(r.outcomes[0]!.reason ?? '', /a blew up/);
  assert.equal(r.outcomes[1]!.status, 'done');
});

test('B8b M2: each sub-plan runs with its own agent, model and worktree; a cycle that got past the checks is stopped, never run or dropped', T, async () => {
  const s = scripted();
  const r = await conduct([sub('a', { agent: 'J.O.B.S Researcher', model: 'claude-opus-5.5', repo: 'x' }), sub('b', { agent: 'dev', model: 'Default', repo: 'y' }), sub('p', { dependsOn: ['q'] }), sub('q', { dependsOn: ['p'] })], s.ports);
  assert.equal(s.ctxs.get('a')!.agent, 'J.O.B.S Researcher');
  assert.equal(s.ctxs.get('a')!.model, 'claude-opus-5.5');
  assert.equal(s.ctxs.get('b')!.agent, 'dev');
  assert.notEqual(s.ctxs.get('a')!.worktree, s.ctxs.get('b')!.worktree);
  assert.deepEqual(r.outcomes.map((o) => o.status), ['done', 'done', 'skipped', 'skipped']);
  assert.equal(r.needsYou.length, 2);
});

test('B8b M2: an empty plan completes with nothing run', T, async () => {
  const r = await conduct([], scripted().ports);
  assert.deepEqual(r, { outcomes: [], needsYou: [], peak: 0 });
});

// ------------------------------------------------------------------------------------------------------------ M3: plan territory

const withTools = (ids: string[]): SubPlan => sub('t', { toolset: { tools: ids.map((id) => ({ id })), playbooks: [] } });

test('plan territory: a tool outside the sub-plan toolset is refused in code and recorded; one inside is allowed', T, async () => {
  const lines: string[] = [];
  const t = territoryOf(withTools(['jobs_readFile', 'jobs_editFile']), (l) => lines.push(l));
  let ran = 0;
  assert.equal(await t.use('jobs_editFile', () => ++ran), 1);
  assert.equal(t.allows('jobs_readFile'), true);
  await assert.rejects(t.use('jobs_awsWrite', () => ++ran), (e: unknown) => e instanceof TerritoryError && /plan-territory.*jobs_awsWrite is outside its toolset/.test(e.message));
  assert.equal(ran, 1, 'the outside tool never ran');
  assert.equal(t.allows('jobs_provisionRepo'), false);
  assert.deepEqual(t.refusals().map((r) => r.tool), ['jobs_awsWrite', 'jobs_provisionRepo']);
  assert.equal(lines.length, 2);
});

test('plan territory: a sub-plan with no resolved toolset has no tools (fails closed)', T, async () => {
  const t = territoryOf(sub('x'));
  assert.equal(t.allows('jobs_editFile'), false);
  assert.deepEqual(t.tools, []);
});

test('plan territory: the conductor hands each sub-plan ONLY its own territory', T, async () => {
  const s = scripted();
  await conduct([{ ...sub('a'), toolset: { tools: [{ id: 'only_a' }], playbooks: [] } }, { ...sub('b'), toolset: { tools: [{ id: 'only_b' }], playbooks: [] } }], s.ports);
  assert.deepEqual(s.ctxs.get('a')!.territory.tools, ['only_a']);
  assert.equal(s.ctxs.get('a')!.territory.allows('only_b'), false);
  assert.equal(s.ctxs.get('b')!.territory.allows('only_b'), true);
});
