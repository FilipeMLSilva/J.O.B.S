// Finish (B3): the PO autonomy page as the frame draws it, and its clicks: a toggle is the registry action `setPoAutonomy`; the switch that writes tickets without the last click asks first and
// a "no" leaves it off; Stop all calls the kill switch; Undo is the registry action; no switch is drawn on while Stop all is engaged.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PO_SWITCHES, type PoSwitchId } from '../../research/po/poAutonomy.js';
import { renderPoAutonomy, onCount, type AutonomyPageState } from './autonomyView.js';
import { demoSurface } from './demo.js';

const OFF = Object.fromEntries(PO_SWITCHES.map((s) => [s, false])) as Record<PoSwitchId, boolean>;
const page = (over: Partial<AutonomyPageState> = {}): AutonomyPageState => ({ on: { ...OFF, sync: true, researchFirst: true }, stopped: false, log: [], ...over });

test('the page as the frame draws it: Stop all card, six switches with their plain lines, "2 of 6 on", Create when confirmed amber "Off by default", the Never automated list', () => {
  const h = renderPoAutonomy(page());
  assert.match(h, /Stop all autonomous work/);
  assert.match(h, /One switch for Dev and PO\. It turns every autonomous switch off and stops steps in flight\. Today 2 of 6 PO switches are on\./);
  assert.match(h, /2 of 6 on/);
  assert.deepEqual([...h.matchAll(/data-switch="(\w+)"/g)].map((m) => m[1]), [...PO_SWITCHES]);
  assert.equal([...h.matchAll(/Off by default/g)].length, 1, 'only Create when confirmed is amber');
  assert.match(h, /Create when confirmed<\/b> <span class="pill tone-yellow">Off by default/);
  assert.equal([...h.matchAll(/class="pg-tgl on"/g)].length, 2);
  assert.match(h, /Applies an epic or label when exactly one existing one fits\. Shown as applied; undo before the write\./);
  for (const w of ['The intent.', 'Your answer', 'Creating', 'Closing', 'Editing text']) assert.match(h, new RegExp(w));
  assert.equal([...h.matchAll(/mi-never/g)].length, 5, 'five lines, as the frame');
  assert.match(h, /Separate from Dev's seven switches/);
});

test('with Stop all engaged no switch reads on and none can be toggled; the count is zero', () => {
  const s = page({ stopped: true });
  assert.equal(onCount(s), 0);
  const h = renderPoAutonomy(s);
  assert.equal([...h.matchAll(/class="pg-tgl on"/g)].length, 0);
  assert.equal([...h.matchAll(/class="pg-tgl"[^>]*disabled/g)].length, 6);
  assert.match(h, /Stop all is ON now/);
});

test('the log: each act with its switch and when; Undo only on an undoable act that is not undone yet; an empty log says so', () => {
  const h = renderPoAutonomy(page({ log: [{ id: 'a1', when: '9 m', switchLabel: 'Exact matches', key: 'Ticket #1', what: 'applied label basket', undoable: true, undone: false }, { id: 'a2', when: '1 h', switchLabel: 'Settle', key: 'SHOP-4', what: 'cleared the epic', undoable: false, undone: false }, { id: 'a3', when: '2 h', switchLabel: 'Exact matches', key: 'Ticket #2', what: 'applied label returns', undoable: true, undone: true }] }));
  assert.equal([...h.matchAll(/data-data="undo"/g)].length, 1);
  assert.match(h, /data-data="undo" data-id="a1"/);
  assert.match(h, /Undone/);
  assert.match(renderPoAutonomy(page()), /Nothing has been done on its own yet\./);
});

test('the clicks: a toggle is the registry action; Create when confirmed asks first and a no leaves it off; Stop all calls the kill switch; Back returns', async () => {
  const set: string[] = [];
  const undone: string[] = [];
  const stops: number[] = [];
  const state = { on: { ...OFF } as Record<PoSwitchId, boolean> };
  const d = demoSurface({ autonomy: { page: () => ({ on: state.on, stopped: false, log: [] }), stopAll: async () => (stops.push(1), 'Stop all is on.') } });
  d.rig.ports.autonomy = { isOn: (id) => state.on[id as PoSwitchId], set: async (id, on) => (set.push(`${id}=${on}`), (state.on[id as PoSwitchId] = on), 'ok'), undo: (id) => (undone.push(id), { ok: true, message: 'Undone.' }) };
  d.surface.openAutonomy();
  assert.match(d.surface.focusHtml(), /data-view="po-autonomy"/);
  await d.surface.handle({ act: 'po-autonomy', data: 'toggle', id: 'settle' });
  assert.deepEqual(set, ['settle=true']);
  assert.deepEqual(d.asked, [], 'an ordinary switch asks nothing');
  d.answer.yes = false;
  await d.surface.handle({ act: 'po-autonomy', data: 'toggle', id: 'createWhenConfirmed' });
  assert.deepEqual(set, ['settle=true'], 'a no leaves it off');
  assert.match(d.asked.at(-1)!, /tickets will be written to Jira without your last click/);
  assert.match(d.surface.focusHtml(), /It stays off\./);
  d.answer.yes = true;
  await d.surface.handle({ act: 'po-autonomy', data: 'toggle', id: 'createWhenConfirmed' });
  assert.deepEqual(set, ['settle=true', 'createWhenConfirmed=true']);
  await d.surface.handle({ act: 'po-autonomy', data: 'undo', id: 'a1' });
  assert.deepEqual(undone, ['a1']);
  await d.surface.handle({ act: 'po-autonomy', data: 'stop-all' });
  assert.deepEqual(stops, [1]);
  await d.surface.handle({ act: 'po-autonomy', data: 'back' });
  assert.doesNotMatch(d.surface.focusHtml(), /data-view="po-autonomy"/);
});
