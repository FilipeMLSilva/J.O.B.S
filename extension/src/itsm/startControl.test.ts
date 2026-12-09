// The ITSM one-button control: Assign to me, then Triage, in the shipped control's place with ITSM's labels.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ItsmOutcome, ItsmTarget } from './actions.js';
import { ItsmStartControl, itsmInitialPhase, itsmStartView, type ItsmStartPorts } from './startControl.js';

const T: ItsmTarget = { number: 'INC0012345', table: 'incident', sysId: 'a'.repeat(32), title: 'Checkout times out' };
const inProgress = { label: 'In Progress', value: '2' };
const rec = (o: { assignee?: boolean; mine?: boolean; state?: { label: string; value: string } } = {}) => ({
  number: T.number,
  ...(o.assignee ? { assignee: { sysId: 'u1', name: 'Alice' } } : {}),
  assignedToMe: o.mine === true,
  state: o.state ?? inProgress,
});

function rig(o: { assign?: ItsmOutcome; triage?: { ok: boolean; message?: string }; gate?: Promise<void> } = {}) {
  const calls: string[] = [];
  const toasts: { text: string; undo?: () => void }[] = [];
  const ports: ItsmStartPorts = {
    assign: async () => (calls.push('assign'), await o.gate, o.assign ?? { ok: true, message: 'ok' }),
    unassign: async () => (calls.push('unassign'), { ok: true, message: 'ok' }),
    triage: async () => (calls.push('triage'), o.triage ?? { ok: true }),
    recordTriage: () => void calls.push('record'),
    toast: (text, undo) => void toasts.push({ text, ...(undo ? { undo: undo.run } : {}) }),
    trace: () => undefined,
  };
  return { ctl: new ItsmStartControl(ports), calls, toasts };
}

test('the labels are Assign to me, then Triage (never Start), then Triaged', () => {
  assert.equal(itsmStartView('assign').label, 'Assign to me');
  assert.equal(itsmStartView('start').label, 'Triage');
  assert.equal(itsmStartView('starting').label, 'Triaging…');
  assert.equal(itsmStartView('started').label, 'Triaged');
  assert.equal(itsmStartView('start').steps, 1, 'the two-segment mark is the shipped one');
});

test('the phase an ITSM ticket opens in', () => {
  assert.equal(itsmInitialPhase(rec(), false), 'assign', 'nobody on it');
  assert.equal(itsmInitialPhase(rec({ assignee: true, mine: true }), false), 'start', 'mine, not triaged');
  assert.equal(itsmInitialPhase(rec({ assignee: true, mine: true }), true), 'started', 'triage already started');
  assert.equal(itsmInitialPhase(rec({ assignee: true, mine: false }), false), 'none', 'someone else holds it: no button');
  assert.equal(itsmInitialPhase(rec({ assignee: true, mine: true, state: { label: 'Resolved', value: '6' } }), false), 'none', 'resolved: no button');
  assert.equal(itsmInitialPhase(rec({ state: { label: 'Closed', value: '7' } }), false), 'none');
});

test('click 1 assigns (one verified write), the button turns into Triage and a toast offers Undo', async () => {
  const r = rig();
  const out = await r.ctl.click(T, 'assign');
  assert.deepEqual(out, { status: 'assigned' });
  assert.deepEqual(r.calls, ['assign']);
  assert.equal(r.ctl.view(rec(), false).label, 'Triage', 'before the read has refreshed, the click already moved the button');
  assert.match(r.toasts[0]!.text, /INC0012345 is yours/);
  assert.ok(r.toasts[0]!.undo);
  r.toasts[0]!.undo!();
  await new Promise((x) => setTimeout(x, 0));
  assert.deepEqual(r.calls, ['assign', 'unassign']);
  assert.equal(r.ctl.view(rec(), false).label, 'Assign to me', 'Undo puts the button back');
});

test('click 2 triages: the chat opens and "Triage started" is recorded; the button reads Triaged', async () => {
  const r = rig();
  const out = await r.ctl.click(T, 'start');
  assert.deepEqual(out, { status: 'triaged' });
  assert.deepEqual(r.calls, ['triage', 'record']);
  assert.equal(r.ctl.view(rec({ assignee: true, mine: true }), false).label, 'Triaged');
});

test('Triage assigns first when the ticket is still nobody\'s, and does not open the chat when the assignment fails', async () => {
  const ok = rig();
  await ok.ctl.triage(T, true);
  assert.deepEqual(ok.calls, ['assign', 'triage', 'record']);
  const bad = rig({ assign: { ok: false, message: 'not applied' } });
  const out = await bad.ctl.triage(T, true);
  assert.equal(out.status, 'error');
  assert.deepEqual(bad.calls, ['assign'], 'no chat, no Activity line');
  assert.equal(bad.ctl.view(rec(), false).label, 'Assign to me');
  assert.match(bad.ctl.view(rec(), false).note ?? '', /Failed: not applied/);
});

test('a chat that cannot open leaves the button on Triage with the reason, and records nothing', async () => {
  const r = rig({ triage: { ok: false, message: 'VS Code refused' } });
  const out = await r.ctl.click(T, 'start');
  assert.equal(out.status, 'error');
  assert.deepEqual(r.calls, ['triage']);
  const v = r.ctl.view(rec({ assignee: true, mine: true }), false);
  assert.equal(v.label, 'Triage');
  assert.equal(v.note, 'VS Code refused');
});

test('a fast double-click cannot run a step twice', async () => {
  let open!: () => void;
  const r = rig({ gate: new Promise<void>((res) => (open = res)) });
  const a = r.ctl.click(T, 'assign');
  const b = await r.ctl.click(T, 'assign');
  assert.equal(b.status, 'ignored');
  open();
  await a;
  assert.deepEqual(r.calls, ['assign']);
  const late = await r.ctl.click(T, 'assign');
  assert.equal(late.status, 'ignored', 'a late press from a button that already moved on');
});
