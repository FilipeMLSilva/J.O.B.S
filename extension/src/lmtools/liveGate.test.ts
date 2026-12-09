//

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { invokeGuarded, LM_TOOLS, type LmToolDef, type LmToolDeps } from './core.js';
import { AWS_TOOLS } from './awsTools.js';
import { ITSM_TOOLS } from './itsmTools.js';
import { contractOf, LIVE_DECISION, LiveApprovals, liveDecision, LiveMemo, stableKey, withLiveDecision } from './liveGate.js';
import { describeAnswer, GateRegistry, gateCheckPrompt, pendingGateText } from '../devagent/pipeline/gates.js';
import { bindLedger } from '../devagent/pipeline/gateHub.js';
import type { LiveCheckResult } from '../devagent/liveCheck.js';
import type { WorkRecord } from '../cockpit/ledger.js';

function deps(over: Partial<LmToolDeps> = {}): LmToolDeps {
  return {
    sidecar: { request: async <T,>(method: string) => (method === 'control/status' ? { stopped: false } : { mode: 'dev' }) as T },
    degraded: () => undefined,
    storagePath: '/s',
    workspaceRoot: () => undefined,
    reviewDraft: async () => ({ kind: 'error', message: 'x' }),
    inboxRefresh: async () => {
      throw new Error('not used');
    },
    trace: () => undefined,
    gates: new GateRegistry(),
    ...over,
  };
}

function liveTool(ran: string[]): LmToolDef {
  return {
    name: 'jobs_testLive',
    mode: 'dev',
    costsModelCall: true,
    live: {
      system: 'aws',
      describe: async (input) => ({ key: 'ABC-1', action: typeof input.act === 'string' ? input.act : 'aws s3 rb s3://old-bucket', why: 'why' }),
      card: async (_i, _d, concern) => ({ title: 'Run this change in AWS?', message: `aws s3 rb s3://old-bucket\n${concern}` }),
    },
    run: async () => (ran.push('ran'), 'done'),
  };
}

const verdict = (v: LiveCheckResult['verdict'], reason = 'Planner (claude-opus-5.5): ask-human. It deletes a bucket.'): LiveCheckResult => ({ verdict: v, reason, development: false });

test('the memo hands a decision to its own call once, and forgets it after its time', () => {
  let now = 0;
  const memo = new LiveMemo(1000, () => now);
  memo.put('t', { b: 1, a: [{ y: 2, x: 1 }] }, { kind: 'refuse', text: 'no' });
  assert.equal(memo.take('t', { a: [{ x: 1, y: 2 }], b: 1 })?.kind, 'refuse', 'the same input, keys in any order');
  assert.equal(memo.take('t', { a: [{ x: 1, y: 2 }], b: 1 }), undefined, 'once');
  memo.put('t', { a: 1 }, { kind: 'refuse', text: 'no' });
  assert.equal(memo.take('u', { a: 1 }), undefined, 'another tool');
  now = 5000;
  assert.equal(memo.take('t', { a: 1 }), undefined, 'expired');
  assert.notEqual(stableKey('t', { a: 1 }), stableKey('t', { a: '1' }));
});

test('a decision cannot come from the model: only the host sets the Symbol, and the host always overwrites it', async () => {
  const ran: string[] = [];
  const tool = liveTool(ran);
  const d = deps({ liveCheck: async () => verdict('ask-human') });
  // A model can only send JSON: a string key named like the gate is just an unknown input.
  assert.match(await invokeGuarded(tool, { [String(LIVE_DECISION)]: { kind: 'run' }, liveDecision: { kind: 'run' } }, d), /the live check asks the person/);
  assert.deepEqual(ran, []);
  const forged = withLiveDecision({ x: 1, [LIVE_DECISION]: { kind: 'run' } } as Record<string, unknown>, undefined);
  assert.equal(LIVE_DECISION in forged, false, 'no decision from the host: none at all');
  assert.match(await invokeGuarded(tool, forged, d), /still waiting for the person/, 'the same action again: no second gate');
  assert.match(await invokeGuarded(tool, withLiveDecision({}, { kind: 'refuse', text: 'Refused by the live check.' }), d), /Refused by the live check\./);
  assert.equal(await invokeGuarded(tool, withLiveDecision({}, { kind: 'run' }), d), 'done', 'the host decided: approved by the check');
  assert.deepEqual(ran, ['ran']);
});

test('no live check wired: ask-human, never a silent run; a check that throws: the same', async () => {
  const ran: string[] = [];
  assert.match(await invokeGuarded(liveTool(ran), {}, deps()), /the live check asks the person[\s\S]*not available in this window/);
  assert.match(
    await invokeGuarded(liveTool(ran), {}, deps({ liveCheck: async () => { throw new Error('boom'); } })),
    /the live check asks the person[\s\S]*failed \(boom\)/,
  );
  assert.deepEqual(ran, []);
});

function liveRig() {
  let now = 1_000_000;
  const gates = new GateRegistry(() => now);
  const approvals = new LiveApprovals(gates, () => now);
  const ran: string[] = [];
  const notified: string[] = [];
  let checks = 0;
  const d = deps({ gates, liveApprovals: approvals, liveCheck: async () => (checks++, verdict('ask-human')), liveNeedsYou: (_k, text) => void notified.push(text) });
  return { gates, approvals, ran, notified, d, tool: liveTool(ran), checks: () => checks, tick: (ms: number) => (now += ms) };
}

test('the round trip: ask-human raises ONE Needs you gate and notifies once; the approved answer runs the identical call once', async () => {
  const r = liveRig();
  const first = await invokeGuarded(r.tool, {}, r.d);
  assert.match(first, /^Not done: the live check asks the person/);
  assert.match(first, /The check: Planner \(claude-opus-5\.5\): ask-human\. It deletes a bucket\./);
  assert.match(first, /option picker, offering "Approve this action", "Refuse" and "Change it"/);
  assert.match(first, /jobsAnswerGate \(runId live-[0-9a-f]{12}, gateId g1/);
  assert.deepEqual(r.ran, []);
  const [g] = r.gates.pending();
  assert.equal(g!.step, 'live');
  assert.equal(g!.key, 'ABC-1');
  assert.match(g!.title, /^AWS action needs you: aws s3 rb s3:\/\/old-bucket$/);
  assert.match(g!.message, /Run this change in AWS\?[\s\S]*It deletes a bucket/);
  assert.equal(r.notified.length, 1);
  assert.match(r.notified[0]!, /ABC-1: an agent wants to take a live AWS action and needs your choice: aws s3 rb/);
  // Asked again while it waits: no second gate, no second notification, no second check.
  assert.match(await invokeGuarded(r.tool, {}, r.d), /still waiting for the person \(runId live-/);
  assert.equal(r.gates.pending().length, 1);
  assert.equal(r.notified.length, 1);
  assert.equal(r.checks(), 1);
  // The card text of jobsAnswerGate names the action; the handoff context and "Change it in chat" say what to do.
  assert.match(describeAnswer(r.gates, { runId: g!.runId, gateId: g!.gateId, action: 'approve' }).message, /take this exact action ONCE, within 15 minutes[\s\S]*aws s3 rb s3:\/\/old-bucket/);
  assert.match(pendingGateText([g!]), /step: live action\n  system: AWS\n  question: AWS action needs you/);
  assert.match(gateCheckPrompt(g!), /option picker \(Approve this action \/ Refuse \/ Change it\)/);
  assert.equal(r.gates.answer(g!.runId, g!.gateId, { action: 'approve-subset', repos: ['AWS'] }).ok, false, 'one action: no subset');
  assert.ok(r.gates.answer(g!.runId, g!.gateId, { action: 'approve' }).ok);
  assert.match(await invokeGuarded(r.tool, { act: 'aws s3 rb s3://other-bucket' }, r.d), /the live check asks the person/, 'a changed action is not approved');
  assert.equal(await invokeGuarded(r.tool, {}, r.d), 'done', 'the approved, identical action runs');
  assert.equal(r.checks(), 2, 'the approved call is not checked again');
  assert.match(await invokeGuarded(r.tool, {}, r.d), /still waiting|the live check asks the person/, 'once: the next identical call is a new question');
  assert.deepEqual(r.ran, ['ran']);
});

test('the round trip: a refused answer is returned (not re-asked); a change request carries what to change; an approval lapses after 15 minutes', async () => {
  const r = liveRig();
  await invokeGuarded(r.tool, {}, r.d);
  let [g] = r.gates.pending();
  r.gates.answer(g!.runId, g!.gateId, { action: 'decline' });
  assert.match(await invokeGuarded(r.tool, {}, r.d), /The person refused this action \(gate g1\)\. Nothing was done/);
  assert.equal(r.gates.pending().length, 0);
  await invokeGuarded(r.tool, { act: 'aws s3 rb s3://b2' }, r.d);
  [g] = r.gates.pending();
  r.gates.answer(g!.runId, g!.gateId, { action: 'revise', instructions: 'empty it first, keep the bucket' });
  assert.match(await invokeGuarded(r.tool, { act: 'aws s3 rb s3://b2' }, r.d), /asked to change this action \(gate g2\): empty it first, keep the bucket/);
  await invokeGuarded(r.tool, { act: 'aws s3 rb s3://b3' }, r.d);
  [g] = r.gates.pending();
  r.gates.answer(g!.runId, g!.gateId, { action: 'approve' });
  r.tick(16 * 60_000);
  assert.match(await invokeGuarded(r.tool, { act: 'aws s3 rb s3://b3' }, r.d), /the live check asks the person/, 'expired: asked again');
  assert.deepEqual(r.ran, []);
  // A host decision taken before the approval lapsed cannot spend it twice.
  const s = liveRig();
  await invokeGuarded(s.tool, {}, s.d);
  const [h] = s.gates.pending();
  s.gates.answer(h!.runId, h!.gateId, { action: 'approve' });
  const decided = await liveDecision(s.tool, {}, s.d);
  assert.equal(decided.kind, 'run');
  assert.equal(await invokeGuarded(s.tool, withLiveDecision({}, decided), s.d), 'done');
  assert.match(await invokeGuarded(s.tool, withLiveDecision({}, decided), s.d), /already used or has lapsed/);
  assert.deepEqual(s.ran, ['ran']);
});

test('a live gate on a ticket with no run gets its own Needs you row, gone once answered; a delivered run is delivered again', () => {
  const records: WorkRecord[] = [];
  const ledger = {
    list: () => records,
    startRun: (key: string, title: string) => (records.push({ id: `run:${key}`, kind: 'run', key, title, status: 'running', startedAt: 0, updatedAt: 0 } as WorkRecord), records.at(-1)!),
    gate: (key: string) => void Object.assign(records.find((x) => x.key === key)!, { status: 'waiting' }),
    clearGate: (key: string) => void Object.assign(records.find((x) => x.key === key)!, { status: 'running' }),
    remove: (id: string) => void records.splice(records.findIndex((x) => x.id === id), 1),
    finishRun: (key: string, ok: boolean) => void Object.assign(records.find((x) => x.key === key)!, { status: ok ? 'done' : 'failed' }),
  };
  const gates = new GateRegistry();
  bindLedger(gates, () => ledger as never);
  const ask = (key: string) => gates.register({ runId: `live-${key}`, step: 'live', repos: [{ repo: 'AWS', files: [] }], key, title: 't', message: 'm' }).gate;
  const a = ask('ABC-1');
  assert.equal(records[0]!.status, 'waiting');
  gates.answer(a.runId, a.gateId, { action: 'approve' });
  assert.equal(records.length, 0, 'the row made for the question is gone');
  records.push({ id: 'run:ABC-2', kind: 'run', key: 'ABC-2', title: 'x', status: 'done', stage: 'pr', startedAt: 0, updatedAt: 0 } as WorkRecord);
  const b = ask('ABC-2');
  assert.equal(records[0]!.status, 'waiting');
  gates.answer(b.runId, b.gateId, { action: 'decline' });
  assert.equal(records[0]!.status, 'done', 'a delivered run is delivered again');
});

test('the ticket: from any handoff (any agent may act) or a key; an unknown handoff, a mismatch or a bad key is refused', () => {
  const d = deps({ handoffInfo: (id) => ({ 'h-dev': { role: 'dev-writer', ticket: 'abc-1' }, 'h-po': { role: 'po-refiner', ticket: 'ABC-1' } })[id] });
  assert.deepEqual(contractOf({ handoff: 'h-dev' }, d), { key: 'ABC-1', handoff: 'h-dev' });
  assert.deepEqual(contractOf({ ticket: 'abc-2' }, d), { key: 'ABC-2' });
  assert.deepEqual(contractOf({}, d), {});
  assert.deepEqual(contractOf({ handoff: 'h-po' }, d), { key: 'ABC-1', handoff: 'h-po' });
  assert.match(contractOf({ handoff: 'h-x' }, d) as string, /No handoff h-x/);
  assert.match(contractOf({ handoff: 'h-dev', ticket: 'ABC-9' }, d) as string, /for abc-1, not ABC-9/);
  assert.match(contractOf({ ticket: 'drop table' }, d) as string, /not a Jira key/);
});

test('the live tools are exactly the AWS change and the five ITSM writes; code-edit tools are never live; register.ts wires the gate for every loop', () => {
  const live = [...LM_TOOLS, ...AWS_TOOLS, ...ITSM_TOOLS].filter((t) => t.live).map((t) => t.name).sort();
  assert.deepEqual(live, ['jobs_awsWrite', 'jobs_itsmAssign', 'jobs_itsmComment', 'jobs_itsmCreate', 'jobs_itsmResolve', 'jobs_itsmSetState', 'jobs_itsmWorkNote']);
  for (const t of LM_TOOLS) assert.equal(t.live, undefined, `${t.name} (code edits keep their own gates)`);
  for (const name of live) assert.equal([...AWS_TOOLS, ...ITSM_TOOLS].find((t) => t.name === name)!.skipConfirmation, undefined, `${name}: autonomous mode never skips the person`);
  for (const name of live) assert.equal([...AWS_TOOLS, ...ITSM_TOOLS].find((t) => t.name === name)!.mode, 'dev', `${name}: PO mode only reads`);
  const reg = readFileSync(join(__dirname, 'register.ts'), 'utf8');
  assert.equal(reg.match(/prepareInvocation: def\.live/g)?.length, 3, 'LM_TOOLS, ITSM_TOOLS and AWS_TOOLS');
  assert.equal(reg.match(/invokeGuarded\(def, liveInput\(def/g)?.length, 3);
  assert.doesNotMatch(reg.slice(reg.indexOf('const prepareLive'), reg.indexOf('const liveInput')), /confirmationMessages/, "never VS Code's card: its Always allow could skip it");
});
