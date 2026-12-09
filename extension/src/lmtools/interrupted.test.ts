// An interrupted jobsAnswerGate / jobsHandoffContext call. The answer may have taken effect although the chat never saw the reply, so the
// NEXT call says whether it did, from the gate registry's recent answers; and the pipeline does not start in the background while a chat is following the handoff.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setGateRegistry } from '../devagent/pipeline/gateHub.js';
import { GateRegistry, recentAnswersSection } from '../devagent/pipeline/gates.js';
import { dispatchInChat, JobClaims, type DispatchDeps, type JobRequest } from '../handoff/dispatch.js';
import { invokeGuarded, LM_TOOLS, type LmToolDeps } from './core.js';

const answerGate = LM_TOOLS.find((t) => t.name === 'jobs_answerGate')!;
const startPipeline = LM_TOOLS.find((t) => t.name === 'jobs_startPipeline')!;

const ASK = { runId: 'run-ABC-1-x', key: 'ABC-1', step: 'push' as const, title: 'J.O.B.S: push?', message: 'm', repos: [{ repo: 'api', files: ['a'] }] };

function deps(registry: GateRegistry, extra: Partial<LmToolDeps> = {}): LmToolDeps {
  return {
    sidecar: {
      async request<T>(method: string): Promise<T> {
        if (method === 'control/status') return { stopped: false } as T;
        if (method === 'mode/get') return { mode: 'dev' } as T;
        throw new Error(`unscripted ${method}`);
      },
    },
    degraded: () => ({ refusalFor: () => undefined }),
    storagePath: '/s',
    workspaceRoot: () => '/w',
    reviewDraft: async () => ({ kind: 'error', message: 'x' }),
    inboxRefresh: async () => {
      throw new Error('no');
    },
    gates: registry,
    trace: () => undefined,
    ...extra,
  };
}

test('the registry keeps the recent answers: the gate, the ticket, how it was answered and when; newest first, per ticket', { timeout: 20_000 }, () => {
  let t = 1_000;
  const reg = new GateRegistry(() => t);
  const a = reg.register(ASK);
  const b = reg.register({ ...ASK, key: 'ABC-2', runId: 'run-ABC-2-x' });
  t = 2_000;
  assert.equal(reg.answer('run-ABC-1-x', a.gate.gateId, { action: 'approve' }, 'the chat').ok, true);
  t = 3_000;
  assert.equal(reg.answer('run-ABC-2-x', b.gate.gateId, { action: 'decline' }, 'the cockpit').ok, true);
  const all = reg.recentAnswers();
  assert.deepEqual(all.map((r) => r.gateId), [b.gate.gateId, a.gate.gateId]);
  const one = reg.recentAnswers('abc-1');
  assert.equal(one.length, 1);
  assert.equal(one[0]!.gateId, a.gate.gateId);
  assert.equal(one[0]!.at, 2_000);
  assert.match(one[0]!.how, /approve.*the chat/i);
  assert.equal(reg.pending().length, 0);
});

test('recentAnswersSection: names the gate and says it TOOK EFFECT, within the window only; empty when there is nothing recent', { timeout: 20_000 }, () => {
  const t = 10_000;
  const reg = new GateRegistry(() => t);
  const g = reg.register(ASK);
  reg.answer('run-ABC-1-x', g.gate.gateId, { action: 'approve' }, 'the chat');
  const text = recentAnswersSection(reg.recentAnswers('ABC-1'), 40_000);
  assert.match(text, new RegExp(`${g.gate.gateId}`));
  assert.match(text, /took effect/i);
  assert.match(text, /30 s ago/);
  assert.equal(recentAnswersSection(reg.recentAnswers('ABC-1'), 10_000 + 11 * 60_000), '', 'older than ten minutes: nothing');
  assert.equal(recentAnswersSection([], 40_000), '');
});

test('jobsAnswerGate after an interrupted call: the retry is told the first answer TOOK EFFECT, nothing is done twice', { timeout: 20_000 }, async () => {
  const reg = new GateRegistry();
  setGateRegistry(reg);
  const g = reg.register(ASK);
  const input = { runId: 'run-ABC-1-x', gateId: g.gate.gateId, action: 'approve' };
  // the first call answered, then the chat interrupted before it saw the reply
  assert.equal(reg.answer('run-ABC-1-x', g.gate.gateId, { action: 'approve' }, 'the chat').ok, true);
  const out = await invokeGuarded(answerGate, input, deps(reg));
  assert.match(out, /already answered/i);
  assert.match(out, /took effect/i, out);
  assert.match(out, /nothing (was )?(changed|done twice)/i);
});

test('jobsStartPipeline (the next call after an interrupted answer) leads with the recent answers of that ticket', { timeout: 20_000 }, async () => {
  const reg = new GateRegistry();
  setGateRegistry(reg);
  const g = reg.register(ASK);
  reg.answer('run-ABC-1-x', g.gate.gateId, { action: 'approve' }, 'the chat');
  const d = deps(reg, { startPipeline: async () => 'started', pipelineLive: () => true, followPipeline: async () => 'J.O.B.S is still working on ABC-1.' });
  const out = await invokeGuarded(startPipeline, { ticketKey: 'ABC-1' }, d);
  assert.match(out, /took effect/i, out);
  assert.match(out, /still working on ABC-1/);
});

// ---- the watchdog does not start the pipeline in the background while a chat follows the handoff ------------------------

function rig(clock: { now: () => number }) {
  const claims = new JobClaims();
  const direct: JobRequest[] = [];
  const waits: Array<() => void> = [];
  const d: DispatchDeps = {
    claims,
    inChat: () => true,
    handoff: async (_r, key) => `h-${key}`,
    focus: async () => false,
    open: async (req) => ({ ok: true, title: `${req.role}-${req.key}`, query: req.query ?? '', naming: 'rename', mode: 'agent' }),
    submit: async () => undefined,
    direct: async (req) => void direct.push(req),
    claimMs: () => 60_000,
    wait: () => new Promise<void>((r) => waits.push(r)),
    now: clock.now,
    report: () => undefined,
    trace: () => undefined,
  };
  const tick = async (): Promise<void> => {
    const w = waits.splice(0);
    w.forEach((r) => r());
    for (let i = 0; i < 5; i++) await new Promise((res) => setImmediate(res));
  };
  return { d, claims, direct, tick };
}

test('FOLLOWING: a chat that reads the handoff (jobsHandoffContext) is following it: the watchdog waits instead of starting the pipeline in the background', { timeout: 20_000 }, async () => {
  let now = 1_000;
  const r = rig({ now: () => now });
  const START: JobRequest = { kind: 'start', key: 'ABC-3' };
  const out = await dispatchInChat(r.d, START);
  now = 50_000;
  r.claims.noteFollow('ABC-3', now); // the chat called jobsHandoffContext
  await r.tick(); // the claim window ends
  assert.equal(r.direct.length, 0, 'followed: not started in the background');
  now = 100_000; // it was followed 50 s ago: still within the window
  await r.tick();
  assert.equal(r.direct.length, 0);
  now = 200_000; // nobody has followed for longer than the window
  await r.tick();
  assert.equal(await out.watch, 'fallback');
  assert.deepEqual(r.direct, [START], 'once the chat stops following, the fallback runs as before');
});

test('FOLLOWING: a chat that never read the handoff still falls back at the end of the window (the old behaviour)', { timeout: 20_000 }, async () => {
  const r = rig({ now: () => 1_000 });
  const START: JobRequest = { kind: 'start', key: 'ABC-4' };
  const out = await dispatchInChat(r.d, START);
  await r.tick();
  assert.equal(await out.watch, 'fallback');
  assert.deepEqual(r.direct, [START]);
});

test('FOLLOWING: following ticket A does not hold the fallback of ticket B', { timeout: 20_000 }, () => {
  const c = new JobClaims();
  c.noteFollow('ABC-1', 5_000);
  assert.equal(c.followedWithin('ABC-1', 6_000, 60_000), true);
  assert.equal(c.followedWithin('ABC-2', 6_000, 60_000), false);
  assert.equal(c.followedWithin('abc-1', 70_000, 60_000), false, 'outside the window (and case-insensitive key)');
});
