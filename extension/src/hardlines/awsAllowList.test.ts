// gate: the per-environment allow-list of AWS changes (jobs.aws.allowedWrites). An unlisted change is refused and goes to Needs you; a listed non-prod
// change passes the allow-list layer (the live check still follows); an entry for prod is ignored with a visible warning; an empty list refuses every change;
// reads are not affected. Both the pure function and the real tool, through the live gate.

import '../testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AwsCli, type AwsExecResult } from '../aws/cli.js';
import type { LiveCheckResult } from '../devagent/liveCheck.js';
import { GateRegistry } from '../devagent/pipeline/gates.js';
import { invokeGuarded, type LmToolDeps } from '../lmtools/core.js';
import { AWS_TOOLS } from '../lmtools/awsTools.js';
import { awsWriteRefusal } from './awsAllowList.js';
import { resetHardlines } from './check.js';

const NON_PROD = { name: 'non-prod', prod: false };
const PROD = { name: 'prod', prod: true };
const ARGS = { service: 'lambda', operation: 'update-function-configuration' };

test('pure: an unlisted change is refused, a listed one is not (operation alone, or service operation, any case)', () => {
  assert.match(awsWriteRefusal({ env: NON_PROD, ...ARGS, allowed: { 'non-prod': ['put-function-concurrency'] } }).refusal ?? '', /lambda update-function-configuration is not on the allow-list for non-prod/);
  for (const entry of ['update-function-configuration', 'lambda update-function-configuration', ' Lambda  Update-Function-Configuration ']) {
    assert.equal(awsWriteRefusal({ env: NON_PROD, ...ARGS, allowed: { 'non-prod': [entry] } }).refusal, undefined, entry);
  }
  assert.equal(awsWriteRefusal({ env: { name: 'Non-Prod', prod: false }, ...ARGS, allowed: { 'non-prod': ['update-function-configuration'] } }).refusal, undefined, 'environment names compare without case');
  assert.ok(awsWriteRefusal({ env: NON_PROD, ...ARGS, allowed: { staging: ['update-function-configuration'] } }).refusal, 'listed for another environment: not listed here');
  assert.ok(awsWriteRefusal({ env: NON_PROD, service: 's3', operation: 'rb', allowed: { 'non-prod': ['lambda rb'] } }).refusal, 'service operation must match both');
});

test('pure: an empty list, an absent setting and a setting of the wrong shape refuse every change (the last says so)', () => {
  for (const allowed of [{}, undefined, null]) assert.ok(awsWriteRefusal({ env: NON_PROD, ...ARGS, allowed }).refusal, String(allowed));
  const bad = awsWriteRefusal({ env: NON_PROD, ...ARGS, allowed: ['update-function-configuration'] });
  assert.ok(bad.refusal);
  assert.match(bad.warnings.join('\n'), /not an object/);
  assert.ok(awsWriteRefusal({ env: NON_PROD, ...ARGS, allowed: { 'non-prod': 'update-function-configuration' } }).refusal, 'a string is not a list');
});

test('pure: a prod entry is ignored with a visible warning, and never lets anything through', () => {
  const v = awsWriteRefusal({ env: PROD, ...ARGS, allowed: { prod: ['update-function-configuration', 'lambda delete-function'] } });
  assert.equal(v.refusal, undefined, 'prod is handled by prod-always-to-person, never by a list');
  assert.match(v.warnings.join('\n'), /lists 2 operations for prod, which is marked prod: ignored\. A prod environment can never be listed/);
  assert.deepEqual(awsWriteRefusal({ env: PROD, ...ARGS, allowed: {} }).warnings, [], 'nothing listed for prod: nothing to warn about');
});

// ---- the real tool through the live gate -------------------------------------------------------------------------------------------------------------------

const write = AWS_TOOLS.find((t) => t.name === 'jobs_awsWrite')!;
const read = AWS_TOOLS.find((t) => t.name === 'jobs_awsRun')!;
const CHANGE = ['lambda', 'update-function-configuration', '--function-name', 'api', '--timeout', '60'];
const ENVS = [
  { name: 'non-prod', profile: 'acme-non-prod', region: 'eu-central-1', prod: false },
  { name: 'prod', profile: 'acme-prod', region: 'eu-central-1', prod: true },
];

function rig(allowed: unknown) {
  const calls: (readonly string[])[] = [];
  const asked: string[] = [];
  const traces: string[] = [];
  const cli = new AwsCli({
    envs: ENVS,
    exec: async (_f, args): Promise<AwsExecResult> => {
      calls.push(args);
      return args[0] === 'sts' ? { code: 0, stdout: '{"Account":"111111111111","Arn":"arn:aws:iam::111111111111:user/me"}', stderr: '' } : { code: 0, stdout: '{"Timeout":60}', stderr: '' };
    },
  });
  const gates = new GateRegistry();
  const d = {
    sidecar: { request: async <T,>(m: string) => (m === 'control/status' ? { stopped: false } : { mode: 'dev' }) as T },
    degraded: () => undefined,
    storagePath: '/s',
    workspaceRoot: () => '/w',
    liveRoots: () => ['/w'],
    reviewDraft: async () => ({ kind: 'error', message: 'x' }),
    inboxRefresh: async () => {
      throw new Error('not used');
    },
    trace: (l: string) => void traces.push(l),
    aws: () => cli,
    awsAllowedWrites: () => allowed,
    liveCheck: async (i: { action: string }) => (asked.push(i.action), { verdict: 'approve', reason: 'Planner: ok.', development: false } as LiveCheckResult),
    gates,
  } as unknown as LmToolDeps;
  return { d, calls, asked, gates, traces, changes: () => calls.filter((c) => c[0] !== 'sts') };
}

test('tool: an unlisted change is refused and goes to Needs you; the Planner is not asked and nothing runs', async () => {
  resetHardlines();
  const r = rig({ 'non-prod': ['put-function-concurrency'] });
  const out = await invokeGuarded(write, { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'non-prod' }, r.d);
  assert.match(out, /the live check asks the person[\s\S]*lambda update-function-configuration is not on the allow-list for non-prod/);
  assert.equal(r.changes().length, 0);
  assert.equal(r.asked.length, 0);
  const [g] = r.gates.pending();
  assert.match(g!.title, /^AWS action needs you: aws lambda update-function-configuration/);
  assert.match(g!.message, /not on the allow-list for non-prod/);
});

test('tool: a listed non-prod change passes the allow-list layer and goes on to the live check, then runs', async () => {
  const r = rig({ 'non-prod': ['update-function-configuration'] });
  const out = await invokeGuarded(write, { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'non-prod' }, r.d);
  assert.match(out, /Ran aws lambda update-function-configuration/);
  assert.equal(r.asked.length, 1, 'the live check (the Planner) still follows the allow-list');
  assert.equal(r.changes().length, 1);
  assert.equal(r.gates.pending().length, 0);
});

test('tool: a prod entry is ignored with a visible warning; the change still goes to the person, listed or not', async () => {
  const r = rig({ prod: ['update-function-configuration'] });
  const out = await invokeGuarded(write, { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'prod' }, r.d);
  assert.match(out, /the live check asks the person[\s\S]*prod is marked prod[\s\S]*lists 1 operation for prod, which is marked prod: ignored/);
  assert.equal(r.changes().length, 0, 'nothing ran in prod');
  assert.match(r.traces.join('\n'), /\[jobs-aws\] AMBER jobs\.aws\.allowedWrites lists 1 operation for prod/);
  assert.match(r.gates.pending()[0]!.message, /ignored\. A prod environment can never be listed/);
});

test('tool: an empty list (the default) refuses every change; reads are not affected', async () => {
  for (const allowed of [{}, undefined]) {
    const r = rig(allowed);
    for (const args of [CHANGE, ['s3', 'rb', 's3://old-bucket'], ['ec2', 'stop-instances', '--instance-ids', 'i-1']]) {
      const out = await invokeGuarded(write, { args, ticket: 'ABC-1', why: 'x', env: 'non-prod' }, r.d);
      assert.match(out, /not on the allow-list for non-prod/, args.join(' '));
    }
    assert.equal(r.changes().length, 0);
    assert.equal(r.asked.length, 0);
    const readOut = await invokeGuarded(read, { args: ['lambda', 'list-functions'], env: 'non-prod' }, r.d);
    assert.match(readOut, /^The output below comes from AWS/);
    assert.equal(r.changes().length, 1, 'the read ran');
  }
});

test('tool: after the person approves an unlisted change under Needs you, that exact change runs once', async () => {
  const r = rig({});
  const input = { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'non-prod' };
  await invokeGuarded(write, input, r.d);
  const [g] = r.gates.pending();
  r.gates.answer(g!.runId, g!.gateId, { action: 'approve' });
  assert.match(await invokeGuarded(write, input, r.d), /Ran aws lambda update-function-configuration/);
  assert.equal(r.changes().length, 1);
  assert.equal(r.asked.length, 0, 'the person decided; the Planner was never asked');
});
