// The runner. `call` (one request, validated answer, hardlines on the findings), `session` (a read-only tool loop whose tools come only from the
// contract's capabilities, with limits and a kill switch), and the action record (one JSONL line per call and per tool call, secrets out, totals hand-worked).
// A SCRIPTED model port stands in for the model everywhere: no real model is ever called.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { CATALOGUE } from '../contract/catalogue.js';
import { jsonSchema } from '../contract/schema.js';
import { WRITE_CAPABILITIES, type ActionContract, type Capability, type Finding, type SlotId } from '../contract/types.js';
import { hardlines } from '../hardlines/index.js';
import { renderPrompt, runCall, type CallPorts } from './call.js';
import { ActionRecorder, MemoryRecordFile, nodeRecordFile, type ActionLine } from './record.js';
import { runSession, sessionContractProblem, type SessionModelPort, type SessionPorts, type SessionTurn } from './session.js';

const T = { timeout: 30_000 };

afterEach(() => hardlines.reset());

interface Verdict {
  ok: boolean;
  note: string;
}
const verdictSchema = jsonSchema<Verdict>((v) => {
  const o = v as { ok?: unknown; note?: unknown };
  if (!o || typeof o.ok !== 'boolean' || typeof o.note !== 'string') return 'the answer needs "ok" (true/false) and "note" (text)';
  return { ok: o.ok, note: o.note };
}, { type: 'object', properties: { ok: { type: 'boolean' }, note: { type: 'string' } }, required: ['ok', 'note'] });

function contract(over: Partial<ActionContract<string, Verdict>> = {}): ActionContract<string, Verdict> {
  return {
    id: 'review' as SlotId,
    version: 1,
    kind: 'call',
    inputs: (s) => `INPUT:${s}`,
    capabilities: [],
    output: verdictSchema,
    verify: () => [],
    gates: [],
    writes: [],
    limits: { maxTurns: 6, maxToolCalls: 10, maxTokens: 10_000, wallMs: 60_000 },
    recommendedModel: 'plan',
    ...over,
  };
}

const session = (caps: Capability[], over: Partial<ActionContract<string, Verdict>> = {}): ActionContract<string, Verdict> => contract({ kind: 'session', capabilities: caps, ...over });

function recorder(): { rec: ActionRecorder; file: MemoryRecordFile; lines: () => ActionLine[] } {
  const file = new MemoryRecordFile();
  const rec = new ActionRecorder(file, 'store/run-1', 'run-1', 'review', () => new Date('2026-11-20T10:00:00Z'));
  return { rec, file, lines: () => (file.files.get(rec.path) ?? []).map((l) => JSON.parse(l) as ActionLine) };
}

// ---- call -------------------------------------------------------------------------------------------------------------------------------------------------

function callPorts(answers: string[], over: Partial<CallPorts> = {}): { ports: CallPorts; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    ports: {
      ask: async (p) => {
        asked.push(p);
        return { text: answers.shift() ?? '', model: 'scripted-1' };
      },
      scan: async () => false,
      ...over,
    },
  };
}

test('call: the agent file is rendered as the instructions, the answer is parsed and the record has one line', T, async () => {
  const { rec, lines } = recorder();
  const { ports, asked } = callPorts(['```json\n{"ok":true,"note":"fine"}\n```']);
  const r = await runCall(contract(), 'x', { ...ports, record: rec }, { runId: 'run-1' }, { instructions: 'You are the reviewer.' });
  assert.ok(r.ok);
  assert.deepEqual(r.ok && r.value, { ok: true, note: 'fine' });
  assert.equal(asked[0], 'You are the reviewer.\n\nINPUT:x');
  assert.equal(lines().length, 1);
  assert.equal(lines()[0]!.outcome, 'ok');
});

test('call: with no instructions the prompt is exactly the contract input builder text', T, () => {
  assert.equal(renderPrompt(contract() as never, 'x' as never), 'INPUT:x');
});

test('call: a malformed answer is refused, never partly used', T, async () => {
  for (const bad of ['not json at all', '{"ok":true}', '{"ok":"yes","note":"n"}', '']) {
    const { rec, lines } = recorder();
    const r = await runCall(contract(), 'x', { ...callPorts([bad]).ports, record: rec }, { runId: 'run-1' });
    assert.equal(r.ok, false, bad);
    assert.equal(!r.ok && r.kind, 'malformed');
    assert.equal(lines()[0]!.outcome, 'malformed');
  }
});

test('call: a finding is REFUSED in Enforce; in Warn it is an amber line and a count and the answer stands', T, async () => {
  const finding: Finding = { check: 'missing-imports', text: 'an import is missing' };
  const c = contract({ verify: () => [finding] });
  const refused = await runCall(c, 'x', callPorts(['{"ok":true,"note":"n"}']).ports, { runId: 'r' });
  assert.equal(refused.ok, false);
  assert.equal(!refused.ok && refused.kind, 'refused');
  assert.deepEqual(!refused.ok && refused.findings, [finding]);

  const traces: string[] = [];
  hardlines.configure({ warn: () => ['missing-imports'], trace: (l) => traces.push(l) });
  const { rec, lines } = recorder();
  const warned = await runCall(c, 'x', { ...callPorts(['{"ok":true,"note":"n"}']).ports, record: rec }, { runId: 'r' });
  assert.ok(warned.ok);
  assert.deepEqual(warned.ok && warned.warned, [finding]);
  assert.equal(traces.filter((t) => t.includes('AMBER') && t.includes('missing-imports')).length, 1);
  assert.equal(hardlines.warnCounts().get('missing-imports'), 1);
  assert.equal(lines()[0]!.outcome, 'warned');
});

test('call: a FLOOR finding is refused even when its id is in the Warn list', T, async () => {
  hardlines.configure({ warn: () => ['kill-switch', 'secrets-stay-local'], trace: () => undefined });
  const r = await runCall(contract({ verify: () => [{ check: 'secrets-stay-local', text: 'a secret' }] }), 'x', callPorts(['{"ok":true,"note":"n"}']).ports, { runId: 'r' });
  assert.equal(!r.ok && r.kind, 'refused');
});

test('call: a probable secret or the kill switch stops it BEFORE the model is asked', T, async () => {
  const a = callPorts(['{"ok":true,"note":"n"}'], { scan: async () => true });
  const secret = await runCall(contract(), 'x', a.ports, { runId: 'r' });
  assert.equal(!secret.ok && secret.kind, 'secret');
  assert.equal(a.asked.length, 0);
  const b = callPorts(['{"ok":true,"note":"n"}'], { killed: () => 'the kill switch is engaged' });
  const killed = await runCall(contract(), 'x', b.ports, { runId: 'r' });
  assert.equal(!killed.ok && killed.kind, 'killed');
  assert.equal(b.asked.length, 0);
});

test('call: a failing model is a refusal with its own words; it never throws', T, async () => {
  const r = await runCall(contract(), 'x', { ask: async () => { throw new Error('model gone'); }, scan: async () => false }, { runId: 'r' });
  assert.deepEqual(r.ok ? undefined : [r.kind, r.reason], ['ask-failed', 'model gone']);
});

// ---- session ----------------------------------------------------------------------------------------------------------------------------------------------

/** A scripted model: each `send` answers with the next scripted turn, and remembers the tools it was offered. */
function scripted(turns: SessionTurn[]): { model: SessionModelPort; offered: string[][]; sends: () => number } {
  const offered: string[][] = [];
  let n = 0;
  return {
    offered,
    sends: () => n,
    model: {
      async send(req) {
        offered.push(req.tools.map((t) => t.name));
        n += 1;
        return turns.shift() ?? { toolCalls: [] };
      },
    },
  };
}

const call = (name: string, input: unknown = {}, callId = `c-${name}`): SessionTurn => ({ toolCalls: [{ callId, name, input }], tokensIn: 10, tokensOut: 5 });

function sessionPorts(model: SessionModelPort, invoked: string[] = [], over: Partial<SessionPorts> = {}): SessionPorts {
  return { model, tools: { invoke: async (name) => { invoked.push(name); return `result of ${name}`; } }, scan: async () => false, ...over };
}

test('session: the model is offered ONLY the tools of the contract capabilities (an empty grant: only submit)', T, async () => {
  const s = scripted([call('jobs_submit', { ok: true, note: 'n' })]);
  const r = await runSession(session([]), 'x', 'inst', sessionPorts(s.model), { runId: 'r' });
  assert.deepEqual(s.offered[0], ['jobs_submit']);
  assert.equal(r.outcome, 'submitted');

  const s2 = scripted([call('jobs_submit', { ok: true, note: 'n' })]);
  await runSession(session(['aws.read']), 'x', 'inst', sessionPorts(s2.model), { runId: 'r' });
  assert.deepEqual(s2.offered[0], ['jobs_awsLogs', 'jobs_awsRun', 'jobs_awsWhoAmI', 'jobs_submit']);
});

test('session: a call outside the grant is refused and recorded, never run, and the loop continues to the submission', T, async () => {
  const { rec, lines } = recorder();
  const invoked: string[] = [];
  const s = scripted([call('jobs_awsWrite', { cmd: 'x' }), call('jobs_awsRun', { cmd: 'sts' }), call('jobs_submit', { ok: true, note: 'done' })]);
  const r = await runSession(session(['aws.read']), 'x', 'inst', sessionPorts(s.model, invoked, { record: rec }), { runId: 'run-1' });
  assert.equal(r.outcome, 'submitted');
  assert.deepEqual(r.value, { ok: true, note: 'done' });
  assert.deepEqual(r.refusedCalls, [{ name: 'jobs_awsWrite' }]);
  assert.deepEqual(invoked, ['jobs_awsRun'], 'the refused tool was never run');
  const refused = lines().filter((l) => l.tool === 'jobs_awsWrite');
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.outcome, 'refused');
});

test('session: jobs_submit validates against the contract output; an invalid submission is refused and the model may submit again', T, async () => {
  const s = scripted([call('jobs_submit', { ok: 'yes' }), call('jobs_submit', { ok: false, note: 'second try' })]);
  const r = await runSession(session([]), 'x', 'inst', sessionPorts(s.model), { runId: 'r' });
  assert.equal(r.outcome, 'submitted');
  assert.deepEqual(r.value, { ok: false, note: 'second try' });
  assert.equal(r.turns, 2);
});

test('session: the submission goes through verify and hardlines.check like a call (Enforce refuses, floor always)', T, async () => {
  const c = session([], { verify: () => [{ check: 'missing-imports', text: 'x' }] });
  const s = scripted([call('jobs_submit', { ok: true, note: 'n' }), { toolCalls: [] }, { toolCalls: [] }]);
  const r = await runSession({ ...c, limits: { ...c.limits, maxTurns: 3 } }, 'x', 'inst', sessionPorts(s.model), { runId: 'r' });
  assert.equal(r.ok, false);
  assert.equal(r.outcome, 'stopped: maxTurns');
  hardlines.configure({ warn: () => ['missing-imports'], trace: () => undefined });
  const s2 = scripted([call('jobs_submit', { ok: true, note: 'n' })]);
  const w = await runSession(c, 'x', 'inst', sessionPorts(s2.model), { runId: 'r' });
  assert.equal(w.outcome, 'submitted');
  assert.equal(w.warned.length, 1);
});

test('session: each limit ends it with "stopped: <limit>", never as a pass', T, async () => {
  const limits = { maxTurns: 100, maxToolCalls: 100, maxTokens: 1_000_000, wallMs: 1_000_000 };
  const never = (): SessionTurn[] => Array.from({ length: 50 }, () => call('jobs_readTicket'));
  const run = (lim: Partial<typeof limits>, ports: Partial<SessionPorts> = {}): ReturnType<typeof runSession<string, Verdict>> =>
    runSession(session(['read.ticket'], { limits: { ...limits, ...lim } }), 'x', 'inst', sessionPorts(scripted(never()).model, [], ports), { runId: 'r' });
  const a = await run({ maxTurns: 3 });
  assert.deepEqual([a.ok, a.outcome, a.turns], [false, 'stopped: maxTurns', 3]);
  const b = await run({ maxToolCalls: 2 });
  assert.deepEqual([b.ok, b.outcome, b.toolCalls], [false, 'stopped: maxToolCalls', 2]);
  const c = await run({ maxTokens: 30 }); // each turn is 10 + 5 tokens
  assert.deepEqual([c.ok, c.outcome, c.turns], [false, 'stopped: maxTokens', 2]);
  let t = 0;
  const d = await run({ wallMs: 500 }, { now: () => (t += 200) });
  assert.deepEqual([d.ok, d.outcome], [false, 'stopped: wallMs']);
});

test('session: the kill switch stops a running session at the next turn', T, async () => {
  let killed: string | undefined;
  const s = scripted([call('jobs_readTicket'), call('jobs_readTicket'), call('jobs_readTicket')]);
  const ports = sessionPorts(s.model, [], { killed: () => killed });
  const inner = ports.tools;
  ports.tools = { invoke: async (n, i) => { killed = 'the kill switch is engaged'; return inner.invoke(n, i); } };
  const r = await runSession(session(['read.ticket']), 'x', 'inst', ports, { runId: 'r' });
  assert.equal(r.outcome, 'stopped: kill switch');
  assert.equal(r.turns, 1);
  assert.equal(s.sends(), 1);
});

test('session: no session contract may hold a write capability or edit.worktree (refused before anything is sent)', T, async () => {
  for (const cap of WRITE_CAPABILITIES) {
    const s = scripted([call('jobs_submit', { ok: true, note: 'n' })]);
    const r = await runSession(session([cap]), 'x', 'inst', sessionPorts(s.model), { runId: 'r' });
    assert.deepEqual([r.ok, r.outcome, s.sends()], [false, 'refused', 0], cap);
    assert.match(r.reason ?? '', /write capability/);
  }
  assert.ok(WRITE_CAPABILITIES.includes('edit.worktree'));
  assert.match(sessionContractProblem(session(['read.ticket', 'edit.worktree'])) ?? '', /edit.worktree/);
  assert.match(sessionContractProblem(session(['git.push' as Capability])) ?? '', /not a capability/);
  assert.match(sessionContractProblem(contract()) ?? '', /not a session/);
  assert.equal(sessionContractProblem(session(['read.worktree', 'search.worktree', 'callgraph', 'read.ticket', 'aws.read'])), undefined);
});

test('session: a probable secret stops the prompt; a tool result with one is withheld from the model', T, async () => {
  const s = scripted([call('jobs_submit', { ok: true, note: 'n' })]);
  const stopped = await runSession(session([]), 'x', 'inst', sessionPorts(s.model, [], { scan: async () => true }), { runId: 'r' });
  assert.deepEqual([stopped.outcome, s.sends()], ['refused', 0]);

  const seen: string[] = [];
  const model: SessionModelPort = {
    async send(req) {
      seen.push(req.transcript.map((t) => t.text).join('|'));
      return seen.length === 1 ? call('jobs_readTicket') : call('jobs_submit', { ok: true, note: 'n' });
    },
  };
  await runSession(session(['read.ticket']), 'x', 'inst', { model, tools: { invoke: async () => 'password=hunter2' }, scan: async (t) => t.includes('hunter2') }, { runId: 'r' });
  assert.ok(!seen[1]!.includes('hunter2'));
  assert.ok(seen[1]!.includes('withheld'));
});

// ---- action record (M5) -----------------------------------------------------------------------------------------------------------------------------------

test('record: every field is present, a fake token never appears, and the totals match a hand count', T, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-b4-record-'));
  const rec = new ActionRecorder(nodeRecordFile, dir, 'run-7', 'review', () => new Date('2026-11-20T10:00:00Z'));
  const fake = `ghp_${'a1B2c3D4e5F6g7H8i9J0'.repeat(2)}`;
  // 3 turns, tokens (in/out): 10/5, 10/5, 10/5, plus a tool call that returns a token and a submit
  const s = scripted([call('jobs_readFile', { path: 'src/a.ts' }, 'c1'), call('jobs_readFile', { path: 'src/b.ts' }, 'c2'), call('jobs_submit', { ok: true, note: 'n' }, 'c3')]);
  const ports = sessionPorts(s.model, [], { record: rec });
  ports.tools = { invoke: async () => `token is ${fake} ok` };
  const r = await runSession(session(['read.worktree']), 'x', 'inst', ports, { runId: 'run-7' });
  assert.equal(r.outcome, 'submitted');
  const raw = readFileSync(join(dir, 'actions.jsonl'), 'utf8');
  assert.ok(!raw.includes(fake), 'the fake token is not in the record');
  assert.ok(raw.includes('<token>'));
  const lines = raw.trim().split('\n').map((l) => JSON.parse(l) as ActionLine);
  // independent count: 3 turn lines + 2 readFile lines + 1 submit line = 6
  assert.equal(lines.length, 6);
  for (const l of lines) {
    assert.equal(l.runId, 'run-7');
    assert.equal(l.slot, 'review');
    assert.equal(l.action, 'review');
    assert.match(l.inputsHash, /^[0-9a-f]{16}$/);
    assert.equal(l.t, '2026-11-20T10:00:00.000Z');
    assert.equal(typeof l.result, 'string');
    assert.ok(l.result.length <= 240);
    assert.ok(['ok', 'submitted'].includes(l.outcome));
  }
  const reads = lines.filter((l) => l.tool === 'jobs_readFile');
  assert.deepEqual(reads.map((l) => l.file), ['src/a.ts', 'src/b.ts']);
  assert.equal(lines.filter((l) => l.tool === 'jobs_submit')[0]!.outcome, 'submitted');
  assert.equal(lines.filter((l) => l.tokensIn > 0).length, 3);
  const sumIn = lines.reduce((n, l) => n + l.tokensIn, 0);
  const sumOut = lines.reduce((n, l) => n + l.tokensOut, 0);
  assert.deepEqual([sumIn, sumOut], [30, 15]);
  assert.deepEqual(rec.totals(), { lines: 6, tokensIn: 30, tokensOut: 15 });
});

test('record: a call writes a model and its tokens; a long result is capped', T, async () => {
  const { rec, lines } = recorder();
  await runCall(contract(), 'x', { ...callPorts(['{"ok":true,"note":"n"}'], {}).ports, ask: async () => ({ text: '{"ok":true,"note":"n"}', model: 'm-1', tokensIn: 123, tokensOut: 45 }), record: rec }, { runId: 'run-1' });
  const l = lines()[0]!;
  assert.deepEqual([l.model, l.tokensIn, l.tokensOut], ['m-1', 123, 45]);
  const long = await rec.append({ action: 'x', inputs: 'i', result: 'z'.repeat(5000), outcome: 'ok' });
  assert.ok(long.result.length <= 240);
});

test('the catalogue gives the session every tool it can be granted a handler for (guard: submit is the runner own tool)', T, () => {
  assert.equal(CATALOGUE.find((e) => e.id === 'jobs_submit')!.handler, 'runner/session.ts');
});
