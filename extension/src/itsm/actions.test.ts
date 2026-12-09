// The five ITSM actions are consent cards first and verified writes second. The rules: a card writes nothing; only a confirmation
// reaches the client; the write is verified (sys_mod_count, fields) and carries the provenance marker; spend or budget in any text is refused
// before anything is sent; a write the instance silently dropped says so and leaves no Activity line.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { hasProvenanceMarker } from '../provenance/index.js';
import type { FakeRow } from '../servicenow/fakeSnow.js';
import { ItsmActions, type ItsmTarget } from './actions.js';
import type { ItsmChange } from './diff.js';
import { ME, makeSnow, sid } from './testKit.js';
import { GateRegistry } from '../devagent/pipeline/gates.js';
import { LiveApprovals, liveGateFor, type LiveGateRequest } from '../lmtools/liveGate.js';

function rig(setup: Parameters<typeof makeSnow>[0] = {}) {
  const made = makeSnow({ ...setup });
  const choices = (made.fake.tables.sys_choice ??= []);
  choices.push(
    { sys_id: sid(210), name: 'incident', element: 'state', value: '3', label: 'On Hold', language: 'en', inactive: 'false' },
    { sys_id: sid(211), name: 'incident', element: 'close_code', value: 'Solved (Permanently)', label: 'Solved (Permanently)', language: 'en', inactive: 'false' },
    { sys_id: sid(212), name: 'incident', element: 'close_code', value: 'Not solved', label: 'Not solved', language: 'en', inactive: 'false' },
  );
  made.fake.tables.incident = made.fake.tables.task; // the record is read through its class's table too
  const lines: ItsmChange[] = [];
  const written: string[] = [];
  let n = 0;
  const actions = new ItsmActions({ client: () => made.snow, runId: () => `cockpit-${++n}`, activity: (c) => lines.push(c), written: (x) => written.push(x), now: () => 1_700_000_000_000 });
  const row = (made.fake.tables.task as FakeRow[]).find((r) => r.number === 'INC0000001')!;
  const target: ItsmTarget = { number: 'INC0000001', table: 'incident', sysId: sid(1), stateValue: '2', title: 'assigned to me' };
  return { ...made, actions, lines, written, row, target };
}

test('opening any of the five cards writes NOTHING (a card is a question, not an act)', async () => {
  const r = rig();
  for (const kind of ['comment', 'work-note', 'set-state', 'resolve', 'assign'] as const) {
    const card = await r.actions.open(kind, r.target);
    assert.equal(card.kind, kind);
    assert.equal(card.phase, 'idle');
  }
  assert.deepEqual(r.fake.writes(), []);
  assert.deepEqual(r.lines, []);
});

test('a cancelled card, and a confirm on a card that is gone, write nothing', async () => {
  const r = rig();
  const card = await r.actions.open('comment', r.target);
  r.actions.edit(card.id, 'hello');
  r.actions.cancel(card.id);
  const out = await r.actions.confirm(card.id);
  assert.equal(out.ok, false);
  assert.deepEqual(r.fake.writes(), []);
});

test('comment: one verified write, the text carries the provenance marker, the Activity line names it', async () => {
  const r = rig();
  const card = await r.actions.open('comment', r.target);
  r.actions.edit(card.id, 'Could you retry with another card?');
  assert.deepEqual(r.fake.writes(), [], 'editing is not writing');
  const out = await r.actions.confirm(card.id);
  assert.equal(out.ok, true, out.message);
  assert.equal(r.fake.writes().length, 1);
  assert.equal(r.fake.journal.length, 1);
  assert.equal(r.fake.journal[0]!.field, 'comments');
  assert.ok(hasProvenanceMarker(r.fake.journal[0]!.text), 'the plain provenance marker is on the text');
  assert.equal(r.row.sys_mod_count, '2', 'the modification count moved: that is what "verified" means');
  assert.match(r.lines[0]!.text, /You commented on INC0000001: Could you retry/);
  assert.deepEqual(r.written, ['INC0000001']);
  assert.equal(r.actions.cardOf('INC0000001'), undefined, 'a card that went through is closed');
});

test('work note goes to work_notes, not to the caller', async () => {
  const r = rig();
  const card = await r.actions.open('work-note', r.target);
  const out = await r.actions.confirm(card.id, { text: 'Checked the gateway logs; EU acquirer slow.' });
  assert.equal(out.ok, true, out.message);
  assert.equal(r.fake.journal[0]!.field, 'work_notes');
});

test('an empty comment is refused without a write', async () => {
  const r = rig();
  const card = await r.actions.open('comment', r.target);
  const out = await r.actions.confirm(card.id);
  assert.equal(out.ok, false);
  assert.deepEqual(r.fake.writes(), []);
  assert.ok(r.actions.get(card.id), 'the card stays so the person can write something');
});

test('set state offers the instance\'s own states except the current one and Resolved, and writes the one pressed', async () => {
  const r = rig();
  const card = await r.actions.open('set-state', r.target);
  assert.deepEqual(card.choices!.map((c) => c.label), ['On Hold'], 'the incident table own states, minus the current In Progress and Resolved');
  const bad = await r.actions.confirm(card.id, { choice: '99' });
  assert.equal(bad.ok, false);
  assert.deepEqual(r.fake.writes(), [], 'a state the instance does not offer is never sent');
  const out = await r.actions.confirm(card.id, { choice: '3', text: 'Waiting for the vendor.' });
  assert.equal(out.ok, true, out.message);
  assert.equal((r.row.state as { value: string }).value, '3');
  assert.equal(r.fake.journal.at(-1)!.field, 'work_notes');
  assert.match(r.lines.at(-1)!.text, /moved INC0000001 to On Hold/);
});

test('resolve needs a code the instance offers and notes; it writes Resolved, the code and the marked notes', async () => {
  const r = rig();
  const card = await r.actions.open('resolve', r.target);
  assert.deepEqual(card.choices!.map((c) => c.value), ['Solved (Permanently)', 'Not solved']);
  assert.equal((await r.actions.confirm(card.id, { choice: 'Solved (Permanently)' })).ok, false, 'no notes: refused');
  assert.deepEqual(r.fake.writes(), []);
  const out = await r.actions.confirm(card.id, { choice: 'Solved (Permanently)', text: 'The acquirer timeout was raised to 60 s.' });
  assert.equal(out.ok, true, out.message);
  assert.equal((r.row.state as { value: string }).value, '6');
  assert.equal((r.row.close_code as { value: string }).value, 'Solved (Permanently)');
  assert.ok(hasProvenanceMarker((r.row.close_notes as { value: string }).value));
  assert.match(r.lines.at(-1)!.text, /You resolved INC0000001/);
});

test('assign to me is a verified write to the configured user; unassign (the Undo) clears it', async () => {
  const r = rig();
  const card = await r.actions.open('assign', r.target);
  assert.equal(card.text, undefined, 'an assignment has no text');
  const out = await r.actions.confirm(card.id);
  assert.equal(out.ok, true, out.message);
  assert.equal((r.row.assigned_to as { value: string }).value, ME);
  const back = await r.actions.unassign(r.target);
  assert.equal(back.ok, true, back.message);
  assert.equal((r.row.assigned_to as { value: string }).value, '');
});

test('SPEND HARDLINE: spend or budget in the text is refused before anything is sent, for every text a write carries', async () => {
  const r = rig();
  const dirty = 'Triage cost: Estimate $6.40 · 16% of the $41.20 left';
  for (const kind of ['comment', 'work-note'] as const) {
    const card = await r.actions.open(kind, r.target);
    const out = await r.actions.confirm(card.id, { text: dirty });
    assert.equal(out.ok, false);
    assert.match(out.message, /never puts what it spends/);
    assert.match(r.actions.get(card.id)!.error ?? '', /spend or budget/, 'the card says why and keeps the text');
  }
  const st = await r.actions.open('set-state', r.target);
  assert.equal((await r.actions.confirm(st.id, { choice: '3', text: 'Remaining Budget: $41.20' })).ok, false);
  const rs = await r.actions.open('resolve', r.target);
  assert.equal((await r.actions.confirm(rs.id, { choice: 'Solved (Permanently)', text: 'Fixed. This run spent 12 credits.' })).ok, false);
  assert.deepEqual(r.fake.writes(), [], 'not one request went out');
  assert.deepEqual(r.lines, []);
});

test('SPEND HARDLINE: the agent\'s path (writeConfirmed) is held to it too, and ordinary money in a ticket still passes', async () => {
  const r = rig();
  assert.equal((await r.actions.writeConfirmed('comment', r.target, { text: 'Remaining Budget: $41.20' })).ok, false);
  assert.deepEqual(r.fake.writes(), []);
  assert.equal((await r.actions.writeConfirmed('comment', r.target, { text: 'The customer was refunded $25.' })).ok, true);
});

test('a write the instance silently dropped is reported, not claimed, and leaves no Activity line', async () => {
  const r = rig({ readOnlyFields: ['work_notes'] });
  const card = await r.actions.open('work-note', r.target);
  const out = await r.actions.confirm(card.id, { text: 'This will be dropped by a field ACL.' });
  assert.equal(out.ok, false);
  assert.match(out.message, /INC0000001|not applied|did not/i);
  assert.deepEqual(r.lines, []);
  assert.ok(r.actions.get(card.id), 'the card stays with its error');
});

test('no client: nothing is written and the card says to sign in', async () => {
  const r = rig();
  const none = new ItsmActions({ client: () => undefined, runId: () => 'x' });
  const card = await none.open('comment', r.target);
  const out = await none.confirm(card.id, { text: 'hello' });
  assert.equal(out.ok, false);
  assert.match(out.message, /not connected/);
});

test('STRUCTURE: the client\'s write methods are called from actions.ts and from nowhere else in itsm/ or lmtools/', () => {
  const WRITE = /(?<!Promise|actions|this\.p)\.(comment|workNote|setState|resolve|assign|unassign)\(/;
  for (const dir of [__dirname, join(__dirname, '..', 'lmtools')]) {
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.ts') && !x.endsWith('.test.ts') && x !== 'actions.ts' && x !== 'lifecycle.ts')) {
      const text = readFileSync(join(dir, f), 'utf8').replace(/\/\/.*$/gm, '');
      assert.ok(!WRITE.test(text), `${f} calls a ServiceNow write directly: it must go through ItsmActions (the consent card)`);
    }
  }
});

test('STRUCTURE (B4): in lifecycle.ts a ServiceNow write may only sit inside a method that a consent card runs (`run: ... this.<method>(` in a propose call)', () => {
  const text = readFileSync(join(__dirname, 'lifecycle.ts'), 'utf8').replace(/\/\/.*$/gm, '');
  const WRITE = /(?<!Promise|actions|this\.p)\.(comment|workNote|setState|resolve|assign|unassign)\(/;
  const methods = text.split(/\n  (?:async |private async |private )(?=[a-zA-Z]+\()/).slice(1);
  let writers = 0;
  for (const m of methods) {
    const name = /^([a-zA-Z]+)\(/.exec(m)![1]!;
    if (!WRITE.test(m)) continue;
    writers++;
    assert.match(text, new RegExp(`run: \\(.*\\) => this\\.${name}\\(`), `${name} writes to ServiceNow but no consent card runs it`);
  }
  assert.ok(writers >= 4, `expected the card-run writers, found ${writers}`);
});

// ---- Revert & Let Go for a bare ITSM ticket that is mine ----------------------------------------------------------------

test('let go: a card first (writes nothing), then ONE verified unassign and an Activity line', async () => {
  const r = rig();
  const card = await r.actions.open('let-go', r.target);
  assert.equal(card.kind, 'let-go');
  assert.match(card.title, /Let go of INC0000001\? You are unassigned/);
  assert.equal(card.text, undefined, 'no text to write');
  assert.deepEqual(r.fake.writes(), [], 'a card is a question');
  assert.equal((r.row.assigned_to as { value: string }).value, ME);
  const out = await r.actions.confirm(card.id);
  assert.equal(out.ok, true, out.message);
  assert.equal((r.row.assigned_to as { value: string }).value, '', 'the assignee is gone');
  assert.equal(r.fake.writes().length, 1, 'one write');
  assert.match(r.lines.at(-1)!.text, /You let go of INC0000001/);
  assert.deepEqual(r.written, ['INC0000001']);
});

test('let go: a write the instance silently drops is reported, not claimed', async () => {
  const r = rig({ readOnlyFields: ['assigned_to'] });
  const card = await r.actions.open('let-go', r.target);
  const out = await r.actions.confirm(card.id);
  assert.equal(out.ok, false);
  assert.equal((r.row.assigned_to as { value: string }).value, ME);
  assert.ok(!r.lines.some((l) => /let go/i.test(l.text)), 'no Activity line for a write that did not happen');
});

// ---- a lifecycle step J.O.B.S takes on its own goes through the live gate; the person's confirm does not -------------------------

function gated(liveGate: NonNullable<ConstructorParameters<typeof ItsmActions>[0]['liveGate']>) {
  const ran: string[] = [];
  const lines: ItsmChange[] = [];
  const actions = new ItsmActions({ client: () => undefined, runId: () => 'r', activity: (c) => lines.push(c), now: () => 1, liveGate, jiraOf: (n) => (n === 'INC0000001' ? 'ABC-1' : undefined) });
  const target: ItsmTarget = { number: 'INC0000001', table: 'incident', sysId: sid(1), stateValue: '2', title: 't' };
  const spec = { kind: 'progress' as const, target, title: 'Add this progress note on INC0000001?', text: 'The fix is ready.', run: async () => (ran.push('ran'), { ok: true, message: 'written' }) };
  return { actions, ran, lines, spec };
}

test("an autonomous lifecycle step is checked first (the Planner, the linked ticket's plan as the contract): approved it runs; the person's confirm is never checked", async () => {
  const asked: LiveGateRequest[] = [];
  const r = gated(async (q) => (asked.push(q), { kind: 'run', by: 'check' }));
  const out = await r.actions.propose(r.spec, true);
  assert.equal(out.outcome?.ok, true);
  assert.deepEqual(r.ran, ['ran']);
  assert.equal(asked[0]!.system, 'itsm');
  assert.equal(asked[0]!.key, 'ABC-1');
  assert.equal(asked[0]!.item, 'INC0000001');
  assert.match(asked[0]!.action, /^Add this progress note on INC0000001\?\nThe text: The fix is ready\.$/);
  const card = (await r.actions.propose(r.spec, false)).card!;
  assert.equal(asked.length, 1, 'not autonomous: a card for the person, no check');
  assert.equal((await r.actions.confirm(card.id)).ok, true, "the person's confirm writes");
  assert.equal(asked.length, 1);
});

test('a refused autonomous step is not taken: the card waits for the person with why, and the Activity says so', async () => {
  const r = gated(async () => ({ kind: 'refuse', reason: 'Planner: refuse. The fix is not merged yet.' }));
  const out = await r.actions.propose(r.spec, true);
  assert.deepEqual(r.ran, []);
  assert.match(out.card!.error ?? '', /J\.O\.B\.S did not do it on its own: Planner: refuse\. The fix is not merged yet\. It waits for you here\./);
  assert.match(r.lines[0]!.text, /did not take the progress step on its own/);
});

test("an autonomous step the check sends to the person waits on the live gate; their approval writes it once", async () => {
  const gates = new GateRegistry();
  const host = { approvals: new LiveApprovals(gates), check: async () => ({ verdict: 'ask-human' as const, reason: 'Planner: ask-human.', planner: { verdict: 'ask-human' as const, reason: 'x' }, development: false }), trace: () => undefined };
  const r = gated((q) => liveGateFor(q, host));
  const out = await r.actions.propose(r.spec, true);
  assert.ok(out.card, 'the card stays: the person may also confirm it themselves');
  assert.deepEqual(r.ran, []);
  const [g] = gates.pending();
  assert.equal(g!.key, 'ABC-1');
  gates.answer(g!.runId, g!.gateId, { action: 'approve' });
  for (let i = 0; i < 20 && r.ran.length === 0; i++) await new Promise((res) => setTimeout(res, 5));
  assert.deepEqual(r.ran, ['ran']);
});
