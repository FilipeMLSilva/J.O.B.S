// In the engine: the Developer slot replaces the sidecar's propose call, actions run after the edits are applied, a delete edit is applied (a test file's
// delete asks the person under tests-not-weakened), and the formatter runs on the changed files only.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { DevAgentEngine } from './engine.js';
import { harness } from './fakePorts.js';
import { createDeveloper, type DevAnswer } from './pipeline/developer.js';
import type { ActionPorts } from './pipeline/devActions.js';
import { effectiveSubPlan, planForTest } from './pipeline/devTestKit.js';
import type { FormatterPort, FormatReport } from './pipeline/formatter.js';
import type { PlanCreate } from './pipeline/planContract.js';
import { sessionSource } from '../testFixtures/sessionSource.js';

const FILES = { 'src/a.ts': 'export const x = 1;\n', 'src/a.test.ts': "test('x', () => {});\n", 'src/old.ts': 'export const old = 1;\n' };

const ECS: PlanCreate = { kind: 'ecs-service', tool: 'jobs_awsWrite', operation: 'ecs:CreateService', spec: { cluster: 'main', service: 'api-svc' }, criterion: 1, playbook: { environment: 'non-prod', prod: 'no', operations: 'ecs:CreateService', iam: 'x', rollback: 'x', verification: 'x' } };
const ACTION = { tool: 'jobs_awsWrite', operation: 'ecs:CreateService', createRef: 0, args: { args: ['ecs', 'create-service', '--cluster', 'main', '--service-name', 'api-svc'], env: 'non-prod', why: 'plan' } };

function answerOf(o: Partial<DevAnswer> = {}): string {
  return JSON.stringify({ summary: 'Did it', plan: ['p'], edits: [{ path: 'src/a.ts', content: 'export const x = 2;\n' }], actions: [], missingContext: [], ...o });
}

function rig(text: string, over: Partial<ConstructorParameters<typeof DevAgentEngine>[0]> = {}, hOver: Parameters<typeof harness>[0] = {}) {
  const h = harness({ files: FILES, ...hOver });
  const prompts: string[] = [];
  const proposer = createDeveloper({ ask: async (p) => (prompts.push(p), { text }), scan: async () => false });
  const engine = new DevAgentEngine({ ...h.deps, proposer, ...over });
  return { h, engine, prompts };
}

const plan = planForTest(['aws.write'], [ECS]);
const slot = { plan, sub: effectiveSubPlan(plan), criteria: ['It works.'] };

test('M1: with a proposer, the writer is the Developer slot (no sidecar propose call), and its edits are applied', async () => {
  const { h, engine, prompts } = rig(answerOf());
  const r = await engine.run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot });
  assert.equal(r.kind, 'applied');
  assert.equal(h.ws.files.get('src/a.ts'), 'export const x = 2;\n');
  assert.equal(h.calls.filter((c) => c.method === 'devagent/propose').length, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /- i1 \(criterion 1\): src\/a\.ts/);
});

test('M1: a malformed Developer answer is refused whole and nothing is written', async () => {
  const { h, engine } = rig('{"edits":[{"path":"src/a.ts","content":"ok"},{"path":"../x","content":"bad"}]}');
  const r = await engine.run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot });
  assert.equal(r.kind, 'nothing');
  assert.equal(h.ws.applied.length, 0);
  assert.equal(h.ws.files.get('src/a.ts'), FILES['src/a.ts']);
});

test('M2: actions run through the action ports only AFTER the edits are applied, each validated against the plan; refused ones come back with the reason', async () => {
  const order: string[] = [];
  const ports: ActionPorts = {
    gate: async (t) => (order.push(`gate ${t}`), { kind: 'run', by: 'check' }),
    run: async (t) => (order.push(`run ${t}`), { ok: true, text: 'done' }),
  };
  const { h, engine } = rig(answerOf({ actions: [ACTION, { ...ACTION, createRef: 3 }] }), { actionPorts: ports });
  const orig = h.ws.applyAndSave.bind(h.ws);
  h.ws.applyAndSave = async (c) => (order.push('apply'), orig(c));
  const r = await engine.run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot });
  assert.equal(r.kind, 'applied');
  assert.deepEqual(order, ['apply', 'gate jobs_awsWrite', 'run jobs_awsWrite']);
  if (r.kind !== 'applied') return;
  assert.deepEqual(r.actions!.map((a) => a.status), ['ran', 'refused']);
  assert.match(r.actionNote ?? '', /createRef 3 is not one of this sub-plan's creates/);
});

test('M2: actions are not run when the person declines the edits, and without action ports they are refused (never run)', async () => {
  let ran = 0;
  const ports: ActionPorts = { gate: async () => ({ kind: 'run', by: 'check' }), run: async () => (ran++, { ok: true, text: 'x' }) };
  const declined = rig(answerOf({ actions: [ACTION] }), { actionPorts: ports }, { answerYes: false });
  const r = await declined.engine.run({ task: 't', files: ['src/a.ts'], slot });
  assert.equal(r.kind, 'declined');
  assert.equal(ran, 0);
  const none = rig(answerOf({ actions: [ACTION] }));
  const r2 = await none.engine.run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot });
  assert.equal(r2.kind, 'applied');
  assert.equal(r2.kind === 'applied' ? r2.actions?.[0]?.status : '', 'refused');
});

test('M2: an actions-only answer (no edits) still runs its actions', async () => {
  let ran = 0;
  const ports: ActionPorts = { gate: async () => ({ kind: 'run', by: 'check' }), run: async () => (ran++, { ok: true, text: 'x' }) };
  const { engine } = rig(answerOf({ edits: [], actions: [ACTION] }), { actionPorts: ports });
  const r = await engine.run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot });
  assert.equal(ran, 1);
  assert.equal(r.kind, 'applied');
});

// ---- M4: the delete edit ----------------------------------------------------------------------------------------------------------------------

test('M4: a delete edit removes the file; the change lists it; a delete of a file that is not there is not a change', async () => {
  const { h, engine } = rig(answerOf({ edits: [{ path: 'src/old.ts', delete: true }, { path: 'src/gone.ts', delete: true }] }));
  const r = await engine.run({ task: 't', files: ['src/old.ts'], applyApproved: true, slot });
  assert.equal(r.kind, 'applied');
  assert.equal(h.ws.files.has('src/old.ts'), false);
  if (r.kind !== 'applied') return;
  assert.deepEqual(r.files.map((f) => f.path), ['src/old.ts']);
  assert.equal(r.files[0]!.deleted, true);
  assert.deepEqual(r.files[0]!.removed, 1);
});

test('M4: deleting a TEST file is held for the person under tests-not-weakened (a guard no mode answers): refused unless approved', async () => {
  const no = rig(answerOf({ edits: [{ path: 'src/a.test.ts', delete: true }] }), {}, { answerYes: false });
  const r = await no.engine.run({ task: 't', files: ['src/a.test.ts'], applyApproved: true, slot });
  assert.equal(r.kind, 'declined');
  assert.equal(no.h.ws.files.has('src/a.test.ts'), true, 'nothing was deleted');
  const asked = no.h.ui.confirms.find((c) => /test/i.test(c.detail));
  assert.ok(asked, 'the person was asked');
  assert.match(asked!.detail, /src\/a\.test\.ts: deletes the test file/);
  assert.equal(no.h.ui.guards.at(-1), 'weakens or removes a test', 'asked with the guard');
  const yes = rig(answerOf({ edits: [{ path: 'src/a.test.ts', delete: true }] }));
  const r2 = await yes.engine.run({ task: 't', files: ['src/a.test.ts'], applyApproved: true, slot });
  assert.equal(r2.kind, 'applied');
  assert.equal(yes.h.ws.files.has('src/a.test.ts'), false);
  const plain = rig(answerOf({ edits: [{ path: 'src/old.ts', delete: true }] }));
  await plain.engine.run({ task: 't', files: ['src/old.ts'], applyApproved: true, slot });
  assert.equal(plain.h.ui.confirms.length, 0, "a non-test delete asks nothing extra (the run's own Validation step reviews it)");
});

test('An edit to a file the plan keeps as it is (review only) is held for the person with a guard; refused, nothing is applied and the writer is told why', async () => {
  const kept = [{ path: './src/a.ts', why: 'made by hand; review only' }];
  const no = rig(answerOf(), {}, { answerYes: false });
  const r = await no.engine.run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot, protectedFiles: kept });
  assert.equal(r.kind, 'refused');
  assert.match(r.kind === 'refused' ? r.reason : '', /src\/a\.ts is kept as it is by the approved plan \(review only\)\. Do not edit it/);
  assert.equal(no.h.ws.files.get('src/a.ts'), FILES['src/a.ts'], 'nothing was written');
  const asked = no.h.ui.confirms.find((c) => /keeps as it is/.test(c.title));
  assert.match(asked!.detail, /- src\/a\.ts \(made by hand; review only\)/);
  assert.equal(no.h.ui.guards.at(-1), 'changes a file the plan keeps as it is');
  const yes = rig(answerOf());
  assert.equal((await yes.engine.run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot, protectedFiles: kept })).kind, 'applied', 'the person approved it');
  const other = rig(answerOf());
  await other.engine.run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot, protectedFiles: [{ path: 'src/old.ts' }] });
  assert.equal(other.h.ui.confirms.length, 0, 'an edit to any other file asks nothing extra');
});

test('Every writer path of the session hands the plan\'s protected files to the engine (the plain writer, the Tests writer and each conducted sub-plan)', () => {
  const session = sessionSource();
  assert.match(session, /const withPlan = \(e: WriteExtra\): WriteExtra => \(\{ \.\.\.e, [^\n]*protectedFiles: kept/);
  assert.match(session, /this\.runWriter\(ctx, st\.key, st\.ticket\.title, st\.settings, \{ \.\.\.filesFor\(sub\), [^\n]*protectedFiles: kept/);
  assert.match(session, /\.\.\.\(extra\.protectedFiles\?\.length \? \{ protectedFiles: extra\.protectedFiles \} : \{\}\),/);
});

// ---- M5: the formatter -------------------------------------------------------------------------------------------------------------------------

function fmt(h: ReturnType<typeof harness>, report: Partial<FormatReport> = {}) {
  const seen: { cwd: string; files: string[] }[] = [];
  const f: FormatterPort = {
    format: async (req) => {
      seen.push({ cwd: req.cwd, files: req.files });
      for (const p of req.files) h.ws.files.set(p, `${h.ws.files.get(p)!.trimEnd()}\n// formatted\n`);
      return { status: 'formatted', files: req.files, note: 'Formatted.', ...report };
    },
  };
  return { f, seen };
}

test('M5: the formatter runs after the edits are applied, on the CHANGED files only (not deleted ones, not the others), and its changes are part of the result', async () => {
  const h0 = harness({ files: FILES });
  const { f, seen } = fmt(h0);
  const proposer = createDeveloper({ ask: async () => ({ text: answerOf({ edits: [{ path: 'src/a.ts', content: 'export const x = 2;\n' }, { path: 'src/old.ts', delete: true }] }) }), scan: async () => false });
  const engine = new DevAgentEngine({ ...h0.deps, proposer, formatter: f });
  const r = await engine.run({ task: 't', files: ['src/a.ts', 'src/old.ts'], applyApproved: true, slot });
  assert.equal(r.kind, 'applied');
  assert.deepEqual(seen, [{ cwd: resolve('/ws'), files: ['src/a.ts'] }]);
  assert.equal(h0.ws.files.get('src/a.ts'), 'export const x = 2;\n// formatted\n');
  assert.equal(h0.ws.files.get('src/a.test.ts'), FILES['src/a.test.ts'], 'an unchanged file is never formatted');
  if (r.kind !== 'applied') return;
  assert.equal(r.formatted?.status, 'formatted');
  assert.ok(r.files.find((x) => x.path === 'src/a.ts')!.added >= 2, 'the +/- counts include what the formatter did');
});

test('M5: a refused, failed or absent formatter leaves the change as written, and is reported', async () => {
  const h0 = harness({ files: FILES });
  const f: FormatterPort = { format: async () => ({ status: 'refused', files: [], note: 'The formatter "git stash" was refused and did not run.' }) };
  const proposer = createDeveloper({ ask: async () => ({ text: answerOf() }), scan: async () => false });
  const r = await new DevAgentEngine({ ...h0.deps, proposer, formatter: f }).run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot });
  assert.equal(r.kind, 'applied');
  assert.equal(h0.ws.files.get('src/a.ts'), 'export const x = 2;\n');
  assert.equal(r.kind === 'applied' ? r.formatted?.status : '', 'refused');
  const thrower: FormatterPort = { format: async () => { throw new Error('boom'); } };
  const h1 = harness({ files: FILES });
  const r2 = await new DevAgentEngine({ ...h1.deps, proposer, formatter: thrower }).run({ task: 't', files: ['src/a.ts'], applyApproved: true, slot });
  assert.equal(r2.kind, 'applied', 'a formatter that throws never stops the run');
});
