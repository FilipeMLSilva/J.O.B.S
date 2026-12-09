// + M2: the Planner's plan is a schema (items with files and a criterion, a criteria mapping, capabilities, risks) next to the human-readable text, the
// call goes through `runner.call`, and `verify()` checks it in code under the rule `plan-checks` (13.2 files exist or are marked new, 13.3 every item cites a criterion
// and every criterion is mapped, every capability is on the closed list, no code block). One re-plan with the refusals, then Needs you. Scripted model ports only.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { hardlines, resetHardlines } from '../../hardlines/index.js';
import { ActionRecorder, MemoryRecordFile } from '../../runner/record.js';
import { CAPABILITIES } from '../../contract/types.js';
import type { PlanInput } from './plan.js';
import { capabilityCatalogue, createRunnerPlanner, existsInRoots, makePlanContract, OUTSIDE_READS, parseStructuredPlan, planChecks, structuredPlanPrompt, type PlanEnv, type StructuredPlan } from './planContract.js';

const T = { timeout: 30_000 };
afterEach(() => resetHardlines());

const TEXT = '## Files\n- src/a.ts: the change\n\n## Approach\n- do it\n\n## Criteria mapping\n- 1: item a\n- 2: item b\n\n## Risks\n- none found\n\n## Test plan\n- a test per criterion\n';
const good = (over: Partial<StructuredPlan> = {}): StructuredPlan => ({
  plan: TEXT,
  items: [
    { id: 'a', files: [{ path: 'src/a.ts' }], criterion: 1 },
    { id: 'b', files: [{ path: 'src/b.ts', new: true }], criterion: 2 },
  ],
  criteriaMapping: [
    { criterion: 1, items: ['a'] },
    { criterion: 2, items: ['b'] },
  ],
  capabilities: ['read.worktree', 'edit.worktree'],
  risks: ['none found'],
  ...over,
});
const env = (over: Partial<PlanEnv> = {}): PlanEnv => ({ criteriaCount: 2, fileExists: async (_repo, p) => p === 'src/a.ts', ...over });
const input: PlanInput = { key: 'SHOP-1', title: 'Shop', description: 'd', research: '', criteria: ['ACC-1: one', 'ACC-2: two'], files: ['src/a.ts'], repos: ['shop'] };

test('parse: a well-formed plan is accepted whole', T, () => {
  const r = parseStructuredPlan(JSON.stringify(good()));
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.value, good());
});

test('parse: a malformed plan is refused, never partly used', T, () => {
  const g = good();
  const bad: unknown[] = [
    'not json at all',
    { ...g, plan: 'no headings here, just prose that is long enough to pass a length check on its own' },
    { ...g, items: [] },
    { ...g, items: [{ id: 'a', files: 'src/a.ts', criterion: 1 }] },
    { ...g, items: [{ id: '', files: [{ path: 'x' }], criterion: 1 }] },
    { ...g, items: [{ id: 'a', files: [{ path: 'x' }], criterion: 'one' }] },
    { ...g, items: [g.items[0], { ...g.items[0] }] },
    { ...g, criteriaMapping: 'x' },
    { ...g, capabilities: 'edit.worktree' },
    { ...g, risks: [1] },
    { ...g, items: [{ id: 'a', files: [], criterion: 1 }] },
  ];
  for (const b of bad) {
    const r = parseStructuredPlan(typeof b === 'string' ? b : JSON.stringify(b));
    assert.equal(r.ok, false, JSON.stringify(b)?.slice(0, 80));
  }
});

test('13.2: a file that does not exist and is not marked new is refused, with the list', T, async () => {
  const f = await planChecks(good({ items: [{ id: 'a', files: [{ path: 'src/a.ts' }, { path: 'src/ghost.ts' }, { path: 'lib/ghost2.ts' }], criterion: 1 }, { id: 'b', files: [{ path: 'src/b.ts', new: true }], criterion: 2 }] }), env());
  assert.equal(f.length, 1);
  assert.equal(f[0]!.check, 'plan-checks');
  assert.match(f[0]!.text, /src\/ghost\.ts/);
  assert.match(f[0]!.text, /lib\/ghost2\.ts/);
  assert.doesNotMatch(f[0]!.text, /src\/a\.ts[^:]*not found/);
});

test('13.2: a file marked new is fine when it is absent, refused when it already exists', T, async () => {
  assert.deepEqual(await planChecks(good(), env()), []);
  const f = await planChecks(good({ items: [{ id: 'a', files: [{ path: 'src/a.ts', new: true }], criterion: 1 }, { id: 'b', files: [{ path: 'src/b.ts', new: true }], criterion: 2 }] }), env());
  assert.equal(f.length, 1);
  assert.match(f[0]!.text, /src\/a\.ts/);
  assert.match(f[0]!.text, /already exists/);
});

test('13.2: an absolute path or one that climbs out of the repository is never resolved', T, async () => {
  const f = await planChecks(good({ items: [{ id: 'a', files: [{ path: '../secret.txt' }, { path: '/etc/passwd' }, { path: 'C:\\x\\y.ts' }], criterion: 1 }, { id: 'b', files: [{ path: 'src/b.ts' }], criterion: 2 }] }), env({ fileExists: async () => true }));
  assert.equal(f.length, 1);
  assert.match(f[0]!.text, /\.\.\/secret\.txt/);
  assert.match(f[0]!.text, /\/etc\/passwd/);
});

test('13.3: an item that cites no (or an unknown) criterion is refused', T, async () => {
  const f = await planChecks(good({ items: [{ id: 'a', files: [{ path: 'src/a.ts' }], criterion: 0 }, { id: 'b', files: [{ path: 'src/b.ts', new: true }], criterion: 9 }] }), env());
  const text = f.map((x) => x.text).join('\n');
  assert.match(text, /item a cites no criterion/);
  assert.match(text, /item b cites criterion 9/);
});

test('13.3: a criterion no item serves is refused, and so is a mapping to an item that does not exist', T, async () => {
  const f = await planChecks(good({ criteriaMapping: [{ criterion: 1, items: ['a', 'zzz'] }] }), env());
  const text = f.map((x) => x.text).join('\n');
  assert.match(text, /criterion 2 is not covered/);
  assert.match(text, /unknown item zzz/);
});

test('13.3: with no written criteria there is nothing to cite, so only the files are checked', T, async () => {
  assert.deepEqual(await planChecks(good({ criteriaMapping: [] }), env({ criteriaCount: 0 })), []);
});

test('capabilities: a name off the closed list, and "ungranted", are refused', T, async () => {
  const f = await planChecks(good({ capabilities: ['edit.worktree', 'git.push', 'ungranted'] }), env());
  const text = f.map((x) => x.text).join('\n');
  assert.match(text, /git\.push/);
  assert.match(text, /ungranted/);
  assert.deepEqual(await planChecks(good({ capabilities: CAPABILITIES.filter((c) => !OUTSIDE_READS.includes(c)) }), env()), []);
});

test('A read of an outside system is refused (the writer runs no tool before it answers), pointing at notAchievable', T, async () => {
  const f = await planChecks(good({ capabilities: ['edit.worktree', 'aws.read'] }), env());
  assert.equal(f.length, 1);
  assert.match(f[0]!.text, /aws\.read.*the writers cannot read outside systems.*notAchievable entry \(missingCapability "aws\.read before planning"\)/);
  assert.match(structuredPlanPrompt({ ...input, catalogue: '' }), /OUTSIDE FACTS: the writers answer in ONE pass/);
});

test('"protected" files are parsed (path, repo, why); one an item also changes is refused', T, async () => {
  const r = parseStructuredPlan(JSON.stringify({ ...good(), protected: [{ path: 'deployment/ecs.yaml', repo: 'acme/api', why: 'made by hand' }, { path: ' ' }].slice(0, 1) }));
  assert.ok(r.ok);
  assert.deepEqual(r.ok ? r.value.protected : undefined, [{ path: 'deployment/ecs.yaml', repo: 'acme/api', why: 'made by hand' }]);
  assert.equal(parseStructuredPlan(JSON.stringify({ ...good(), protected: [{ path: '' }] })).ok, false);
  const path = good().items[0]!.files[0]!.path;
  const f = await planChecks(good({ protected: [{ path: `./${path}` }] }), env());
  assert.match(f.map((x) => x.text).join('\n'), /protected: .* kept as it is and changed by an item at the same time/);
  assert.deepEqual(await planChecks(good({ protected: [{ path: 'docs/other.md' }] }), env({ fileExists: async (_r, p) => p === 'src/a.ts' || p === 'docs/other.md' })), []);
});

test('"handovers" (follow-up tickets for PO mode) are parsed and cover their criterion; one citing no criterion of the ticket is refused', T, async () => {
  const h = { title: 'Follow-up', what: 'w', why: 'y', criterion: 2 };
  const r = parseStructuredPlan(JSON.stringify({ ...good(), handovers: [h] }));
  assert.ok(r.ok);
  assert.deepEqual(r.ok ? r.value.handovers : undefined, [h]);
  assert.equal(parseStructuredPlan(JSON.stringify({ ...good(), handovers: [{ title: 'x', criterion: 1 }] })).ok, false, 'what and why are needed');
  const onlyA = good({ items: [good().items[0]!], criteriaMapping: [{ criterion: 1, items: ['a'] }] });
  assert.match((await planChecks(onlyA, env())).map((f) => f.text).join('\n'), /criterion 2 is not covered/);
  assert.deepEqual(await planChecks({ ...onlyA, handovers: [h] }, env()), [], 'the handover covers criterion 2');
  assert.match((await planChecks({ ...onlyA, handovers: [h, { ...h, criterion: 9 }] }, env())).map((f) => f.text).join('\n'), /handovers: "Follow-up" cites criterion 9, but there are only 2/);
  assert.match(structuredPlanPrompt({ ...input, catalogue: '' }), /handovers \(optional\): .*never plan to create them in Jira/);
});

test('no code blocks in the plan text', T, async () => {
  const f = await planChecks(good({ plan: `${TEXT}\n\`\`\`ts\nconst x = 1;\n\`\`\`\n` }), env());
  assert.equal(f.length, 1);
  assert.match(f[0]!.text, /code block/);
});

test('existsInRoots: finds a real file, honours the repo name, refuses a path that leaves the root', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-plan-'));
  try {
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'a.ts'), 'x');
    const roots = [{ repo: 'shop', root: dir }, { repo: 'other', root: join(dir, 'src') }];
    assert.equal(await existsInRoots(roots, 'shop', 'src/a.ts'), true);
    assert.equal(await existsInRoots(roots, undefined, 'src/a.ts'), true);
    assert.equal(await existsInRoots(roots, 'other', 'a.ts'), true);
    assert.equal(await existsInRoots(roots, 'other', 'src/a.ts'), false);
    assert.equal(await existsInRoots(roots, 'nope', 'src/a.ts'), false);
    assert.equal(await existsInRoots(roots, 'shop', 'src'), false, 'a folder is not a file');
    assert.equal(await existsInRoots(roots, 'other', '../src/a.ts'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the catalogue the Planner is given is loaded by code and names every capability', T, () => {
  const c = capabilityCatalogue();
  for (const cap of CAPABILITIES) assert.ok(c.includes(`- ${cap}:`), cap);
  assert.equal(capabilityCatalogue(), c, 'deterministic');
  assert.match(c, /jobs_awsRun/);
});

// ------------------------------------------------------------------------------------------------------ the call through runner.call

function scripted(answers: (string | Error)[], over: { scan?: () => Promise<boolean> } = {}) {
  const prompts: string[] = [];
  let n = 0;
  return {
    prompts,
    ports: {
      ask: async (p: string) => {
        prompts.push(p);
        const a = answers[Math.min(n++, answers.length - 1)]!;
        if (a instanceof Error) throw a;
        return { text: a, model: 'opus-x' };
      },
      scan: over.scan ?? (async () => false),
    },
  };
}
const J = (p: StructuredPlan): string => JSON.stringify(p);
const badFiles = good({ items: [{ id: 'a', files: [{ path: 'src/ghost.ts' }], criterion: 1 }, { id: 'b', files: [{ path: 'src/b.ts', new: true }], criterion: 2 }] });

test('the planner goes through runner.call: the agent file is the instructions, the catalogue and the criteria are in the input', T, async () => {
  const s = scripted([J(good())]);
  const rec = new ActionRecorder(new MemoryRecordFile(), '/runs/SHOP-1', 'SHOP-1', 'planning');
  const r = await createRunnerPlanner({ ...s.ports, instructions: async () => 'I AM THE PLANNER FILE', record: () => rec }).generate(input, env());
  assert.equal(r.ok, true);
  assert.equal(s.prompts.length, 1);
  assert.ok(s.prompts[0]!.startsWith('I AM THE PLANNER FILE'));
  assert.match(s.prompts[0]!, /read\.worktree/);
  assert.match(s.prompts[0]!, /ACC-2: two/);
  assert.ok(r.ok && r.structured?.items.length === 2 && r.text === TEXT.trim());
  assert.equal(rec.totals().lines, 1);
});

test('13.2/13.3 refusal: ONE re-plan with the refusals in its input, then the good plan is used', T, async () => {
  const s = scripted([J(badFiles), J(good())]);
  const r = await createRunnerPlanner(s.ports).generate(input, env());
  assert.equal(r.ok, true);
  assert.equal(s.prompts.length, 2);
  assert.doesNotMatch(s.prompts[0]!, /previous answer was refused/);
  assert.match(s.prompts[1]!, /refused by the plan checks/);
  assert.match(s.prompts[1]!, /src\/ghost\.ts/);
});

test('refused twice: no third call, the result names the refusals (Needs you), nothing partly used', T, async () => {
  const s = scripted([J(badFiles)]);
  const r = await createRunnerPlanner(s.ports).generate(input, env());
  assert.equal(s.prompts.length, 2);
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.refused && r.refused.length === 1 && /src\/ghost\.ts/.test(r.refused[0]!));
});

test('a malformed answer is refused and re-asked once with the reason; twice malformed is not a plan', T, async () => {
  const s = scripted(['{"plan": 1}', J(good())]);
  assert.equal((await createRunnerPlanner(s.ports).generate(input, env())).ok, true);
  assert.match(s.prompts[1]!, /not in the plan shape|plan/);
  const s2 = scripted(['nope']);
  const r2 = await createRunnerPlanner(s2.ports).generate(input, env());
  assert.equal(s2.prompts.length, 2);
  assert.equal(r2.ok, false);
  assert.ok(!r2.ok && r2.refused === undefined, 'a malformed answer is "the planner did not answer", not a plan-check refusal');
});

test('a secret in the ticket stops the call before anything is sent; a model error is a failure, never a throw', T, async () => {
  const s = scripted([J(good())], { scan: async () => true });
  const r = await createRunnerPlanner(s.ports).generate(input, env());
  assert.equal(s.prompts.length, 0);
  assert.ok(!r.ok && /secret/.test(r.reason));
  const s2 = scripted([new Error('boom')]);
  const r2 = await createRunnerPlanner(s2.ports).generate(input, env());
  assert.ok(!r2.ok && /boom/.test(r2.reason));
});

test('Warn on plan-checks: the refusal becomes an amber line and a count, and the plan is used', T, async () => {
  const traces: string[] = [];
  hardlines.configure({ warn: () => ['plan-checks'], trace: (l) => traces.push(l) });
  const s = scripted([J(badFiles)]);
  const r = await createRunnerPlanner(s.ports).generate(input, env());
  assert.equal(r.ok, true);
  assert.equal(s.prompts.length, 1);
  assert.ok(traces.some((t) => t.includes('AMBER') && t.includes('plan-checks')));
  assert.equal(hardlines.warnCounts().get('plan-checks'), 1);
});

test('makePlanContract: planning slot, call, no capabilities, plan role', T, () => {
  const c = makePlanContract(env());
  assert.deepEqual([c.id, c.kind, c.capabilities, c.recommendedModel], ['planning', 'call', [], 'plan']);
});

test('a revise round carries the previous plan into the structured prompt', T, async () => {
  const s = scripted([J(good())]);
  await createRunnerPlanner(s.ports).generate({ ...input, previous: TEXT, instructions: 'use a helper' }, env());
  assert.match(s.prompts[0]!, /use a helper/);
  assert.match(s.prompts[0]!, /Previous plan/);
});

test('the real agent file has a Plan mode and a Dispute mode section, each its own text', T, async () => {
  const { readFileSync } = await import('node:fs');
  const file = readFileSync(join(__dirname, '..', '..', '..', 'agents', 'jobs-planner.agent.md'), 'utf8');
  const { planModeInstructions, disputeModeInstructions } = await import('./planContract.js');
  const plan = planModeInstructions(file);
  const dispute = disputeModeInstructions(file);
  assert.ok(plan && /"new": true/.test(plan) && !/"decision"/.test(plan));
  assert.ok(dispute && /"decision"/.test(dispute) && !/"new": true/.test(dispute));
  assert.equal(planModeInstructions('# nothing'), undefined);
});

test('B8a M5: a revision asks the new plan to say under Approach what changed from the previous one', T, async () => {
  const { planPrompt } = await import('./plan.js');
  assert.match(planPrompt({ ...input, previous: TEXT, instructions: 'x' }), /say under "Approach" what changed from the previous plan/);
  assert.doesNotMatch(planPrompt(input), /what changed from the previous plan/);
});

// ------------------------------------------------------------------------------------------------------ the user's addition: sub-plans (agent + model each), creates[]

import { INSTANCE_CAP, type SubPlan } from './planContract.js';
import { PLAYBOOKS, playbookFor } from '../../contract/playbooks.js';
import { CATALOGUE } from '../../contract/catalogue.js';
import { toolsFor } from '../../contract/resolver.js';

const sub = (id: string, over: Partial<SubPlan> = {}): SubPlan => ({
  id,
  repo: `repo-${id}`,
  dependsOn: [],
  agent: 'Default',
  model: 'Default',
  items: [{ id: `i-${id}`, files: [{ path: 'src/a.ts' }], criterion: id === 'x' ? 1 : 2 }],
  capabilities: ['edit.worktree'],
  criteria: [id === 'x' ? 1 : 2],
  ...over,
});
const multi = (subs: SubPlan[], over: Partial<StructuredPlan> = {}): StructuredPlan =>
  good({
    items: subs.flatMap((s) => s.items),
    criteriaMapping: [{ criterion: 1, items: ['i-x'] }, { criterion: 2, items: subs.filter((s) => s.id !== 'x').flatMap((s) => s.items.slice(0, 1).map((i) => i.id)) }],
    subPlans: subs,
    ...over,
  });
const menv = (over: Partial<PlanEnv> = {}): PlanEnv => env({ fileExists: async () => true, agents: ['J.O.B.S Researcher'], models: ['claude-opus-5.5', 'claude-sonnet-5.5'], ...over });
const texts = async (p: StructuredPlan, e: PlanEnv = menv()): Promise<string> => (await planChecks(p, e)).map((f) => f.text).join('\n');

test('sub-plans: a plan with sub-plans and creates parses whole; a malformed sub-plan refuses the plan', T, () => {
  const p = multi([sub('x'), sub('y', { dependsOn: ['x'] })], { creates: [{ kind: 'repo', tool: 'jobs_provisionRepo', spec: { name: 'new-service' }, criterion: 1, subPlan: 'x' }] });
  const r = parseStructuredPlan(JSON.stringify(p));
  assert.equal(r.ok, true);
  assert.deepEqual(r.ok && r.value.subPlans?.length, 2);
  for (const bad of [{ ...sub('x'), agent: '' }, { ...sub('x'), model: 5 }, { ...sub('x'), dependsOn: 'y' }, { ...sub('z'), items: [] }, { ...sub('x'), criteria: ['a'] }]) {
    assert.equal(parseStructuredPlan(JSON.stringify({ ...p, subPlans: [bad, sub('y')] })).ok, false, JSON.stringify(bad).slice(0, 60));
  }
  assert.equal(parseStructuredPlan(JSON.stringify({ ...p, creates: [{ kind: 'repo' }] })).ok, false, 'a create needs a spec');
  assert.equal(parseStructuredPlan(JSON.stringify({ ...p, subPlans: [sub('x'), sub('x')] })).ok, false, 'sub-plan ids are unique');
});

test('sub-plans: a good ordered plan passes; each sub-plan gets 13.2 and 13.3', T, async () => {
  assert.deepEqual(await planChecks(multi([sub('x'), sub('y', { dependsOn: ['x'] })]), menv()), []);
  const ghost = sub('y', { items: [{ id: 'i-y', files: [{ path: 'src/ghost.ts' }], criterion: 2 }] });
  assert.match(await texts(multi([sub('x'), ghost]), menv({ fileExists: async (_r, p) => p !== 'src/ghost.ts' })), /src\/ghost\.ts/);
  const uncited = sub('y', { items: [{ id: 'i-y', files: [{ path: 'src/a.ts' }], criterion: 0 }] });
  assert.match(await texts(multi([sub('x'), uncited])), /item i-y cites no criterion/);
  const lost = multi([sub('x'), sub('y')], { criteriaMapping: [{ criterion: 1, items: ['i-x'] }] });
  assert.match(await texts(lost), /criterion 2 is not covered/);
});

test('sub-plans: dependsOn must be a DAG over known sub-plans', T, async () => {
  assert.match(await texts(multi([sub('x', { dependsOn: ['y'] }), sub('y', { dependsOn: ['x'] })])), /cycle/);
  assert.match(await texts(multi([sub('x', { dependsOn: ['nope'] }), sub('y')])), /unknown sub-plan nope/);
  assert.match(await texts(multi([sub('x', { dependsOn: ['x'] }), sub('y')])), /cycle/);
});

test('sub-plans: one writer per worktree: two on the same repo must be ordered, never parallel', T, async () => {
  assert.match(await texts(multi([sub('x', { repo: 'shop' }), sub('y', { repo: 'shop' })])), /same repo.*shop.*dependsOn/s);
  assert.deepEqual(await planChecks(multi([sub('x', { repo: 'shop' }), sub('y', { repo: 'shop', dependsOn: ['x'] })]), menv()), []);
  assert.deepEqual(await planChecks(multi([sub('x', { repo: 'a' }), sub('y', { repo: 'b' })]), menv()), [], 'different repos may run in parallel');
  const noRepo = multi([sub('x', { repo: undefined }), sub('y', { repo: undefined })]);
  assert.match(await texts(noRepo), /same repo/, 'no repo means the primary one: the same worktree');
  const chain = multi([sub('x', { repo: 'shop' }), sub('m', { repo: 'other', dependsOn: ['x'], items: [{ id: 'i-m', files: [{ path: 'src/a.ts' }], criterion: 2 }], criteria: [2] }), sub('y', { repo: 'shop', dependsOn: ['m'] })]);
  assert.deepEqual(await planChecks(chain, menv()), [], 'ordered through another sub-plan counts');
});

test('sub-plans: no limit on width or total: the cap of INSTANCE_CAP applies only to what the conductor runs at once', T, async () => {
  assert.equal(INSTANCE_CAP, 3);
  const n = (k: number) => multi(Array.from({ length: k }, (_, i) => sub(i === 0 ? 'x' : `y${i}`, { repo: `r${i}` })));
  assert.deepEqual(await planChecks(n(3), menv()), []);
  assert.deepEqual(await planChecks(n(4), menv()), [], 'four free sub-plans: no refusal for width');
  assert.deepEqual(await planChecks(n(12), menv()), [], 'twelve sub-plans pass the checks');
});

test('sub-plans: the agent must be a step slot or in the roster, the model must be probed; "Default" is always fine', T, async () => {
  assert.deepEqual(await planChecks(multi([sub('x', { agent: 'development', model: 'claude-opus-5.5' }), sub('y', { agent: 'J.O.B.S Researcher', model: 'Default' })]), menv()), []);
  assert.match(await texts(multi([sub('x', { agent: 'Ghost Agent' }), sub('y')])), /agent "Ghost Agent"/);
  assert.match(await texts(multi([sub('x', { model: 'gpt-imaginary' }), sub('y')])), /model "gpt-imaginary"/);
  assert.match(await texts(multi([sub('x', { model: 'claude-opus-5.5' }), sub('y')]), menv({ models: undefined })), /model "claude-opus-5.5"/, 'no probed list: only Default');
});

test('`validation` is a slot but not a writer: a sub-plan may not name it as its agent, and the planner prompt does not list it', T, async () => {
  assert.match(await texts(multi([sub('x', { agent: 'validation' }), sub('y')])), /agent "validation" is not a step slot or in the roster/);
  const refusal = await texts(multi([sub('x', { agent: 'validation' }), sub('y')]));
  assert.doesNotMatch(refusal.split('(slots: ')[1]!.split(';')[0]!, /validation/, 'the refusal does not list it either');
  assert.deepEqual(await planChecks(multi([sub('x', { agent: 'development' }), sub('y', { agent: 'review' })]), menv()), [], 'the writer slots still pass');
  const s = scripted([J(good())]);
  await createRunnerPlanner(s.ports).generate(input, menv());
  const listed = s.prompts[0]!.split('- agent: a step slot (')[1]!.split(')')[0]!;
  assert.match(listed, /development/);
  assert.doesNotMatch(listed, /validation/);
});

test('sub-plans: capabilities are checked per sub-plan', T, async () => {
  assert.match(await texts(multi([sub('x', { capabilities: ['git.push'] }), sub('y')])), /git\.push/);
});

test('the sub-plan fields reach the Planner: the roster, the probed models, the cap and the person-pick rule', T, async () => {
  const s = scripted([J(good())]);
  await createRunnerPlanner(s.ports).generate(input, menv());
  assert.match(s.prompts[0]!, /subPlans/);
  assert.match(s.prompts[0]!, /J\.O\.B\.S Researcher/);
  assert.match(s.prompts[0]!, /claude-opus-5\.5/);
  assert.match(s.prompts[0]!, /at most 3/);
  assert.match(s.prompts[0]!, /person's own pick/);
});

// ------------------------------------------------------------------------------------------------------ the user's answer: a workflow is an EDIT that needs `repo.workflow`

test('workflows: a plan that touches .github/workflows or .github/actions without repo.workflow is refused with the file list; with it, it passes', T, async () => {
  const wf = (caps: string[]) =>
    good({
      items: [{ id: 'a', files: [{ path: 'src/a.ts' }, { path: '.github/workflows/ci.yml' }, { path: '.github/actions/setup/action.yml', new: true }], criterion: 1, playbook: full('repo.workflow') }, { id: 'b', files: [{ path: 'src/b.ts', new: true }], criterion: 2 }],
      capabilities: caps,
    });
  const e = env({ fileExists: async (_r, p) => p === 'src/a.ts' || p === '.github/workflows/ci.yml' });
  const refused = await planChecks(wf(['edit.worktree']), e);
  assert.deepEqual(refused.map((f) => f.check), ['workflow-change-asks']);
  assert.match(refused[0]!.text, /\.github\/workflows\/ci\.yml/);
  assert.match(refused[0]!.text, /\.github\/actions\/setup\/action\.yml/);
  assert.doesNotMatch(refused[0]!.text, /src\/a\.ts/);
  assert.deepEqual(await planChecks(wf(['edit.worktree', 'repo.workflow']), e), []);
});

test('workflows: the capability is per sub-plan; one sub-plan having it does not cover another', T, async () => {
  const wfItem = { id: 'i-y', files: [{ path: '.github/workflows/ci.yml' }], criterion: 2, playbook: full('repo.workflow') };
  const p = multi([sub('x', { capabilities: ['edit.worktree', 'repo.workflow'] }), sub('y', { items: [wfItem], capabilities: ['edit.worktree'] })]);
  assert.match(await texts(p), /\.github\/workflows\/ci\.yml/);
  const ok = multi([sub('x'), sub('y', { items: [wfItem], capabilities: ['edit.worktree', 'repo.workflow'] })]);
  assert.deepEqual(await planChecks(ok, menv()), []);
});

test('workflows: a path with backslashes or a different case of the folder is still a workflow path', T, async () => {
  const p = good({ items: [{ id: 'a', files: [{ path: '.GitHub\\Workflows\\ci.yml', new: true }], criterion: 1 }, { id: 'b', files: [{ path: 'src/b.ts', new: true }], criterion: 2 }] });
  assert.equal((await planChecks(p, env())).filter((f) => f.check === 'workflow-change-asks').length, 1);
});

test('workflows: repo.workflow is on the closed list, is a write capability, and workflow-change-asks is a registered rule (Enforce by default)', T, async () => {
  const { CAPABILITIES: caps, WRITE_CAPABILITIES } = await import('../../contract/types.js');
  const { RULE_IDS, hardlineById } = await import('../../hardlines/registry.js');
  assert.ok((caps as readonly string[]).includes('repo.workflow') && (WRITE_CAPABILITIES as readonly string[]).includes('repo.workflow'));
  assert.ok((RULE_IDS as readonly string[]).includes('workflow-change-asks'));
  assert.equal(hardlineById('workflow-change-asks')?.mode, 'enforce');
});

test('workflows: Warn on workflow-change-asks lets the plan through with an amber line and a count', T, async () => {
  const traces: string[] = [];
  hardlines.configure({ warn: () => ['workflow-change-asks'], trace: (l) => traces.push(l) });
  const p = good({ items: [{ id: 'a', files: [{ path: '.github/workflows/ci.yml', new: true }], criterion: 1, playbook: full('repo.workflow') }, { id: 'b', files: [{ path: 'src/b.ts', new: true }], criterion: 2 }] });
  const s = scripted([J(p)]);
  const r = await createRunnerPlanner(s.ports).generate(input, env());
  assert.equal(r.ok, true);
  assert.equal(hardlines.warnCounts().get('workflow-change-asks'), 1);
});

// ------------------------------------------------------------------------------------------------------ the user's correction: creates use the catalogue's tools; notAchievable goes to Needs you

const full = (cap: string): Record<string, string> => Object.fromEntries(playbookFor(cap)!.fields.map((f) => [f.key, f.key === 'prod' ? 'no' : `${f.key} said`]));
const ecs = (over: Record<string, unknown> = {}) => ({ kind: 'ecs-service', tool: 'jobs_awsWrite', operation: 'ecs:CreateService', spec: { cluster: 'c', service: 's' }, criterion: 2, subPlan: 'main', playbook: full('aws.write'), ...over });
const withEcs = (caps: string[], creates: unknown[] = [ecs()]) =>
  good({ items: [{ id: 'a', files: [{ path: 'src/a.ts' }], criterion: 1 }], criteriaMapping: [{ criterion: 1, items: ['a'] }], capabilities: caps, creates: creates as StructuredPlan['creates'] });

test('creates: an ECS create with aws.write declared and a criterion cited passes; the criterion it serves needs no item', T, async () => {
  assert.deepEqual(await planChecks(withEcs(['edit.worktree', 'aws.write']), env()), []);
});

test('creates: without the capability its tool needs, the plan is refused', T, async () => {
  const t = (await planChecks(withEcs(['edit.worktree']), env())).map((f) => f.text).join('\n');
  assert.match(t, /does not declare the capability "aws\.write"/);
});

test('creates: an unknown tool, an ungranted tool, an unknown sub-plan, a missing AWS operation and a missing criterion are each refused', T, async () => {
  const caps = ['edit.worktree', 'aws.write'];
  assert.match((await planChecks(withEcs(caps, [ecs({ tool: 'jobs_makeItSo' })]), env())).map((f) => f.text).join('\n'), /"jobs_makeItSo" is not a tool in the catalogue/);
  assert.match((await planChecks(withEcs(caps, [ecs({ tool: 'jobs_rewindPipeline' })]), env())).map((f) => f.text).join('\n'), /ungranted/);
  assert.match((await planChecks(withEcs(caps, [ecs({ subPlan: 'zzz' })]), env())).map((f) => f.text).join('\n'), /unknown sub-plan zzz/);
  assert.match((await planChecks(withEcs(caps, [ecs({ operation: undefined })]), env())).map((f) => f.text).join('\n'), /must name the AWS operation/);
  assert.match((await planChecks(withEcs(caps, [ecs({ criterion: 0 })]), env())).map((f) => f.text).join('\n'), /cites criterion 0/);
});

test('creates: the repo provisioner and an ITSM write are tools like any other, each needing its own capability', T, async () => {
  const repo = { kind: 'repo', tool: 'jobs_provisionRepo', spec: { name: 'svc' }, criterion: 2, playbook: full('repo.provision') };
  assert.deepEqual(await planChecks(withEcs(['edit.worktree', 'repo.provision'], [repo]), env()), []);
  assert.match((await planChecks(withEcs(['edit.worktree'], [repo]), env())).map((f) => f.text).join('\n'), /"repo\.provision"/);
});

test('creates: a create in a sub-plan needs THAT sub-plan to declare the capability; a create-only sub-plan has no items', T, async () => {
  const x = sub('x', { capabilities: ['edit.worktree'] });
  const y = sub('y', { repo: 'infra', items: [], criteria: [2], capabilities: ['aws.write'] });
  const p = (yCaps: string[]): StructuredPlan => ({ ...multi([x, { ...y, capabilities: yCaps }]), items: x.items, creates: [ecs({ subPlan: 'y' })] as StructuredPlan['creates'], criteriaMapping: [{ criterion: 1, items: ['i-x'] }] });
  assert.deepEqual(await planChecks(p(['aws.write']), menv()), []);
  assert.match((await planChecks(p(['edit.worktree']), menv())).map((f) => f.text).join('\n'), /sub-plan y does not declare/);
  assert.equal(parseStructuredPlan(JSON.stringify(p(['aws.write']))).ok, true, 'a create-only sub-plan parses');
  assert.equal(parseStructuredPlan(JSON.stringify({ ...p(['aws.write']), creates: [] })).ok, false, 'an empty sub-plan with nothing to create is not a plan');
});

test('a criterion covered by no item, no create and no notAchievable entry is refused', T, async () => {
  const lost = good({ items: [{ id: 'a', files: [{ path: 'src/a.ts' }], criterion: 1 }], criteriaMapping: [{ criterion: 1, items: ['a'] }] });
  assert.match((await planChecks(lost, env())).map((f) => f.text).join('\n'), /criterion 2 is not covered by any item, create or handover/);
  assert.deepEqual(await planChecks({ ...lost, notAchievable: [{ need: 'a Kubernetes cluster', missingCapability: 'k8s.write', criterion: 2 }] }, env()), []);
});

test('notAchievable: an accepted plan that says a need cannot be done is NOT used: the result carries the list for Needs you', T, async () => {
  const p = good({ items: [{ id: 'a', files: [{ path: 'src/a.ts' }], criterion: 1 }], criteriaMapping: [{ criterion: 1, items: ['a'] }], notAchievable: [{ need: 'a Kubernetes cluster', missingCapability: 'k8s.write', criterion: 2 }] });
  const s = scripted([J(p)]);
  const r = await createRunnerPlanner(s.ports).generate(input, env());
  assert.equal(s.prompts.length, 1, 'no re-plan: the plan was valid');
  assert.ok(!r.ok && r.notAchievable?.length === 1 && r.notAchievable[0]!.missingCapability === 'k8s.write' && r.refused === undefined);
  assert.equal(parseStructuredPlan(JSON.stringify({ ...p, notAchievable: [{ need: 'x' }] })).ok, false);
});

test('An outcome only seen after delivery goes with the plan as the person\'s check; a real gap still stops', T, async () => {
  const rerun = { need: 'Re-run the failed job of run 1001 and confirm it completes with success.', missingCapability: 'GitHub Actions re-run/dispatch: no catalogue tool exists', criterion: 2 };
  const p = good({ items: [{ id: 'a', files: [{ path: 'src/a.ts' }], criterion: 1 }], criteriaMapping: [{ criterion: 1, items: ['a'] }], notAchievable: [rerun] });
  const r = await createRunnerPlanner(scripted([J(p)]).ports).generate(input, env());
  assert.ok(r.ok, 'the plan is used');
  assert.match(r.text, /## Verified after delivery\n- Re-run the failed job of run 1001/);
  assert.ok(r.structured?.risks.some((x) => /^Verified after delivery: Re-run/.test(x)));
  assert.equal(r.structured?.notAchievable, undefined);
  const logs = { need: 'The failing step and its error log of run 1001.', missingCapability: 'GitHub Actions log read' };
  const mixed = await createRunnerPlanner(scripted([J({ ...p, notAchievable: [rerun, logs] })]).ports).generate(input, env());
  assert.ok(!mixed.ok && mixed.notAchievable?.length === 1 && mixed.notAchievable[0]!.missingCapability === 'GitHub Actions log read', 'only the real gap stops the run');
});

test('the creates and notAchievable rules reach the Planner', T, async () => {
  const s = scripted([J(good())]);
  await createRunnerPlanner(s.ports).generate(input, menv());
  assert.match(s.prompts[0]!, /notAchievable/);
  assert.match(s.prompts[0]!, /jobs_awsWrite/);
  assert.match(s.prompts[0]!, /checked again before it runs/);
});

// ------------------------------------------------------------------------------------------------------ the user's refinement: playbooks, db.migration, the dev hand-off

import { destructiveMigrations, withToolsets } from './planContract.js';

const migItem = (over: Record<string, unknown> = {}) => ({ id: 'a', files: [{ path: 'db/migrations/0042_drop_legacy.sql', new: true }], criterion: 1, playbook: full('db.migration'), ...over });
const planWith = (item: Record<string, unknown>, caps: string[]): StructuredPlan =>
  good({ items: [item as never, { id: 'b', files: [{ path: 'src/b.ts', new: true }], criterion: 2 }], capabilities: caps });

test('playbooks: every playbook is two-way: complete passes, and each missing or empty field is refused by name', T, async () => {
  for (const pb of PLAYBOOKS) {
    const cap = pb.capability;
    const entry = CATALOGUE.find((e) => e.kind === 'tool' && e.capability === cap);
    const build = (fields: Record<string, string>): StructuredPlan => {
      if (cap === 'repo.workflow') return planWith({ id: 'a', files: [{ path: '.github/workflows/ci.yml', new: true }], criterion: 1, playbook: fields }, ['repo.workflow']);
      if (cap === 'db.migration') return planWith(migItem({ playbook: fields }), ['db.migration']);
      return withEcs(['edit.worktree', cap], [{ kind: 'thing', tool: entry!.id, ...(cap === 'aws.write' ? { operation: 'ecs:CreateService' } : {}), spec: { a: 1 }, criterion: 2, subPlan: 'main', playbook: fields }]);
    };
    assert.deepEqual(await planChecks(build(full(cap)), env()), [], `${cap}: complete passes`);
    for (const f of pb.fields) {
      for (const bad of [Object.fromEntries(Object.entries(full(cap)).filter(([k]) => k !== f.key)), { ...full(cap), [f.key]: '   ' }]) {
        const t = (await planChecks(build(bad), env())).map((x) => x.text).join('\n');
        assert.match(t, new RegExp(`playbook ${cap.replace('.', '\\.')}.*missing the required field.*\\b${f.key}\\b`), `${cap}: ${f.key}`);
      }
    }
  }
});

test('playbooks: an ECS create without rollback steps is refused', T, async () => {
  const { rollback: _r, ...rest } = full('aws.write');
  const t = (await planChecks(withEcs(['edit.worktree', 'aws.write'], [ecs({ playbook: rest })]), env())).map((f) => f.text).join('\n');
  assert.match(t, /missing the required field\(s\): rollback/);
});

test('db.migration: a migration file edited without the capability is refused; with it (and its playbook) it passes', T, async () => {
  const t = (await planChecks(planWith(migItem(), ['edit.worktree']), env())).map((f) => f.text).join('\n');
  assert.match(t, /database migrations.*"db\.migration".*0042_drop_legacy\.sql/);
  assert.deepEqual(await planChecks(planWith(migItem(), ['edit.worktree', 'db.migration']), env()), []);
  for (const path of ['migrations/1.sql', 'app/db/migrate/20260101_x.rb', 'alembic/versions/ab12_x.py', 'src/Migrations/x.cs']) {
    assert.ok((await planChecks(planWith(migItem({ files: [{ path, new: true }] }), ['edit.worktree']), env())).some((f) => /db\.migration/.test(f.text)), path);
  }
  assert.deepEqual(await planChecks(planWith({ id: 'a', files: [{ path: 'src/migrationHelper.ts', new: true }], criterion: 1 }, ['edit.worktree']), env()), [], 'a file merely named like one is not a migration');
});

test('destructive-db-change-asks: registered (Enforce); a migration with data loss or no way back is listed for the push-time consent, a safe one is not', T, async () => {
  const { RULE_IDS, hardlineById } = await import('../../hardlines/registry.js');
  assert.ok((RULE_IDS as readonly string[]).includes('destructive-db-change-asks'));
  assert.equal(hardlineById('destructive-db-change-asks')?.mode, 'enforce');
  const safe = planWith(migItem({ playbook: { ...full('db.migration'), dataLoss: 'no, nothing is lost', reversible: 'yes' } }), ['db.migration']);
  assert.deepEqual(destructiveMigrations(safe), []);
  assert.equal(destructiveMigrations(planWith(migItem({ playbook: { ...full('db.migration'), dataLoss: 'Yes: the legacy column', reversible: 'yes' } }), ['db.migration'])).length, 1);
  assert.match(destructiveMigrations(planWith(migItem({ playbook: { ...full('db.migration'), dataLoss: 'no', reversible: 'No' } }), ['db.migration']))[0]!, /not reversible/);
});

test('the dev hand-off: each sub-plan stores toolsFor(its declared capabilities) with schemas, plus its playbook fields, computed by code', T, async () => {
  const s = scripted([J(planWith(migItem(), ['edit.worktree', 'db.migration', 'aws.write']))]);
  const r = await createRunnerPlanner(s.ports).generate(input, env());
  assert.ok(r.ok && r.structured?.toolset);
  const ts = r.ok ? r.structured!.toolset! : { tools: [], playbooks: [] };
  assert.deepEqual(ts.tools.map((t) => t.id), toolsFor(['edit.worktree', 'db.migration', 'aws.write'], CATALOGUE).map((e) => e.id));
  assert.ok(ts.tools.some((t) => t.id === 'jobs_submit'));
  assert.deepEqual(ts.playbooks.map((p) => [p.capability, p.fields.backup]), [['db.migration', 'backup said']]);
  // a model cannot hand itself a toolset: any "toolset" in its answer is ignored and replaced by the computed one
  const forged = { ...planWith(migItem(), ['db.migration']), toolset: { tools: [{ id: 'jobs_awsWrite' }], playbooks: [] } };
  const r2 = await createRunnerPlanner(scripted([J(forged as never)]).ports).generate(input, env());
  assert.ok(r2.ok && !r2.structured!.toolset!.tools.some((t) => t.id === 'jobs_awsWrite'));
  // per sub-plan
  const subs = withToolsets(multi([sub('x', { capabilities: ['edit.worktree'] }), sub('y', { capabilities: ['aws.read'] })]));
  assert.deepEqual(subs.subPlans!.map((x) => x.toolset!.tools.map((t) => t.id)), [toolsFor(['edit.worktree'], CATALOGUE).map((e) => e.id), toolsFor(['aws.read'], CATALOGUE).map((e) => e.id)]);
});

test('the playbooks reach the Planner', T, async () => {
  const s = scripted([J(good())]);
  await createRunnerPlanner(s.ports).generate(input, menv());
  assert.match(s.prompts[0]!, /PLAYBOOKS/);
  assert.match(s.prompts[0]!, /rollback \(the rollback steps/);
  assert.match(s.prompts[0]!, /db\.migration: backup/);
});

test('At Checks a criterion covered only by handovers is met by the hand-off to PO drafts; one an item covers keeps the checker\'s verdict; no PO drafts: the verdict stands', async () => {
  const { applyHandovers } = await import('./session.js');
  const plan = good({ items: [good().items[0]!], criteriaMapping: [{ criterion: 1, items: ['a'] }], handovers: [{ title: 'Restrict egress', what: 'w', why: 'y', criterion: 2 }, { title: 'Also 1', what: 'w', why: 'y', criterion: 1 }] });
  const acceptance = ['ACC-1: the fix', 'ACC-2: follow-up tickets exist'];
  const verdicts = [{ acc: 'ACC-1', met: false, reason: 'not done' }, { acc: 'ACC-2', met: false, reason: 'no follow-up tickets were created' }];
  const asked: unknown[] = [];
  const port = (source: string, items: readonly { title: string }[]) => (asked.push([source, items.map((x) => x.title)]), items.map((x, n) => ({ id: `T-${n + 1}`, title: x.title, reused: false })));
  const out = applyHandovers({ plan, key: 'ACME-1891', acceptance, verdicts, port, trace: () => undefined });
  assert.deepEqual(asked, [['ACME-1891', ['Restrict egress', 'Also 1']]]);
  assert.equal(out[0]!.met, false, 'ACC-1 is covered by an item: the checker decides it');
  assert.equal(out[1]!.met, true);
  assert.match(out[1]!.reason, /handed over to PO mode as draft\(s\) T-1 "Restrict egress"/);
  const lines: string[] = [];
  assert.deepEqual(applyHandovers({ plan, key: 'ACME-1891', acceptance, verdicts, port: undefined, trace: (l) => lines.push(l) }), verdicts);
  assert.match(lines[0]!, /not handed over \(PO mode's drafts are not available in this window\); the checker's verdict stands/);
  assert.deepEqual(applyHandovers({ plan: good(), key: 'K-1', acceptance, verdicts, port, trace: () => undefined }), verdicts, 'no handovers: nothing changes');
});

test('A protected path that is no file of the repository is flagged, never a guard that silently matches nothing; paths compare normalised', T, async () => {
  const f = await planChecks(good({ protected: [{ path: 'deployment/ecs.yaml', repo: 'acme/api' }] }), env());
  assert.match(f.map((x) => x.text).join('\n'), /protected: "acme\/api: deployment\/ecs\.yaml" is not in the repository, so nothing would be kept as it is/);
  const { normPlanPath } = await import('../paths.js');
  assert.equal(normPlanPath('./a//b/../Deployment\\ecs.yaml', 'linux'), 'a/Deployment/ecs.yaml');
  assert.equal(normPlanPath('./a//b/../Deployment\\ecs.yaml', 'win32'), 'a/deployment/ecs.yaml');
  assert.equal(normPlanPath('../x', 'linux'), '../x');
  const { samePlanPath } = await import('../engine.js');
  assert.equal(samePlanPath('src/./deep/../a.ts', './src/a.ts'), true);
});
