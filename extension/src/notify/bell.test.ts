//

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { readNotifySettings } from './settings.js';
import { describeNotifyStatus, notifyStatus, setNotifyStatusProvider } from './status.js';
import { NOTIFY_TYPES } from './types.js';

const manifest = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8')) as {
  contributes: { configuration: { properties: Record<string, { default?: unknown; scope?: string; markdownDescription?: string; order?: number }> }; commands: { command: string }[]; menus: { commandPalette: { command: string; when?: string }[] } };
};
const props = manifest.contributes.configuration.properties;

test('the manifest has the tone switches, the focus hold and the chime switches with their defaults, each with a markdownDescription; the 2.1 master is gone', () => {
  assert.equal(props['jobs.notify.toasts'], undefined, 'replaced by the tone switches');
  const expected: Record<string, unknown> = {
    'jobs.notify.toastNeedsYou': true,
    'jobs.notify.updatesTrayOnly': true,
    'jobs.notify.autonomousHistoryOnly': true,
    'jobs.notify.holdWhileFocused': true,
    'jobs.inbox.sound': true,
    'jobs.notify.chimeWhileFocused': false,
  };
  for (const [k, v] of Object.entries(expected)) {
    assert.equal(props[k]!.default, v, k);
    assert.ok((props[k]!.markdownDescription ?? '').length > 40, `${k} has a markdownDescription`);
  }
  assert.equal(props['jobs.notify.chimeWhileFocused']!.default, false, 'a separate switch, off by default (design/2.2 README, decision 8)');
  for (const t of NOTIFY_TYPES) {
    const p = props[`jobs.notify.types.${t}`];
    assert.ok(p, `jobs.notify.types.${t} is in package.json`);
    assert.equal(p.default, true);
    assert.ok((p.markdownDescription ?? '').length > 30);
    assert.match(p.markdownDescription ?? '', /not raised at all/, `${t}: off means not raised at all`);
  }
  for (const k of ['jobs.notify.coalesceSeconds', 'jobs.notify.historyMax', 'jobs.notify.historyDays']) assert.ok(props[k]!.markdownDescription, k);
  assert.equal(props['jobs.notify.coalesceSeconds']!.default, 60);
  assert.equal(props['jobs.notify.historyMax']!.default, 500);
  assert.equal(props['jobs.notify.historyDays']!.default, 30);
});

test('the five jobs.autonomous.skip.* switches are off by default, application scope, and say it is the user\'s risk and that it never merges; the old single key is not registered', () => {
  assert.equal(props['jobs.autonomous'], undefined, 'VS Code cannot hold jobs.autonomous and jobs.autonomous.skip.* together');
  for (const gate of ['planning', 'validation', 'docs', 'commitPush', 'pr']) {
    const a = props[`jobs.autonomous.skip.${gate}`]!;
    assert.equal(a.default, false, gate);
    assert.equal(a.scope, 'application', gate);
    assert.match(a.markdownDescription ?? '', /accountable/, gate);
    assert.match(a.markdownDescription ?? '', /never merges/, gate);
    assert.match(a.markdownDescription ?? '', /guard/, gate);
  }
});

test('the settings reader: defaults, toggles, the 2.1 master as a fallback, and clamps', () => {
  const d = readNotifySettings(() => undefined);
  assert.deepEqual([d.toastNeedsYou, d.updatesTrayOnly, d.autonomousHistoryOnly, d.holdWhileFocused, d.chime, d.chimeWhileFocused, d.coalesceSeconds, d.historyMax, d.historyDays, d.types], [true, true, true, true, true, false, 60, 500, 30, {}]);
  const s = readNotifySettings((k) => ({ 'notify.toastNeedsYou': true, 'notify.updatesTrayOnly': false, 'notify.holdWhileFocused': false, 'inbox.sound': false, 'notify.chimeWhileFocused': true, 'notify.types.ci_passed': false, 'notify.types.run_stopped': false, 'notify.historyMax': 9999, 'notify.historyDays': 900, 'notify.coalesceSeconds': -4 })[k]);
  assert.deepEqual([s.updatesTrayOnly, s.holdWhileFocused, s.chime, s.chimeWhileFocused], [false, false, false, true]);
  assert.deepEqual(s.types, { ci_passed: false, run_stopped: false });
  assert.deepEqual([s.historyMax, s.historyDays, s.coalesceSeconds], [500, 30, 0]);
  assert.equal(readNotifySettings((k) => (k === 'notify.toasts' ? false : undefined)).toastNeedsYou, false, 'a 2.1 jobs.notify.toasts = false still turns the Needs you toast off');
});

test('the Settings page is generated from the manifest, so the tone switches come first in the Notifications group (their `order`)', () => {
  const order = ['jobs.notify.toastNeedsYou', 'jobs.notify.updatesTrayOnly', 'jobs.notify.autonomousHistoryOnly', 'jobs.notify.holdWhileFocused', 'jobs.inbox.sound', 'jobs.notify.chimeWhileFocused'].map((k) => props[k]!.order);
  // `order` is the group's block (thousands, the Settings page's group order, so VS Code's own Settings keep each group together) + the place in it
  const base = Math.floor(order[0]! / 1000) * 1000;
  assert.deepEqual(order, [1, 2, 3, 4, 5, 6].map((n) => base + n));
});

test('the commands that opened the cut screens are still contributed, and the two that only led to a cut screen are hidden from the palette', () => {
  const ids = new Set(manifest.contributes.commands.map((c) => c.command));
  for (const id of ['jobs.notifications.open', 'jobs.notifications.clearAll', 'jobs.openPrs', 'jobs.openTickets', 'jobs.prs.open', 'jobs.tickets.open', 'jobs.openInbox', 'jobs.openBoard', 'jobs.openHome', 'jobs.openPipeline', 'jobs.prs.refresh', 'jobs.tickets.refresh']) assert.ok(ids.has(id), id);
  for (const id of ['jobs.openHome', 'jobs.openPipeline']) assert.ok(manifest.contributes.menus.commandPalette.some((m) => m.command === id && m.when === 'false'), `${id} hidden from the palette`);
});

test('chat and the session context read the status without touching the service', () => {
  assert.deepEqual(notifyStatus(), { unread: 0, autonomous: false, recent: [] });
  setNotifyStatusProvider(() => ({ unread: 2, autonomous: true, recent: ['a', 'b'] }));
  assert.match(describeNotifyStatus(notifyStatus()), /2 unread notifications; autonomous mode is ON/);
  setNotifyStatusProvider(() => {
    throw new Error('boom');
  });
  assert.equal(notifyStatus().unread, 0, 'a provider that throws reads as quiet');
  setNotifyStatusProvider(undefined);
});
