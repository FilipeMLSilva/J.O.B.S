// B2b M4(b): an SLA turning red uses the needs-you toast group; the other ITSM changes keep the groups they had.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClock, FakeCommands, rig } from '../notify/fakes.js';
import { MemoryHistoryStore } from '../notify/history.js';
import { NotifyService } from '../notify/service.js';
import { DEFAULT_NOTIFY_SETTINGS, type NotifyDeps, type Toast } from '../notify/types.js';
import { toneGroupOf } from '../notify/types.js';
import type { ItsmChange } from './diff.js';
import { itsmNotification } from './notifyMap.js';
import { recordChanges } from './diff.js';
import type { ItsmRecord, ItsmSla } from './types.js';

const NOW = Date.UTC(2026, 10, 16, 14, 30);
const change = (o: Partial<ItsmChange>): ItsmChange => ({ kind: 'sla', number: 'INC0012345', sysId: 'a'.repeat(32), title: 'Checkout times out', text: 'INC0012345: its SLA is now red (82%, 38 min left)', tone: 'needs_you', at: NOW, ...o });
const sla = (pct: number): ItsmSla => ({ name: 'Resolution', percentage: pct, breached: false, stage: 'in_progress', plannedEnd: NOW + 38 * 60_000 });
const rec = (pct: number): ItsmRecord => ({ sysId: 'a'.repeat(32), number: 'INC0012345', table: 'incident', className: 'Incident', shortDescription: 'Checkout times out', state: { value: '2', label: 'In Progress' }, assignedToMe: true, inMyGroup: false, watching: false, openedByMe: false, updatedAt: '', modCount: 1, sla: [sla(pct)] });

test('an SLA turning red is in the needs-you group; yellow, grey and other status moves are updates', () => {
  const red = itsmNotification(change({}));
  assert.equal(toneGroupOf({ type: red.type, tone: red.tone ?? 'info' }), 'needs_you');
  const yellow = itsmNotification(change({ tone: 'info', text: 'INC0012345: its SLA is now yellow' }));
  assert.equal(toneGroupOf({ type: yellow.type, tone: yellow.tone ?? 'info' }), 'updates');
  const moved = itsmNotification(change({ kind: 'state', tone: 'info' }));
  assert.equal(toneGroupOf({ type: moved.type, tone: moved.tone ?? 'info' }), 'updates');
});

test('the diff raises the red change with the needs_you tone and the yellow one with info', () => {
  const toRed = recordChanges(rec(60), rec(80), NOW).find((c) => c.kind === 'sla')!;
  const toYellow = recordChanges(rec(20), rec(55), NOW).find((c) => c.kind === 'sla')!;
  assert.equal(toRed.tone, 'needs_you');
  assert.equal(toYellow.tone, 'info');
  assert.equal(toneGroupOf({ type: itsmNotification(toRed).type, tone: toRed.tone }), 'needs_you');
  assert.equal(toneGroupOf({ type: itsmNotification(toYellow).type, tone: toYellow.tone }), 'updates');
});

test('through the notification service: the red SLA toasts by default, the yellow one waits in the tray', () => {
  const r = rig();
  r.svc.raise(itsmNotification(change({})));
  assert.equal(r.toasts.length, 1, 'the needs-you group toasts');
  const quiet = rig();
  quiet.svc.raise(itsmNotification(change({ tone: 'info', text: 'INC0012345: its SLA is now yellow (55%)' })));
  assert.equal(quiet.toasts.length, 0, 'an update is held for the tray');
});

test('the item the toast opens is the ITSM row', () => {
  const n = itsmNotification(change({}));
  assert.deepEqual(n.target, { command: 'jobs.cockpit.select', args: { id: 'itsm:INC0012345' }, kind: 'ticket', item: 'INC0012345' });
});

// B2c M4(a): ITSM notifications raise in PO mode too (B2a's raiseItsm set no mode, so PO held every ITSM toast).
function modalRig(active: { mode: 'dev' | 'po' }) {
  const clock = new FakeClock();
  const toasts: Toast[] = [];
  const svc = new NotifyService({
    toasts: { show: (t) => void toasts.push(t) },
    history: new MemoryHistoryStore([]),
    commands: new FakeCommands(),
    settings: () => ({ ...DEFAULT_NOTIFY_SETTINGS }),
    now: clock.now,
    schedule: clock.schedule,
    autonomous: () => false,
    focus: () => ({ window: false, cockpit: false }),
    chime: () => undefined,
    itemState: () => undefined,
    notAvailable: () => undefined,
    activeMode: () => active.mode,
  } as NotifyDeps);
  return { svc, toasts };
}

test('an ITSM toast is raised in Dev mode and in PO mode (the entry carries the mode it was read in)', () => {
  for (const mode of ['dev', 'po'] as const) {
    const m = modalRig({ mode });
    m.svc.raise(itsmNotification(change({}), mode));
    assert.equal(m.toasts.length, 1, `${mode}: toasted`);
    assert.equal(m.svc.countFor(mode), 1);
  }
});

test('mutation guard: a PO-mode ITSM entry WITHOUT the mode is held (what B2a did), so the mode argument is what makes PO toast', () => {
  const m = modalRig({ mode: 'po' });
  m.svc.raise(itsmNotification(change({}))); // no mode: a dev entry while the person is in PO
  assert.equal(m.toasts.length, 0, 'held');
  assert.equal(itsmNotification(change({}), 'po').mode, 'po');
  assert.equal(itsmNotification(change({}), 'dev').mode, undefined, 'dev keeps what every earlier build raised');
});
