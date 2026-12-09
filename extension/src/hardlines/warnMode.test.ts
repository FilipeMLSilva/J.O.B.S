// gate: each hardline RULE, routed through `hardlines.check`, two ways. Enforce (the default, nothing configured): it refuses exactly as before.
// Warn (`jobs.rules.warn` lists its id): the action passes, one amber line is traced where it fired and the counter goes up. Every rule has its own test.

import '../testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AwsCli, type AwsExecResult } from '../aws/cli.js';
import { liveCheck, type LiveCheckPorts, type LiveCheckResult } from '../devagent/liveCheck.js';
import { FakeJira } from '../jira/fakeJira.js';
import { invokeGuarded, type LmToolDeps } from '../lmtools/core.js';
import { AWS_TOOLS } from '../lmtools/awsTools.js';
import { GateRegistry } from '../devagent/pipeline/gates.js';
import { poRig } from '../po/actions/fakes.js';
import { JiraPoWriter } from '../po/actions/jiraWriter.js';
import { consentFor } from '../po/actions/registry.js';
import type { PoCloseGuardPort, PoConsent } from '../po/actions/types.js';
import { configureHardlines, hardlines, resetHardlines } from './check.js';
import type { RuleId } from './registry.js';

/** Runs `body` with `warn` listed (or nothing configured), collecting the amber lines. Always resets. */
async function withWarn<T>(warn: readonly RuleId[] | undefined, body: (lines: string[]) => Promise<T>): Promise<T> {
  const lines: string[] = [];
  if (warn) configureHardlines({ warn: () => [...warn], trace: (l) => lines.push(l) });
  try {
    return await body(lines);
  } finally {
    resetHardlines();
  }
}
const amber = (lines: string[], id: RuleId): string[] => lines.filter((l) => l.startsWith(`[jobs-hardline] AMBER ${id} would refuse here`));

// ---- consent-before-jira-write, autonomy-never-automated, po-write-needs-po-mode (the ONE writer) ---------------------------------------------------------------

function writer(mode: 'po' | 'dev' = 'po') {
  const jira = new FakeJira({ issues: { 'SHOP-41': { key: 'SHOP-41', fields: { description: 'x' } } as never } });
  return { jira, w: new JiraPoWriter({ jira, runId: () => 'r', gate: { mode: async () => mode, stopped: async () => false } }) };
}
const COMMENT = { kind: 'comment', key: 'SHOP-41', text: 'Hello' } as const;

test('consent-before-jira-write: Enforce refuses a write with no consent text; Warn lets it through with an amber line', async () => {
  const noText: PoConsent = consentFor('panel-click', '');
  const a = writer();
  assert.deepEqual(await a.w.apply(COMMENT, noText), { kind: 'refused', reason: 'No consent text came with the write, so nothing was written.' });
  assert.equal(a.jira.writes().length, 0);
  await withWarn(['consent-before-jira-write'], async (lines) => {
    const b = writer();
    assert.equal((await b.w.apply(COMMENT, noText)).kind, 'written');
    assert.equal(b.jira.writes().length, 1);
    assert.equal(amber(lines, 'consent-before-jira-write').length, 1);
    assert.equal(hardlines.warnCounts().get('consent-before-jira-write'), 1);
  });
});

test('autonomy-never-automated: Enforce refuses an op that is not an autonomy switch\'s own; Warn lets it through with an amber line', async () => {
  const op = { kind: 'labels', key: 'SHOP-41', add: ['x'], remove: [] } as const;
  const a = writer();
  const out = await a.w.apply(op, consentFor('autonomy', 'standing consent'));
  assert.equal(out.kind, 'refused');
  assert.match((out as { reason: string }).reason, /never done by an autonomy switch/);
  assert.equal(a.jira.writes().length, 0);
  await withWarn(['autonomy-never-automated'], async (lines) => {
    const b = writer();
    assert.equal((await b.w.apply(op, consentFor('autonomy', 'standing consent'))).kind, 'written');
    assert.equal(b.jira.writes().length, 1);
    assert.equal(amber(lines, 'autonomy-never-automated').length, 1);
  });
});

test('po-write-needs-po-mode: Enforce refuses a PO write in Dev mode; Warn lets it through with an amber line (the kill switch is the floor and is not affected)', async () => {
  const a = writer('dev');
  const out = await a.w.apply(COMMENT, consentFor('panel-click', 'Hello'));
  assert.equal(out.kind, 'refused');
  assert.match((out as { reason: string }).reason, /in Dev mode, so a PO write was refused/);
  await withWarn(['po-write-needs-po-mode'], async (lines) => {
    const b = writer('dev');
    assert.equal((await b.w.apply(COMMENT, consentFor('panel-click', 'Hello'))).kind, 'written');
    assert.equal(amber(lines, 'po-write-needs-po-mode').length, 1);
    // the kill switch still refuses while the rule is warned
    const jira = new FakeJira({ issues: { 'SHOP-41': { key: 'SHOP-41', fields: { description: 'x' } } as never } });
    const stopped = new JiraPoWriter({ jira, runId: () => 'r', gate: { mode: async () => 'dev', stopped: async () => true } });
    const k = await stopped.apply(COMMENT, consentFor('panel-click', 'Hello'));
    assert.equal(k.kind, 'refused');
    assert.match((k as { reason: string }).reason, /kill switch/);
  });
});

// ---- close-in-flight-safeguard -----------------------------------------------------------------------------------------------------------------------------

async function close(guard: PoCloseGuardPort | undefined) {
  const rig = poRig({ mode: 'po' });
  if (guard) (rig.ports as { guard?: PoCloseGuardPort }).guard = guard;
  const p = { key: 'SHOP-41', how: 'done' };
  const c = rig.registry.confirmationFor('closeTicket', p);
  assert.ok(c.ok);
  const r = await rig.registry.invoke('closeTicket', p, { origin: 'panel', consent: consentFor('panel-click', c.ok ? c.text : '') });
  return { r, rig };
}

test('close-in-flight-safeguard: Enforce refuses a close while work is in flight; Warn lets the close go ahead with an amber line', async () => {
  const busy: PoCloseGuardPort = { check: async () => ({ ok: false, why: 'Work is in flight: it is In Progress.' }) };
  const a = await close(busy);
  assert.ok(!a.r.ok && /was not closed: Work is in flight/.test(a.r.message));
  assert.equal(a.rig.writes.length, 0);
  await withWarn(['close-in-flight-safeguard'], async (lines) => {
    const b = await close(busy);
    assert.ok(b.r.ok, b.r.message);
    assert.deepEqual(b.rig.writes.map((w) => w.op.kind), ['close']);
    assert.equal(amber(lines, 'close-in-flight-safeguard').length, 1);
    assert.match(amber(lines, 'close-in-flight-safeguard')[0]!, /SHOP-41: Work is in flight/);
    // no guard port at all: the same rule, the same Warn
    const c = await close(undefined);
    assert.ok(c.r.ok, c.r.message);
    assert.equal(amber(lines, 'close-in-flight-safeguard').length, 2);
  });
  const none = await close(undefined);
  assert.ok(!none.r.ok && /cannot check whether work on this ticket is in flight/.test(none.r.message));
});

// ---- itsm-only-in-development ------------------------------------------------------------------------------------------------------------------------------

function itsmPorts(): { p: LiveCheckPorts; plannerAsked: string[] } {
  const plannerAsked: string[] = [];
  return {
    plannerAsked,
    p: {
      contract: async () => undefined,
      inDevelopment: () => false,
      askPlanner: async (prompt) => (plannerAsked.push(prompt), { text: '{"verdict":"approve","reason":"x"}' }),
      trace: () => undefined,
    },
  };
}
const ITSM = { key: 'ABC-1', system: 'itsm' as const, action: 'ITSM comment on INC0012345', why: 'Tell the caller.' };

test('itsm-only-in-development: Enforce sends an ITSM write for a ticket not in development to the person; Warn lets it through with an amber line', async () => {
  const a = await liveCheck(ITSM, itsmPorts().p);
  assert.equal(a.verdict, 'ask-human');
  assert.equal(a.planner?.reason, 'ABC-1 is not in development (no approved plan, no Dev run), so there is no plan to check this write against. The person decides.');
  const noKey = await liveCheck({ ...ITSM, key: undefined }, itsmPorts().p);
  assert.equal(noKey.planner?.reason, 'No Jira ticket is named for this write, so there is no plan to check it against. The person decides.');
  await withWarn(['itsm-only-in-development'], async (lines) => {
    const rig = itsmPorts();
    const b = await liveCheck(ITSM, rig.p);
    assert.equal(b.verdict, 'approve');
    assert.match(b.reason, /not in development[\s\S]*set to Warn/);
    assert.equal(rig.plannerAsked.length, 0, 'there is no plan to ask the Planner about');
    assert.equal(amber(lines, 'itsm-only-in-development').length, 1);
  });
});

// ---- prod-always-to-person and aws-allow-list (the AWS write through the live gate) ------------------------------------------------------------------------------

const write = AWS_TOOLS.find((t) => t.name === 'jobs_awsWrite')!;
const CHANGE = ['lambda', 'update-function-configuration', '--function-name', 'api', '--timeout', '60'];
const ENVS = [
  { name: 'non-prod', profile: 'acme-non-prod', region: 'eu-central-1', prod: false },
  { name: 'prod', profile: 'acme-prod', region: 'eu-central-1', prod: true },
];

function awsRig(o: { allowed?: unknown; verdict?: LiveCheckResult['verdict'] } = {}) {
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
  const verdict = o.verdict ?? 'approve';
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
    awsAllowedWrites: () => o.allowed,
    liveCheck: async (i: { action: string }) => (asked.push(i.action), { verdict, reason: 'Planner: ok.', development: false } as LiveCheckResult),
    gates,
  } as unknown as LmToolDeps;
  return { d, calls, asked, gates, traces, changes: () => calls.filter((c) => c[0] !== 'sts') };
}

test('prod-always-to-person: Enforce holds an approved prod change for the person; Warn lets it run with an amber line', async () => {
  const input = { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'prod' };
  const a = awsRig({ allowed: { 'non-prod': ['update-function-configuration'] } });
  assert.match(await invokeGuarded(write, input, a.d), /the live check asks the person[\s\S]*prod is marked prod/);
  assert.equal(a.changes().length, 0);
  await withWarn(['prod-always-to-person'], async (lines) => {
    const b = awsRig({ allowed: {} });
    assert.match(await invokeGuarded(write, input, b.d), /Ran aws lambda update-function-configuration/);
    assert.equal(b.changes().length, 1);
    assert.equal(b.gates.pending().length, 0);
    assert.equal(amber(lines, 'prod-always-to-person').length, 1);
  });
});

test('aws-allow-list: Enforce sends an unlisted change to the person without asking the Planner; Warn lets it go on to the live check, with an amber line', async () => {
  const input = { args: CHANGE, ticket: 'ABC-1', why: 'x', env: 'non-prod' };
  const a = awsRig({ allowed: {} });
  const out = await invokeGuarded(write, input, a.d);
  assert.match(out, /the live check asks the person[\s\S]*lambda update-function-configuration is not on the allow-list for non-prod/);
  assert.equal(a.asked.length, 0, 'the Planner was not asked');
  assert.equal(a.changes().length, 0);
  assert.equal(a.gates.pending().length, 1, 'it is under Needs you');
  await withWarn(['aws-allow-list'], async (lines) => {
    const b = awsRig({ allowed: {} });
    assert.match(await invokeGuarded(write, input, b.d), /Ran aws lambda update-function-configuration/);
    assert.equal(b.asked.length, 1, 'the live check ran as before');
    assert.equal(amber(lines, 'aws-allow-list').length, 1);
  });
});
