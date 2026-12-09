import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GateRegistry } from '../devagent/pipeline/gates.js';
import type { WorkRecord } from './ledger.js';
import { approveTicketGate, gateRefData, parseGateRef, stepsBehindGate } from './gateApprove.js';

const ask = (key: string, step: 'git-commit' | 'push' = 'git-commit') => ({ runId: `run-${key}`, step, repos: [{ repo: 'api', files: ['a.ts'] }], key, title: 'Commit?', message: 'm' });

test('the primary approves the ticket gate through the shared registry; the gate resolves approve', async () => {
  const reg = new GateRegistry(() => 1);
  const opened = reg.register(ask('ABC-1'));
  const r = approveTicketGate(reg, 'abc-1', ref(opened.gate));
  assert.equal(r.ok, true);
  assert.deepEqual(await opened.answer, { action: 'approve' });
  assert.equal(reg.pending().length, 0);
});

const ref = (g: { runId: string; gateId: string }) => ({ runId: g.runId, gateId: g.gateId });

test('B3: an older live gate plus a newer plan gate: Approve answers the PLAN gate it shows; the live gate stays pending', async () => {
  let t = 0;
  const reg = new GateRegistry(() => ++t);
  const live = reg.register({ runId: 'chat-1', step: 'live', repos: [], key: 'ABC-1', title: 'Run the prod change?', message: 'm' });
  const plan = reg.register({ ...ask('ABC-1'), step: 'planning', runId: 'run-1' });
  const r = approveTicketGate(reg, 'ABC-1', ref(plan.gate));
  assert.equal(r.ok, true);
  assert.deepEqual(await plan.answer, { action: 'approve' });
  assert.deepEqual(reg.pending().map((g) => g.gateId), [live.gate.gateId], 'the live gate is untouched');
});

test('B3: the pipeline card never answers a live gate, even when its id is the one sent', () => {
  const reg = new GateRegistry();
  const live = reg.register({ runId: 'chat-1', step: 'live', repos: [], key: 'ABC-1', title: 'Run the prod change?', message: 'm' });
  const r = approveTicketGate(reg, 'ABC-1', ref(live.gate));
  assert.equal(r.ok, false);
  assert.equal(reg.pending().length, 1, 'still pending');
  assert.equal(approveTicketGate(reg, 'ABC-1', ref(live.gate), { allowLive: true }).ok, true, 'the live card itself may');
});

test('B3: a stale click after the chat answered refuses with "That question changed. Look again."', () => {
  const reg = new GateRegistry();
  const first = reg.register(ask('ABC-1'));
  reg.answer(first.gate.runId, first.gate.gateId, { action: 'approve' });
  const next = reg.register({ ...ask('ABC-1', 'push') });
  const r = approveTicketGate(reg, 'ABC-1', ref(first.gate));
  assert.equal(r.ok, false);
  assert.equal(r.message, 'That question changed. Look again.');
  assert.deepEqual(reg.pending().map((g) => g.gateId), [next.gate.gateId], 'the newer question was not approved');
  assert.equal(approveTicketGate(reg, 'ABC-1', undefined).message, 'That question changed. Look again.', 'a click carrying no gate is refused too');
});

test('B3: a gate id of another ticket is refused', () => {
  const reg = new GateRegistry();
  const other = reg.register(ask('ABC-2'));
  assert.equal(approveTicketGate(reg, 'ABC-1', ref(other.gate)).ok, false);
  assert.equal(reg.pending().length, 1);
});

test('B3: the gate ref round-trips through the button data, and junk parses to nothing', () => {
  const g = { runId: 'run-ABC-1', gateId: 'g7' };
  assert.deepEqual(parseGateRef(gateRefData(g)), g);
  assert.equal(parseGateRef(undefined), undefined);
  assert.equal(parseGateRef('not json'), undefined);
  assert.equal(parseGateRef('["a"]'), undefined);
});

test('B3: Approve as it is confirms the steps behind the ANSWERED gate, not the current step of the record', () => {
  const steps = ['planning', 'development', 'checks', 'commit-push'].map((id) => ({ id, label: id }));
  const rec = {
    steps,
    progress: [
      { step: 'development', phases: [{ id: 'p1', label: 'Write', status: 'failed' }] },
      { step: 'checks', phases: [{ id: 'p2', label: 'Tests', status: 'failed' }] },
    ],
  } as unknown as WorkRecord;
  // The record sits at Checks, but the answered gate is commit-push: both earlier steps are behind it.
  assert.deepEqual(stepsBehindGate(rec, 'commit-push').map((s) => s.id), ['development', 'checks']);
  // The answered gate is Checks: only development is behind it (Checks' own phases are not).
  assert.deepEqual(stepsBehindGate(rec, 'checks').map((s) => s.id), ['development']);
  // The Validation question ends Checks: Checks is behind it too
  assert.deepEqual(stepsBehindGate(rec, 'validation').map((s) => s.id), ['development', 'checks']);
  assert.deepEqual(stepsBehindGate(rec, 'live'), [], 'a live gate has no steps behind it');
});

test('nothing pending, or no key: says so and changes nothing', () => {
  const reg = new GateRegistry();
  assert.equal(approveTicketGate(reg, 'ABC-1', { runId: 'x', gateId: 'g1' }).ok, false);
  assert.equal(approveTicketGate(reg, undefined, { runId: 'x', gateId: 'g1' }).ok, false);
});

test('B3 (F1c): "Check in chat" is bound by gate ID too: the chat opens for the question the card showed; a stale click is refused with the same words', async () => {
  const { chatGateFor } = await import('./gateApprove.js');
  let t = 0;
  const reg = new GateRegistry(() => ++t);
  const old = reg.register({ ...ask('ABC-1'), step: 'planning', runId: 'run-1' });
  const newer = reg.register({ ...ask('ABC-1'), step: 'live', runId: 'chat-1' });
  // The card showed the NEWER (live) gate: its chat opens, not the oldest pending one.
  const hit = chatGateFor(reg, 'ABC-1', JSON.stringify([newer.gate.runId, newer.gate.gateId]));
  assert.equal(hit.kind, 'gate');
  assert.equal(hit.kind === 'gate' && hit.gate.gateId, newer.gate.gateId);
  // The chat answered it first: the click is stale.
  reg.answer(newer.gate.runId, newer.gate.gateId, { action: 'decline' }, 'chat');
  const stale = chatGateFor(reg, 'ABC-1', JSON.stringify([newer.gate.runId, newer.gate.gateId]));
  assert.deepEqual(stale, { kind: 'stale', message: 'That question changed. Look again.' });
  // Another ticket's gate is stale too; a click with no gate on the card (a stopped card) just opens the item's chat.
  assert.equal(chatGateFor(reg, 'ABC-2', JSON.stringify([old.gate.runId, old.gate.gateId])).kind, 'stale');
  assert.deepEqual(chatGateFor(reg, 'ABC-1', undefined), { kind: 'none' });
});

test('The by-hand steps of a Validation question are its "Test it by hand" section, up to the next heading', async () => {
  const { manualSteps, MANUAL_HEADING } = await import('./gateApprove.js');
  const msg = `## Criteria\n- ACC-1\n\n${MANUAL_HEADING}\nThe change: adds /health\nACC-2: open the app and look at the banner\n\n## Why you are asked\nnot proven`;
  assert.deepEqual(manualSteps(msg), ['The change: adds /health', 'ACC-2: open the app and look at the banner']);
  assert.deepEqual(manualSteps('no section'), []);
});
