// The AWS Analyst is gone. The live check of an AWS change is the allow-list first (hardlines/awsAllowList.ts, in liveGate.ts), then the Planner
// against the approved plan during development; outside development a listed write still goes to the person (no plan to check it against); prod always goes
// to the person. ITSM is unchanged. Nothing in the tree consults an Analyst any more.

import '../testEnv';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { AwsCli, type AwsExecResult } from '../aws/cli.js';
import { GateRegistry } from './pipeline/gates.js';
import { liveCheck, type LiveCheckPorts, type LiveContract } from './liveCheck.js';
import { invokeGuarded, type LmToolDeps } from '../lmtools/core.js';
import { AWS_TOOLS } from '../lmtools/awsTools.js';
import { MODEL_ROLES } from '../models/roles.js';
import { resetHardlines } from '../hardlines/check.js';

const root = join(__dirname, '..', '..');
const PLAN = '## Plan\n1. Raise the api Lambda timeout to 60 s.';
const DEV: LiveContract = { plan: PLAN, title: 'Timeouts' };
const CHANGE = ['lambda', 'update-function-configuration', '--function-name', 'api', '--timeout', '60'];

/** Ports with NO Analyst port at all: the live check must not need one. */
function ports(contract: LiveContract | undefined, planner = '{"verdict":"approve","reason":"Step 1 of the plan."}') {
  const plannerPrompts: string[] = [];
  const p = {
    contract: async () => contract,
    inDevelopment: () => false,
    askPlanner: async (prompt: string) => (plannerPrompts.push(prompt), { text: planner, model: 'claude-opus-5.5' }),
    trace: () => undefined,
  } as unknown as LiveCheckPorts;
  return { p, plannerPrompts };
}

const aws = { key: 'ABC-1', system: 'aws' as const, action: 'aws lambda update-function-configuration --function-name api --timeout 60', why: 'Step 1.' };

test('a listed AWS write in development is checked by the Planner alone', async () => {
  const r = ports(DEV);
  const out = await liveCheck(aws, r.p);
  assert.equal(out.verdict, 'approve');
  assert.equal(out.development, true);
  assert.equal(r.plannerPrompts.length, 1);
  assert.equal(out.reason, 'Planner (claude-opus-5.5): approve. Step 1 of the plan.');
  assert.doesNotMatch(r.plannerPrompts[0]!, /Analyst/);
  assert.equal(Object.hasOwn(out, 'analyst'), false);
  for (const [v, want] of [['refuse', 'refuse'], ['ask-human', 'ask-human']] as const) {
    assert.equal((await liveCheck(aws, ports(DEV, `{"verdict":"${v}","reason":"x"}`).p)).verdict, want);
  }
});

test('a listed AWS write outside development goes to the person: no model is asked (fail closed)', async () => {
  const r = ports(undefined);
  const out = await liveCheck(aws, r.p);
  assert.equal(out.verdict, 'ask-human');
  assert.equal(out.development, false);
  assert.equal(r.plannerPrompts.length, 0);
  assert.match(out.reason, /ABC-1 is not in development[\s\S]*The person decides/);
  assert.match((await liveCheck({ ...aws, key: undefined }, ports(undefined).p)).reason, /No Jira ticket is named/);
});

// ---- the real tool through the live gate, with the real live check and no Analyst port -----------------------------------------------------------------

const write = AWS_TOOLS.find((t) => t.name === 'jobs_awsWrite')!;
const ENVS = [
  { name: 'non-prod', profile: 'acme-non-prod', region: 'eu-central-1', prod: false },
  { name: 'prod', profile: 'acme-prod', region: 'eu-central-1', prod: true },
];

function toolRig(allowed: unknown, contract: LiveContract | undefined) {
  const calls: (readonly string[])[] = [];
  const cli = new AwsCli({
    envs: ENVS,
    exec: async (_f, args): Promise<AwsExecResult> => {
      calls.push(args);
      return args[0] === 'sts' ? { code: 0, stdout: '{"Account":"111111111111","Arn":"arn:aws:iam::111111111111:user/me"}', stderr: '' } : { code: 0, stdout: '{"Timeout":60}', stderr: '' };
    },
  });
  const gates = new GateRegistry();
  const planner = ports(contract);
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
    trace: () => undefined,
    aws: () => cli,
    awsAllowedWrites: () => allowed,
    liveCheck: (i: Parameters<typeof liveCheck>[0]) => liveCheck(i, planner.p),
    gates,
  } as unknown as LmToolDeps;
  return { d, gates, planner, changes: () => calls.filter((c) => c[0] !== 'sts') };
}

test('tool: an unlisted AWS write is refused to the person with the Analyst gone; nothing runs, no model is asked', async () => {
  resetHardlines();
  const r = toolRig({ 'non-prod': ['put-function-concurrency'] }, DEV);
  const out = await invokeGuarded(write, { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'non-prod' }, r.d);
  assert.match(out, /not on the allow-list for non-prod/);
  assert.equal(r.changes().length, 0);
  assert.equal(r.planner.plannerPrompts.length, 0);
  assert.equal(r.gates.pending().length, 1);
});

test('tool: a listed write in development runs once the Planner approves; outside development it waits for the person', async () => {
  resetHardlines();
  const dev = toolRig({ 'non-prod': ['update-function-configuration'] }, DEV);
  assert.match(await invokeGuarded(write, { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'non-prod' }, dev.d), /Ran aws lambda update-function-configuration/);
  assert.equal(dev.planner.plannerPrompts.length, 1);
  const out = toolRig({ 'non-prod': ['update-function-configuration'] }, undefined);
  const text = await invokeGuarded(write, { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'non-prod' }, out.d);
  assert.match(text, /the live check asks the person[\s\S]*not in development/);
  assert.equal(out.changes().length, 0);
  assert.equal(out.gates.pending().length, 1);
});

test('tool: a prod write goes to the person even in development with the Planner approving, listed or not', async () => {
  resetHardlines();
  const r = toolRig({ prod: ['update-function-configuration'] }, DEV);
  const text = await invokeGuarded(write, { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'prod' }, r.d);
  assert.match(text, /the live check asks the person[\s\S]*marked prod/);
  assert.equal(r.changes().length, 0);
  assert.equal(r.gates.pending().length, 1);
});

// ---- the Analyst is gone everywhere --------------------------------------------------------------------------------------------------------------------

test('structure: no Analyst agent, tool or model role remains', () => {
  assert.equal(existsSync(join(root, 'agents', 'jobs-aws-analyst.agent.md')), false);
  assert.equal(existsSync(join(root, 'src', 'lmtools', 'analystTools.ts')), false);
  assert.equal((MODEL_ROLES as readonly string[]).includes('analyst'), false);
  const pkg = readFileSync(join(root, 'package.json'), 'utf8');
  assert.doesNotMatch(pkg, /jobsAskAnalyst|jobs_askAnalyst|jobs-aws-analyst/);
  assert.doesNotMatch(readFileSync(join(root, '..', 'headless', 'src', 'config.ts'), 'utf8'), /analyst/i);
});
