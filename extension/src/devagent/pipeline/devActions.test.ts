// The Developer's actions[]: J.O.B.S validates (territory, then the plan's creates, then the args against the spec and playbook), has each one double-checked through the
// EXISTING live paths (the AWS allow-list, the Planner, prod to the person, ITSM consent), and only then calls the tool itself. The model never executes anything.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AwsCli } from '../../aws/cli.js';
import { AWS_TOOLS } from '../../lmtools/awsTools.js';
import type { LmToolDeps } from '../../lmtools/core.js';
import { lmToolActionPorts } from '../../lmtools/devActionPorts.js';
import { GateRegistry } from './gates.js';
import { ActionRecorder } from '../../runner/record.js';
import { territoryOf } from '../conductor/territory.js';
import type { DevAction } from './developer.js';
import { createsFor, effectiveSubPlan, planForTest } from './devTestKit.js';
import { executeActions, validateActions, type ActionPorts, type ActionScope } from './devActions.js';
import type { PlanCreate } from './planContract.js';

const ECS: PlanCreate = {
  kind: 'ecs-service',
  tool: 'jobs_awsWrite',
  operation: 'ecs:CreateService',
  spec: { cluster: 'main', service: 'api-svc', taskDefinition: 'api:1' },
  criterion: 1,
  playbook: { environment: 'non-prod', prod: 'no', operations: 'ecs:CreateService', iam: 'ecs:CreateService only', rollback: 'delete the service', verification: 'describe-services shows ACTIVE' },
};
const ARGS = ['ecs', 'create-service', '--cluster', 'main', '--service-name', 'api-svc', '--task-definition', 'api:1'];
const ECS_ACTION: DevAction = { tool: 'jobs_awsWrite', operation: 'ecs:CreateService', createRef: 0, args: { args: ARGS, env: 'non-prod', why: 'Create the api service the plan asks for.' } };

function scopeOf(caps = ['aws.write'], creates: PlanCreate[] = [ECS]): ActionScope {
  const plan = planForTest(caps, creates);
  const sub = effectiveSubPlan(plan);
  return { territory: territoryOf(sub), creates: createsFor(plan), key: 'ABC-1' };
}

const recorderLines = () => {
  const lines: string[] = [];
  return { lines, rec: new ActionRecorder({ append: async (_p: string, l: string) => void lines.push(l) } as never, '/run', 'ABC-1', 'development') };
};

// ---- validation: territory, then creates, then args --------------------------------------------------------------------------------------------

test('M2 validate: a valid ECS create passes all three checks', () => {
  const v = validateActions([ECS_ACTION], scopeOf());
  assert.deepEqual(v.refused, []);
  assert.equal(v.accepted.length, 1);
  assert.equal(v.accepted[0]!.input.ticket, 'ABC-1', 'J.O.B.S files it under the run ticket, whatever the model wrote');
});

test('M2 validate 1: an action outside the sub-plan territory is refused (plan-territory), before anything else', () => {
  const scope = scopeOf(['aws.write']);
  const v = validateActions([{ tool: 'jobs_itsmComment', createRef: 0, args: { why: 'x' } }], scope);
  assert.equal(v.accepted.length, 0);
  assert.match(v.refused[0]!.reason, /plan-territory: sub-plan main may use .*jobs_awsWrite.*; jobs_itsmComment is outside its toolset/);
  assert.equal(scope.territory.refusals().length, 1, 'the territory recorded it');
  const none = validateActions([ECS_ACTION], scopeOf([]));
  assert.match(none.refused[0]!.reason, /jobs_awsWrite is outside its toolset/);
});

test('M2 validate 2: an action that matches no creates entry is refused (no such create, other tool, other operation, a create done twice)', () => {
  const scope = scopeOf(['aws.write', 'itsm.write']);
  assert.match(validateActions([{ ...ECS_ACTION, createRef: 5 }], scope).refused[0]!.reason, /createRef 5 is not one of this sub-plan's creates/);
  assert.match(validateActions([{ tool: 'jobs_itsmComment', createRef: 0, args: { why: 'x' } }], scope).refused[0]!.reason, /createRef 0 is a jobs_awsWrite create, not jobs_itsmComment/);
  assert.match(validateActions([{ ...ECS_ACTION, operation: 'ecs:DeleteService' }], scope).refused[0]!.reason, /operation ecs:DeleteService is not the plan's ecs:CreateService/);
  assert.match(validateActions([{ ...ECS_ACTION, operation: undefined } as DevAction], scope).refused[0]!.reason, /operation/);
  const twice = validateActions([ECS_ACTION, ECS_ACTION], scope);
  assert.equal(twice.accepted.length, 1);
  assert.match(twice.refused[0]!.reason, /createRef 0 was already carried out by an earlier action/);
  assert.match(validateActions([ECS_ACTION], scopeOf(['aws.write'], [])).refused[0]!.reason, /createRef 0 is not one of this sub-plan's creates/);
});

test('M2 validate 3: args that exceed the spec or playbook are refused (extra operation, other name, other environment, a region the plan did not name, a changed spec field)', () => {
  const with_ = (args: Record<string, unknown>, over: Partial<DevAction> = {}): DevAction => ({ ...ECS_ACTION, ...over, args: { ...ECS_ACTION.args, ...args } });
  const reason = (a: DevAction): string => validateActions([a], scopeOf()).refused[0]?.reason ?? 'ACCEPTED';
  assert.match(reason(with_({ args: ['ecs', 'delete-service', '--cluster', 'main', '--service-name', 'api-svc'] })), /runs ecs delete-service, the plan creates ecs:CreateService/);
  assert.match(reason(with_({ args: ['ecs', 'create-service', '--cluster', 'main', '--service-name', 'other-svc'] })), /other-svc is not a name the plan's spec gives/);
  assert.match(reason(with_({ args: ['ecs', 'create-service', '--cluster', 'secret-cluster', '--service-name', 'api-svc'] })), /secret-cluster is not a name the plan's spec gives/);
  assert.match(reason(with_({ env: 'prod' })), /environment prod, but the plan's is non-prod/);
  assert.match(reason(with_({ env: undefined })), /must name the environment non-prod/);
  assert.match(reason(with_({ region: 'us-east-1' })), /region us-east-1 is not in the plan/);
  assert.match(reason(with_({ args: [] })), /no service and operation/);
  assert.match(reason(with_({ service: 'other-svc' })), /service other-svc, but the plan's spec says api-svc/);
  assert.equal(reason(ECS_ACTION), 'ACCEPTED');
});

// B9p (changed ON PURPOSE): the B8c refusal "not supported yet" is replaced by the real route. A repo create is now accepted by validation (its spec parsed strictly); the approval and the executor are in provision/provision.test.ts.
test('M2 validate: a repo create (B9p) is accepted by validation, no longer refused as "not supported yet"', () => {
  const repo: PlanCreate = { kind: 'repo', tool: 'jobs_provisionRepo', spec: { name: 'new-repo' }, criterion: 1, playbook: { name: 'new-repo', owner: 'acme', visibility: 'private', purpose: 'p', initialContent: 'readme', branchProtection: 'main', noSecrets: 'none' } };
  const v = validateActions([{ tool: 'jobs_provisionRepo', createRef: 0, args: { name: 'new-repo' } }], scopeOf(['repo.provision'], [repo]));
  assert.deepEqual(v.refused, []);
  assert.equal(v.accepted.length, 1);
  assert.equal(v.accepted[0]!.input.name, 'new-repo');
});

// ---- execution ---------------------------------------------------------------------------------------------------------------------------------

function fakePorts(gate: ActionPorts['gate']): { ports: ActionPorts; ran: string[]; gated: string[] } {
  const ran: string[] = [];
  const gated: string[] = [];
  return { ran, gated, ports: { gate: async (t, i) => (gated.push(t), gate(t, i)), run: async (t) => (ran.push(t), { ok: true, text: 'done' }) } };
}

test('M2 execute: a refused action never reaches the gate or the tool; every action is recorded; the refusals come back with the reason', async () => {
  const { lines, rec } = recorderLines();
  const f = fakePorts(async () => ({ kind: 'run', by: 'check' }));
  const out = await executeActions([{ ...ECS_ACTION, createRef: 9 }, ECS_ACTION], scopeOf(), { ...f.ports, record: rec });
  assert.deepEqual(out.map((o) => o.status), ['refused', 'ran']);
  assert.deepEqual(f.gated, ['jobs_awsWrite'], 'only the valid one was gated');
  assert.deepEqual(f.ran, ['jobs_awsWrite']);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /"outcome":"refused"/);
  assert.match(lines[1]!, /"outcome":"ok"/);
  assert.equal(out[0]!.back, true, 'a refusal goes back to Development');
});

test('M2 execute: the gate says refuse -> not run, goes back with the reason; the person declines -> not run, not sent back; a failed run skips the rest', async () => {
  const refuse = fakePorts(async () => ({ kind: 'refuse', reason: 'Refused by the live check: not in the plan.' }));
  const a = await executeActions([ECS_ACTION], scopeOf(), refuse.ports);
  assert.equal(a[0]!.status, 'refused');
  assert.equal(a[0]!.back, true);
  assert.match(a[0]!.reason!, /not in the plan/);
  assert.deepEqual(refuse.ran, []);
  const declined = fakePorts(async () => ({ kind: 'wait', text: 'w', settled: Promise.resolve({ approved: false, reason: 'the person refused it' }), take: () => true }));
  const b = await executeActions([ECS_ACTION], scopeOf(), declined.ports);
  assert.equal(b[0]!.status, 'declined');
  assert.equal(b[0]!.back, false);
  assert.deepEqual(declined.ran, []);
  const two: PlanCreate = { ...ECS, spec: { cluster: 'main', service: 'b-svc', taskDefinition: 'api:1' } };
  const failing: ActionPorts = { gate: async () => ({ kind: 'run', by: 'check' }), run: async () => ({ ok: false, text: 'AccessDenied' }) };
  const c = await executeActions([ECS_ACTION, { ...ECS_ACTION, createRef: 1, args: { ...ECS_ACTION.args, args: ARGS.map((x) => (x === 'api-svc' ? 'b-svc' : x)) } }], scopeOf(['aws.write'], [ECS, two]), failing);
  assert.deepEqual(c.map((x) => x.status), ['failed', 'skipped']);
});

test('M2 execute: a create that RAN is never run again in the same run (across writer rounds); one that was refused or failed may be retried', async () => {
  const done = new Set<number>();
  const scope = { ...scopeOf(), done };
  const f = fakePorts(async () => ({ kind: 'run', by: 'check' }));
  assert.equal((await executeActions([ECS_ACTION], scope, f.ports))[0]!.status, 'ran');
  assert.deepEqual([...done], [0]);
  const again = await executeActions([ECS_ACTION], scope, f.ports);
  assert.equal(again[0]!.status, 'refused');
  assert.match(again[0]!.reason!, /already carried out/);
  assert.equal(f.ran.length, 1, 'the tool ran once');
  const retry = new Set<number>();
  const refused = fakePorts(async () => ({ kind: 'refuse', reason: 'no' }));
  await executeActions([ECS_ACTION], { ...scopeOf(), done: retry }, refused.ports);
  assert.equal(retry.size, 0, 'a refused action is not marked done');
  assert.equal((await executeActions([ECS_ACTION], { ...scopeOf(), done: retry }, f.ports))[0]!.status, 'ran');
});

test('M2 execute: a wait runs only AFTER the person says yes, and only if the approval can still be spent', async () => {
  let release!: (v: { approved: boolean }) => void;
  const settled = new Promise<{ approved: boolean }>((r) => (release = r));
  const f = fakePorts(async () => ({ kind: 'wait', text: 'asks', settled, take: () => true }));
  const p = executeActions([ECS_ACTION], scopeOf(), f.ports);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(f.ran, [], 'nothing runs while the person has not answered');
  release({ approved: true });
  assert.equal((await p)[0]!.status, 'ran');
  const spent = fakePorts(async () => ({ kind: 'wait', text: 'asks', settled: Promise.resolve({ approved: true }), take: () => false }));
  const s = await executeActions([ECS_ACTION], scopeOf(), spent.ports);
  assert.equal(s[0]!.status, 'refused');
  assert.deepEqual(spent.ran, []);
});

// ---- through the REAL live path (lmtools/awsTools.ts + liveGate.ts) ----------------------------------------------------------------------------

function awsRig(o: { prod?: boolean; allowed?: Record<string, string[]>; verdict?: 'approve' | 'refuse' | 'ask-human' } = {}) {
  const calls: (readonly string[])[] = [];
  const cli = new AwsCli({
    envs: [
      { name: 'non-prod', profile: 'acme-non-prod', region: 'eu-central-1', prod: false },
      { name: 'prod', profile: 'acme-prod', region: 'eu-central-1', prod: true },
    ],
    exec: async (_f, args) => {
      calls.push(args);
      return args[0] === 'sts' ? { code: 0, stdout: '{"Account":"111111111111","Arn":"arn:aws:iam::111111111111:user/me"}', stderr: '' } : { code: 0, stdout: '{"service":{"serviceName":"api-svc"}}', stderr: '' };
    },
  });
  const gates = new GateRegistry();
  const deps = {
    sidecar: { request: async <T,>(m: string) => (m === 'control/status' ? { stopped: false } : { mode: 'dev' }) as T },
    degraded: () => undefined,
    storagePath: '/s',
    workspaceRoot: () => '/w',
    liveRoots: () => ['/w'],
    reviewDraft: async () => ({ kind: 'error', message: 'x' }),
    inboxRefresh: async () => {
      throw new Error('x');
    },
    trace: () => undefined,
    aws: () => cli,
    ...(o.allowed ? { awsAllowedWrites: () => o.allowed } : {}),
    liveCheck: async () => ({ verdict: o.verdict ?? 'approve', reason: `Planner (claude-opus-5.5): ${o.verdict ?? 'approve'}. Matches the plan.`, development: false }),
    gates,
  } as unknown as LmToolDeps;
  const ports = lmToolActionPorts({ defs: AWS_TOOLS, deps });
  return { gates, ports, changes: () => calls.filter((c) => c[0] !== 'sts') };
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 25));

test('M2 live: a valid ECS create reaches the allow-list question (empty by default), and runs only after the yes', async () => {
  const r = awsRig();
  const p = executeActions([ECS_ACTION], scopeOf(), r.ports);
  await tick();
  const [g] = r.gates.pending();
  assert.ok(g, 'the person is asked');
  assert.match(g!.message, /aws ecs create-service --cluster main --service-name api-svc --task-definition api:1/);
  assert.match(g!.message, /allow-list|not on the allow-list|allowed/i);
  assert.equal(r.changes().length, 0, 'nothing ran before the yes');
  r.gates.answer(g!.runId, g!.gateId, { action: 'approve' });
  const out = await p;
  assert.equal(out[0]!.status, 'ran');
  assert.equal(r.changes().length, 1, 'ran exactly once, after the yes');
  assert.ok(r.changes()[0]!.includes('create-service'));
});

test('M2 live: the person says no -> nothing runs and it is not sent back to Development', async () => {
  const r = awsRig();
  const p = executeActions([ECS_ACTION], scopeOf(), r.ports);
  await tick();
  const [g] = r.gates.pending();
  r.gates.answer(g!.runId, g!.gateId, { action: 'decline' } as never);
  const out = await p;
  assert.equal(out[0]!.status, 'declined');
  assert.equal(r.changes().length, 0);
});

test('M2 live: prod always goes to the person, even when the plan, the allow-list and the Planner approve', async () => {
  const prodCreate: PlanCreate = { ...ECS, playbook: { ...ECS.playbook!, environment: 'prod', prod: 'yes' } };
  const r = awsRig({ verdict: 'approve', allowed: { prod: ['create-service'], 'non-prod': ['create-service'] } });
  const action: DevAction = { ...ECS_ACTION, args: { ...ECS_ACTION.args, env: 'prod' } };
  const p = executeActions([action], scopeOf(['aws.write'], [prodCreate]), r.ports);
  await tick();
  const [g] = r.gates.pending();
  assert.ok(g, 'the person is asked in prod');
  assert.match(g!.message, /PROD/);
  assert.equal(r.changes().length, 0);
  r.gates.answer(g!.runId, g!.gateId, { action: 'approve' });
  assert.equal((await p)[0]!.status, 'ran');
  assert.equal(r.changes().length, 1);
});

test('M2 live: the Planner check refusing sends it back; a non-prod change on the allow-list with an approving Planner runs without asking', async () => {
  const refused = awsRig({ allowed: { 'non-prod': ['create-service'] }, verdict: 'refuse' });
  const a = await executeActions([ECS_ACTION], scopeOf(), refused.ports);
  assert.equal(a[0]!.status, 'refused');
  assert.equal(a[0]!.back, true);
  assert.equal(refused.changes().length, 0);
  const ok = awsRig({ allowed: { 'non-prod': ['create-service'] }, verdict: 'approve' });
  const b = await executeActions([ECS_ACTION], scopeOf(), ok.ports);
  assert.equal(b[0]!.status, 'ran');
  assert.equal(ok.gates.pending().length, 0);
  assert.equal(ok.changes().length, 1);
});
