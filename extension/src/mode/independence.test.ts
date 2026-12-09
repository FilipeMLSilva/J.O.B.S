// Dev and PO are independent. A notification raised for the mode the person is not in is held (no toast, no tone, no bell entry in the
// active mode) and counted for the quiet figure on the inactive segment; the 2.2.1 toggle rules stand (a pending decision does not hold the person's
// own switch, a running task does).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ev, FakeClock, FakeCommands, rig } from '../notify/fakes.js';
import { MemoryHistoryStore } from '../notify/history.js';
import { NotifyService } from '../notify/service.js';
import { DEFAULT_NOTIFY_SETTINGS, type NotifyDeps, type Toast } from '../notify/types.js';
import type { ExecMode } from '../wizard/types.js';
import { ModeEngine } from './engine.js';
import { FakeModeSidecar, FakeModeStore } from './fakePorts.js';
import { ModeScoped, otherMode } from './scoped.js';

function build(initial: ExecMode) {
  const clock = new FakeClock();
  const toasts: Toast[] = [];
  const chimes: string[] = [];
  const active = { mode: initial };
  const deps: NotifyDeps = {
    toasts: { show: (t) => void toasts.push(t) },
    history: new MemoryHistoryStore([]),
    commands: new FakeCommands(),
    settings: () => ({ ...DEFAULT_NOTIFY_SETTINGS }),
    now: clock.now,
    schedule: clock.schedule,
    autonomous: () => false,
    focus: () => ({ window: true, cockpit: false }),
    chime: (c) => void chimes.push(c),
    notAvailable: () => undefined,
    activeMode: () => active.mode,
  };
  return { svc: new NotifyService(deps), clock, toasts, chimes, active };
}

const needsYou = { type: 'mentioned' as const, text: 'G. Hopper asked you something on BILL-14.', item: 'BILL-14', tone: 'needs_you' as const };

test('a PO notification raised while Dev is active makes no toast and no tone, is not in the Dev bell, and is counted for PO', () => {
  const t = build('dev');
  t.svc.raise({ ...needsYou, mode: 'po' });
  assert.equal(t.toasts.length, 0);
  assert.equal(t.chimes.length, 0);
  assert.equal(t.svc.unread, 0);
  assert.equal(t.svc.list().length, 0);
  assert.equal(t.svc.view().total, 0);
  assert.equal(t.svc.countFor('po'), 1);
  assert.equal(t.svc.countFor('dev'), 0);
});

test('a Dev notification raised while PO is active is held the same way', () => {
  const t = build('po');
  t.svc.raise({ ...needsYou, item: 'ABC-1' });
  t.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  assert.equal(t.toasts.length, 0);
  assert.equal(t.svc.unread, 0);
  assert.equal(t.svc.countFor('dev'), 2);
  assert.equal(t.svc.countFor('po'), 0);
});

test('the active mode still toasts and counts as before', () => {
  const t = build('po');
  t.svc.raise({ ...needsYou, mode: 'po' });
  assert.equal(t.toasts.length, 1);
  assert.equal(t.svc.unread, 1);
  assert.equal(t.svc.countFor('po'), 1);
});

test('switching mode shows the held entries in the bell without toasting them, and holds the other mode\'s', () => {
  const t = build('dev');
  t.svc.raise({ ...needsYou, mode: 'po' });
  t.svc.raise({ ...needsYou, item: 'ABC-1', text: 'Dev one.' });
  assert.equal(t.toasts.length, 1, 'only the Dev one toasted');
  t.active.mode = 'po';
  t.svc.modeChanged();
  assert.equal(t.toasts.length, 1, 'nothing is toasted late');
  assert.deepEqual(t.svc.list().map((e) => e.item), ['BILL-14']);
  assert.equal(t.svc.unread, 1);
  assert.equal(t.svc.countFor('dev'), 1);
});

test('reading everything or clearing the bell in one mode leaves the other mode\'s entries alone', () => {
  const t = build('dev');
  t.svc.raise({ ...needsYou, mode: 'po' });
  t.svc.raise({ ...needsYou, item: 'ABC-1' });
  t.svc.markAllRead();
  assert.equal(t.svc.countFor('dev'), 0);
  assert.equal(t.svc.countFor('po'), 1, 'the PO entry is still unread');
  t.svc.clearAll();
  assert.equal(t.svc.countFor('po'), 1, 'and still there');
  t.active.mode = 'po';
  assert.equal(t.svc.list().length, 1);
});

test('the same item raised in both modes coalesces separately', () => {
  const t = build('dev');
  t.svc.ingest([ev('new_comment', { kind: 'ticket', item: 'ABC-101' })], 'dev');
  t.svc.ingest([ev('new_comment', { kind: 'ticket', item: 'ABC-101', summary: 'PO side.' })], 'po');
  t.clock.advance(1000);
  t.svc.ingest([ev('new_comment', { kind: 'ticket', item: 'ABC-101', summary: 'PO again.' })], 'po');
  assert.equal(t.svc.countFor('dev'), 1);
  assert.equal(t.svc.countFor('po'), 1, 'two PO events, one PO entry');
});

test('without a wired mode every entry shows, as in 2.2.x', () => {
  const r = rig();
  r.svc.raise({ ...needsYou, mode: 'po' });
  assert.equal(r.svc.unread, 1);
  assert.equal(r.svc.list().length, 1);
});

test('ModeScoped keeps one value per mode and never mixes them', () => {
  const s = new ModeScoped(() => ({ items: [] as string[] }));
  s.for('dev').items.push('ABC-1');
  s.for('po').items.push('SHOP-1');
  assert.deepEqual(s.all(), { dev: { items: ['ABC-1'] }, po: { items: ['SHOP-1'] } });
  assert.equal(otherMode('dev'), 'po');
  assert.equal(otherMode('po'), 'dev');
});

test('Toggle rules stand: the person\'s own switch passes a pending decision, a running task refuses it; held notifications never reach the sidecar', async () => {
  const sidecar = new FakeModeSidecar();
  const engine = new ModeEngine(sidecar, new FakeModeStore());
  const t = build('dev');
  t.svc.raise({ ...needsYou, mode: 'po' }); // a held PO notification is only a count: it asks the sidecar nothing
  assert.equal(sidecar.calls.length, 0);
  const lastParams = (): unknown => sidecar.calls[sidecar.calls.length - 1]!.params;
  sidecar.respond('mode/set', { ok: true, mode: 'po' });
  assert.equal((await engine.setMode('po', { byPerson: true })).ok, true);
  assert.deepEqual(lastParams(), { mode: 'po', byPerson: true }, 'the person\'s switch is marked so a pending decision does not hold it');
  assert.equal(engine.mode, 'po');
  sidecar.respond('mode/set', { ok: false, mode: 'po', reason: 'task_running', message: 'A task is running.' });
  const refused = await engine.setMode('dev', { byPerson: true });
  assert.equal(refused.reason, 'task_running');
  assert.equal(engine.mode, 'po', 'a running task still holds the toggle');
  sidecar.respond('mode/set', { ok: false, mode: 'po', reason: 'decision_pending', message: 'A decision is pending.' });
  assert.equal((await engine.setMode('dev')).ok, false, 'a non-person switch is still held by a pending decision');
  assert.deepEqual(lastParams(), { mode: 'dev' });
});
