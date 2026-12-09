// B6 M4: the person's picker for a disputed finding, on the EXISTING needs-you card (a gate). Fix now / Follow-up story / Disregard, the proposer's pick
// preselected, plus Other (the prompt box). Every button carries the gate ID (the B3 rule) and a stale click is refused. The answer is a pick the person made.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GateRegistry, type DisputeAsk } from '../devagent/pipeline/gates.js';
import { answerDisputeGate, disputePickData, parseDisputePick } from './gateApprove.js';
import { buildFocus, type FocusInput } from './focus.js';
import type { WorkRecord } from './ledger.js';
import { buildQueue, type QueueItem, type RunInput } from '../queue/states.js';

const NOW = Date.parse('2026-10-18T12:00:00Z');
const itemsOf = (over: { runs?: RunInput[] }): QueueItem[] => buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, ...over }).items;
const record = (over: Partial<WorkRecord> = {}): WorkRecord => ({ id: 'run:ABC-1', kind: 'run', title: 'Do a thing', key: 'ABC-1', status: 'running', startedAt: NOW - 1000, updatedAt: NOW, ...over });
const focusOf = (item: QueueItem, over: Partial<FocusInput> = {}) => buildFocus({ item, now: NOW, ...over });

const dispute: DisputeAsk = {
  finding: 'src/a.ts:3 (blocking): the loop never ends',
  proposed: 'follow_up',
  reason: 'a minor finding with a large fix, after 4 rounds',
  options: [
    { id: 'fix_now', label: 'Fix now', note: 'goes back to the writer once more' },
    { id: 'follow_up', label: 'Follow-up story', note: 'a story is drafted; you are asked before it is written to Jira' },
    { id: 'disregard', label: 'Disregard', note: 'dropped, with its reason, visible in Activity' },
  ],
};
const ask = (key = 'ABC-1') => ({ runId: `run-${key}`, step: 'dispute' as const, repos: [], key, title: 'A disputed finding', message: 'm', dispute });

test('M4: a pick on a dispute gate resolves it with the verdict the person chose, marked as theirs', { timeout: 10_000 }, async () => {
  const reg = new GateRegistry(() => 1);
  const g = reg.register(ask());
  const out = answerDisputeGate(reg, 'abc-1', { data: disputePickData({ runId: g.gate.runId, gateId: g.gate.gateId }, 'disregard') });
  assert.equal(out.ok, true);
  assert.deepEqual(await g.answer, { action: 'pick', verdict: 'disregard', byPerson: true });
});

test('M4: Other needs the person\'s words; with them it resolves as other + text', { timeout: 10_000 }, async () => {
  const reg = new GateRegistry(() => 1);
  const g = reg.register(ask());
  const ref = JSON.stringify([g.gate.runId, g.gate.gateId]);
  assert.equal(answerDisputeGate(reg, 'ABC-1', { data: ref, other: true, text: '   ' }).ok, false);
  assert.equal(reg.pending().length, 1, 'an empty Other leaves the question open');
  assert.equal(answerDisputeGate(reg, 'ABC-1', { data: ref, other: true, text: 'Split it into two functions' }).ok, true);
  assert.deepEqual(await g.answer, { action: 'pick', verdict: 'other', text: 'Split it into two functions', byPerson: true });
});

test('M4: a stale click is refused (an older gate id, another ticket, a gate that is not a dispute, a verdict that is not one)', { timeout: 10_000 }, async () => {
  const reg = new GateRegistry(() => 1);
  const g = reg.register(ask());
  const other = reg.register({ ...ask('XYZ-9'), step: 'tests' as const, dispute: undefined });
  const pick = (ref: { runId: string; gateId: string }, v: string, key = 'ABC-1') => answerDisputeGate(reg, key, { data: JSON.stringify([ref.runId, ref.gateId, v]) });
  const stale = pick({ runId: g.gate.runId, gateId: 'g99' }, 'fix_now');
  assert.equal(stale.ok, false);
  assert.match(stale.message, /changed\. Look again/);
  assert.equal(pick({ runId: g.gate.runId, gateId: g.gate.gateId }, 'fix_now', 'XYZ-9').ok, false, 'another ticket');
  assert.equal(pick({ runId: other.gate.runId, gateId: other.gate.gateId }, 'fix_now', 'XYZ-9').ok, false, 'not a dispute gate');
  assert.equal(pick({ runId: g.gate.runId, gateId: g.gate.gateId }, 'merge_it').ok, false, 'not a verdict');
  assert.equal(answerDisputeGate(reg, 'ABC-1', { data: undefined }).ok, false, 'a click with no gate');
  assert.equal(reg.pending().length, 2, 'every refused click left both questions open');
  // answered once: the second click on the same card is refused, nothing changes
  assert.equal(pick({ runId: g.gate.runId, gateId: g.gate.gateId }, 'fix_now').ok, true);
  assert.equal(pick({ runId: g.gate.runId, gateId: g.gate.gateId }, 'disregard').ok, false);
  assert.deepEqual(parseDisputePick(disputePickData({ runId: 'r', gateId: 'g' }, 'fix_now')), { runId: 'r', gateId: 'g', verdict: 'fix_now' });
});

test('M4: the registry itself refuses a pick on a non-dispute gate and an Other with no text', { timeout: 10_000 }, () => {
  const reg = new GateRegistry(() => 1);
  const t = reg.register({ runId: 'r1', step: 'tests', repos: [], key: 'ABC-1', title: 't', message: 'm' });
  assert.equal(reg.answer('r1', t.gate.gateId, { action: 'pick', verdict: 'fix_now' }, 'the cockpit').ok, false);
  const d = reg.register(ask());
  assert.equal(reg.answer(d.gate.runId, d.gate.gateId, { action: 'pick', verdict: 'other', text: ' ' }, 'the cockpit').ok, false);
});

test('M4: the card shows Fix now / Follow-up story / Disregard (the proposal preselected and first), Other with a box, every button bound to the gate id', { timeout: 10_000 }, () => {
  const item = itemsOf({ runs: [{ key: 'ABC-1', title: 't', status: 'waiting', gate: 'decision', stage: 'Self-Review' }] })[0]!;
  const gate = { runId: 'run-ABC-1', gateId: 'g9', step: 'dispute' as const, repos: [], title: 'A disputed finding', message: 'the finding', dispute };
  const f = focusOf(item, { record: record({ status: 'waiting', gate: 'decision', stage: 'Self-Review', gateText: 'You break the tie' }), gate });
  const d = f.decision!;
  const picks = d.buttons.filter((b) => b.id === 'gate-pick');
  assert.deepEqual(picks.map((b) => b.label), ['Follow-up story', 'Fix now', 'Disregard'], 'the proposal first');
  assert.deepEqual(picks.map((b) => !!b.primary), [true, false, false], 'the proposal is the preselected one');
  for (const b of picks) assert.deepEqual(parseDisputePick(b.data), { runId: 'run-ABC-1', gateId: 'g9', verdict: JSON.parse(b.data!)[2] });
  const other = d.buttons.find((b) => b.id === 'gate-other')!;
  assert.ok(other, 'Other');
  assert.deepEqual(JSON.parse(other.data ?? 'null'), ['run-ABC-1', 'g9']);
  // No box on the card: the words are written in the last option's own box
  assert.ok(!d.editor);
  // The three verdicts (the proposal recommended), then Stop, then Send back with instructions (its own box)
  assert.deepEqual(d.choice?.options.map((o) => [o.label, !!o.recommended, o.act]), [['Follow-up story', true, 'gate-pick'], ['Fix now', false, 'gate-pick'], ['Disregard', false, 'gate-pick'], ['Stop', false, 'gate-refuse'], ['Send back with instructions', false, 'q-say']]);
  assert.match(d.foot ?? '', /teaches/i);
  // no plain Approve on this card: a yes to what?
  assert.ok(!d.buttons.some((b) => b.id === 'gate-approve'));
});
