// Stage H1: the toast service, the bell and its history.

import { EarlyMessages, quietNativeNotifications, type NativeWindow } from './native.js';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { EVENT_TYPES } from '../inbox/feedTypes.js';
import { CMD_PRS_DISPATCH_REVIEW, CMD_PRS_OPEN, CMD_PRS_RECHECK, CMD_TICKETS_OPEN } from './actions.js';
import { ev, PR, rig } from './fakes.js';
import { groupByDay, prune } from './history.js';
import { laneFor, stoppedFor } from './completion.js';
import { TYPE_LABEL } from './actions.js';
import { isAutonomousEntry, NOTIFY_TYPES, TONE_GROUPS, toneGroupOf, type NotifyEntry } from './types.js';

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

test('every Inbox event type raises a toast when the silent switches are off, including "comment I made was addressed"', () => {
  for (const type of EVENT_TYPES) {
    const r = rig({ updatesTrayOnly: false, autonomousHistoryOnly: false });
    const ticket = type === 'ticket_added' || type === 'status_changed' || type === 'assigned';
    r.svc.ingest([ev(type, ticket ? { kind: 'ticket' } : {})]);
    assert.equal(r.toasts.length, 1, `${type} raised ${r.toasts.length} toast(s)`);
    assert.ok(r.toasts[0]!.buttons.some((b) => b.id === 'open'), `${type} toast opens its viewer`);
  }
  assert.ok(EVENT_TYPES.includes('comment_addressed'));
});

test('a toast opens the matching item, focused in the cockpit, by command id only', async () => {
  const r = rig({ updatesTrayOnly: false, autonomousHistoryOnly: false });
  r.commands.registered.add(CMD_PRS_OPEN).add(CMD_TICKETS_OPEN);
  r.svc.ingest([ev('new_comment'), ev('ticket_added', { kind: 'ticket', item: 'ABC-101' })]);
  const [pr, ticket] = r.toasts;
  r.svc.activate(pr!.entryId, 'open');
  r.svc.activate(ticket!.entryId, 'open');
  await flush();
  assert.deepEqual(r.commands.calls, [
    { command: CMD_PRS_OPEN, args: { repo: 'ghe.example.test/acme/widget-api', number: 12 } },
    { command: CMD_TICKETS_OPEN, args: { key: 'ABC-101' } },
  ]);
});

test('a command that is not registered yet says "not available yet" and nothing else happens', async () => {
  const r = rig();
  r.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  r.svc.activate(r.toasts[0]!.entryId, 'open');
  await flush();
  assert.equal(r.commands.calls.length, 0);
  assert.match(r.said.join('\n'), /not available yet/);
});

test('a burst for one PR inside the window is one entry, one toast now and one trailing toast', () => {
  const r = rig({ updatesTrayOnly: false, autonomousHistoryOnly: false });
  r.svc.ingest([ev('new_commits')]);
  assert.equal(r.toasts.length, 1);
  r.clock.advance(10_000);
  r.svc.ingest([ev('new_comment')]);
  r.clock.advance(10_000);
  r.svc.ingest([ev('ci_failed', { tone: 'needs_you' })]);
  assert.equal(r.toasts.length, 1, 'nothing more while the window is open');
  assert.equal(r.svc.list().length, 1, 'one history entry for the burst');
  r.clock.advance(40_000);
  assert.equal(r.toasts.length, 2, 'one trailing toast when the window closes');
  assert.match(r.toasts[1]!.text, /^3 updates on PR #12/);
  assert.equal(r.svc.entry(r.toasts[1]!.entryId)!.count, 3);
});

test('events of one poll for one PR are one toast', () => {
  const r = rig();
  r.svc.ingest([ev('new_commits'), ev('new_comment'), ev('ci_failed')]);
  assert.equal(r.toasts.length, 1);
  assert.match(r.toasts[0]!.text, /3 updates on PR #12/);
});

test('after the window, the next event is a fresh toast; another item is never merged in', () => {
  const r = rig({ updatesTrayOnly: false, autonomousHistoryOnly: false });
  r.svc.ingest([ev('new_commits')]);
  r.svc.ingest([ev('new_commits', { item: 'ghe.example.test/acme/widget-api#99' })]);
  assert.equal(r.toasts.length, 2);
  r.clock.advance(61_000);
  r.svc.ingest([ev('new_comment')]);
  assert.equal(r.toasts.length, 3);
  assert.equal(r.svc.list().length, 3);
});

test('jobs.notify.toastNeedsYou off: no toast, the bell still counts', () => {
  const r = rig({ toastNeedsYou: false });
  r.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  assert.equal(r.toasts.length, 0);
  assert.equal(r.svc.unread, 1);
});

test('a per-type toggle drops that type only: it is not raised at all, not even in the history', () => {
  const r = rig({ types: { ci_passed: false }, ...{ updatesTrayOnly: false } });
  r.svc.ingest([ev('ci_passed'), ev('approved', { item: 'ghe.example.test/acme/widget-api#2', tone: 'good_news' })]);
  assert.equal(r.toasts.length, 1);
  assert.match(r.toasts[0]!.text, /approved/);
  assert.equal(r.svc.list().length, 1, 'the kind that is off was never raised');
  assert.equal(r.svc.raise({ type: 'ci_passed', text: 'x' }), undefined, 'raise() drops it too');
});

test('a review request carries Dispatch Review; when it finishes a follow-up toast arrives', async () => {
  const r = rig();
  r.commands.registered.add(CMD_PRS_DISPATCH_REVIEW).add(CMD_PRS_OPEN);
  r.commands.results.set(CMD_PRS_DISPATCH_REVIEW, { status: 'ok', draftReady: true });
  r.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  const t = r.toasts[0]!;
  assert.deepEqual(t.buttons.map((b) => b.id), ['dispatch-review', 'open']);
  r.svc.activate(t.entryId, 'dispatch-review');
  await flush();
  assert.deepEqual(r.commands.calls[0], { command: CMD_PRS_DISPATCH_REVIEW, args: { repo: 'ghe.example.test/acme/widget-api', number: 12 } });
  assert.equal(r.toasts.length, 2);
  assert.match(r.toasts[1]!.text, /Review draft ready for #12: approve to post/);
});

test('in autonomous mode the follow-up says the review was sent', async () => {
  const r = rig({ updatesTrayOnly: false, autonomousHistoryOnly: false });
  r.autonomous.on = true;
  r.commands.registered.add(CMD_PRS_DISPATCH_REVIEW);
  r.commands.results.set(CMD_PRS_DISPATCH_REVIEW, { status: 'ok', posted: true });
  r.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  r.svc.activate(r.toasts[0]!.entryId, 'dispatch-review');
  await flush();
  assert.match(r.toasts[1]!.text, /Review sent for #12/);
  assert.equal(r.svc.entry(r.toasts[1]!.entryId)!.autonomous, true);
});

test('comment_addressed offers Re-check', () => {
  const r = rig({ updatesTrayOnly: false, autonomousHistoryOnly: false });
  r.svc.ingest([ev('comment_addressed', { tone: 'needs_you', summary: '1 of your comments on #12 looks addressed (a new commit).' })]);
  assert.deepEqual(r.toasts[0]!.buttons.map((b) => b.id), ['recheck', 'open']);
  assert.equal(r.svc.entry(r.toasts[0]!.entryId)!.actions[0]!.command, CMD_PRS_RECHECK);
});

test('a failed background action is told, not thrown', async () => {
  const r = rig();
  r.commands.registered.add(CMD_PRS_DISPATCH_REVIEW);
  r.commands.results.set(CMD_PRS_DISPATCH_REVIEW, { status: 'failed', detail: 'gh said no' });
  r.svc.ingest([ev('review_requested')]);
  r.svc.activate(r.toasts[0]!.entryId, 'dispatch-review');
  await flush();
  assert.match(r.toasts[1]!.text, /did not finish: gh said no/);
});

// ---- the bell -------------------------------------------------------------------

test('unread counts entries; opening the history marks them read; clear one, clear all', () => {
  const r = rig();
  r.svc.ingest([ev('new_comment'), ev('new_commits', { item: 'ghe.example.test/acme/widget-api#2' })]);
  assert.equal(r.svc.unread, 2);
  r.svc.markAllRead();
  assert.equal(r.svc.unread, 0);
  assert.equal(r.svc.list().length, 2);
  r.svc.clear(r.svc.list()[0]!.id);
  assert.equal(r.svc.list().length, 1);
  r.svc.clearAll();
  assert.equal(r.svc.list().length, 0);
});

test('the history is capped at 500 entries and at 30 days', () => {
  const now = Date.UTC(2026, 9, 8, 12);
  const mk = (i: number, ageDays: number): NotifyEntry => ({
    id: `e${i}`, at: now - ageDays * 86_400_000, lastAt: now - ageDays * 86_400_000 - i, type: 'new_comment', types: ['new_comment'], tone: 'info', text: `t${i}`, lines: [], count: 1, item: '', title: '', actions: [], read: true,
  });
  const many = Array.from({ length: 600 }, (_, i) => mk(i, 0));
  const kept = prune(many, now, 500, 30);
  assert.equal(kept.length, 500);
  assert.equal(kept[0]!.id, 'e0', 'newest first');
  assert.deepEqual(prune([mk(1, 29), mk(2, 31)], now, 500, 30).map((e) => e.id), ['e1']);
});

test('the history loads from disk, survives a new service, and prunes on load', async () => {
  const old: NotifyEntry = { id: 'old', at: 0, lastAt: 0, type: 'merged', types: ['merged'], tone: 'info', text: 'ancient', lines: [], count: 1, item: '', title: '', actions: [], read: true };
  const r = rig({}, { initial: [old] });
  await r.svc.load();
  assert.equal(r.svc.list().length, 0, 'older than 30 days is gone');
  r.svc.ingest([ev('new_comment')]);
  await flush();
  assert.equal(r.store.saved.length, 1, 'saved to disk');
});

test('the history is grouped by day, newest first', () => {
  const now = Date.UTC(2026, 9, 8, 12);
  const at = (h: number): NotifyEntry => ({ id: `h${h}`, at: now - h * 3_600_000, lastAt: now - h * 3_600_000, type: 'new_comment', types: ['new_comment'], tone: 'info', text: '', lines: [], count: 1, item: '', title: '', actions: [], read: true });
  const groups = groupByDay([at(1), at(30), at(2), at(80)], now);
  assert.equal(groups[0]!.label, 'Today');
  assert.deepEqual(groups[0]!.entries.map((e) => e.id).slice(0, 2), ['h1', 'h2']);
  assert.equal(groups[1]!.label, 'Yesterday');
  assert.ok(groups.length >= 3);
});

test('a replayed entry opens the same target with the same quick actions', async () => {
  const r = rig();
  r.commands.registered.add(CMD_PRS_OPEN).add(CMD_PRS_DISPATCH_REVIEW);
  r.states.set(PR, { state: 'open', live: true });
  r.svc.ingest([ev('review_requested')]);
  const entry = r.svc.list()[0]!;
  const view = r.svc.replay(entry.id)!;
  assert.deepEqual(view.buttons.map((b) => [b.id, b.enabled]), [['open', true], ['dispatch-review', true], ['open-chat', true]]);
  assert.equal(view.staleNote, undefined);
  r.svc.activate(entry.id, 'open');
  await flush();
  assert.equal(r.commands.calls[0]!.command, CMD_PRS_OPEN);
});

test('a replayed entry whose PR was merged since says so and disables the quick action', async () => {
  const r = rig();
  r.commands.registered.add(CMD_PRS_OPEN).add(CMD_PRS_DISPATCH_REVIEW);
  r.states.set(PR, { state: 'open', live: true });
  r.svc.ingest([ev('review_requested')]);
  r.states.set(PR, { state: 'merged', live: false });
  const entry = r.svc.list()[0]!;
  const view = r.svc.replay(entry.id)!;
  assert.match(view.staleNote ?? '', /it was open, it is now merged/);
  const quick = view.buttons.find((b) => b.id === 'dispatch-review')!;
  assert.equal(quick.enabled, false);
  assert.match(quick.why ?? '', /merged/);
  r.svc.activate(entry.id, 'dispatch-review');
  await flush();
  assert.equal(r.commands.calls.length, 0, 'the stale action never ran');
  assert.match(r.said.join('\n'), /merged/);
});

// ---- never blocks ---------------------------------------------------------------

test('NEVER BLOCKS: events arriving while a pipeline runs leave it untouched', async () => {
  // A pipeline stand-in: it awaits its own gate and counts how far it got. Nothing the service has can reach it.
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const progress: string[] = [];
  const pipeline = (async () => {
    progress.push('setup');
    await gate;
    progress.push('writer');
    await flush();
    progress.push('verified');
    return 'delivered' as const;
  })();
  const r = rig();
  r.commands.registered.add(CMD_PRS_DISPATCH_REVIEW).add(CMD_PRS_OPEN);
  r.commands.hold = new Promise<void>(() => undefined); // a quick action whose command never returns
  const started = Date.now();
  for (let i = 0; i < 50; i++) {
    r.svc.ingest([ev('review_requested', { item: `ghe.example.test/acme/widget-api#${i}`, tone: 'needs_you' })]);
  }
  r.svc.activate(r.toasts[0]!.entryId, 'dispatch-review'); // returns at once even though the command hangs
  r.svc.activate(r.toasts[1]!.entryId, 'open');
  assert.ok(Date.now() - started < 1000, 'ingest and activate return without waiting for anything');
  assert.deepEqual(progress, ['setup'], 'the pipeline is exactly where it was');
  release();
  assert.equal(await pipeline, 'delivered');
  assert.deepEqual(progress, ['setup', 'writer', 'verified']);
});

test('NEVER BLOCKS: a toast port that throws does not fail the caller', () => {
  const r = rig();
  (r.svc as unknown as { deps: { toasts: { show(): void } } }).deps.toasts = {
    show: () => {
      throw new Error('window is gone');
    },
  };
  assert.doesNotThrow(() => r.svc.ingest([ev('ci_failed', { tone: 'needs_you' })]));
  assert.equal(r.svc.unread, 1, 'the bell still has it');
});

test('NEVER BLOCKS: ToastPort.show returns void, and the notify folder cannot reach a pipeline', () => {
  const dir = __dirname;
  const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'fakes.ts' && !/^register/.test(f));
  assert.ok(files.length >= 4);
  for (const f of files) {
    const text = readFileSync(join(dir, f), 'utf8');
    for (const m of text.matchAll(/from '(\.\.\/[^']+)'/g)) {
      assert.doesNotMatch(m[1]!, /^\.\.\/(devagent|live|lock|mode|po|review|adhoc|chat|lmtools)\//, `${f} imports ${m[1]}: a notification must not be able to touch a pipeline, chat or edit`);
    }
  }
  const types = readFileSync(join(dir, 'types.ts'), 'utf8');
  assert.match(types, /interface ToastPort \{\s*show\(toast: Toast\): void;/);
});

// ---- toasts by tone ---------------------------------------------------------------------------------------------------------

const toneRig = (over = {}) => rig(over);

test('Tone policy: Needs you toasts; updates and what J.O.B.S did go to the tray silently; each can be turned loud', () => {
  const r = toneRig();
  r.svc.ingest([ev('changes_requested', { tone: 'needs_you' })]);
  r.svc.ingest([ev('approved', { item: 'ghe.example.test/acme/widget-api#2', tone: 'good_news' })]);
  r.svc.raise({ type: 'autonomous', text: 'Autonomous: push (ABC-101). pushed', autonomous: true });
  assert.deepEqual(r.toasts.map((t) => t.text), ['changes_requested on the item.'], 'only Needs you toasted');
  assert.equal(r.svc.unread, 3, 'all three are in the tray');
  const loud = toneRig({ updatesTrayOnly: false, autonomousHistoryOnly: false });
  loud.svc.ingest([ev('approved', { tone: 'good_news' })]);
  loud.svc.raise({ type: 'autonomous', text: 'did it', autonomous: true });
  assert.equal(loud.toasts.length, 2);
});

test('Tone groups: the kinds of Needs you, and a failed follow-up is Needs you too', () => {
  for (const t of ['review_requested', 'changes_requested', 'ci_failed', 'mentioned', 'completion', 'run_stopped'] as const) {
    assert.equal(toneGroupOf({ type: t, tone: 'info' }), 'needs_you', t);
  }
  for (const t of ['approved', 'merged', 'closed', 'new_commits', 'ci_passed', 'status_changed', 'ticket_added', 'new_comment', 'comment_addressed', 'assigned'] as const) {
    assert.equal(toneGroupOf({ type: t, tone: 'good_news' }), 'updates', t);
  }
  assert.equal(toneGroupOf({ type: 'followup', tone: 'good_news' }), 'updates');
  assert.equal(toneGroupOf({ type: 'followup', tone: 'needs_you' }), 'needs_you', 'a follow-up that failed or waits for approval is the person\'s turn');
  assert.equal(toneGroupOf({ type: 'autonomous', tone: 'info' }), 'updates', '18.4: no third group; what J.O.B.S did sits under Updates');
  assert.equal(toneGroupOf({ type: 'review_requested', tone: 'needs_you', autonomous: true }), 'updates', 'what J.O.B.S did itself is an update with an autonomous tag');
  assert.equal(isAutonomousEntry({ type: 'review_requested', autonomous: true }), true);
  assert.equal(isAutonomousEntry({ type: 'review_requested' }), false);
  assert.deepEqual([...TONE_GROUPS], ['needs_you', 'updates']);
  assert.equal(NOTIFY_TYPES.length, 18, 'the 17 kinds of 2.1 and run_stopped');
});

test('A silent update that becomes Needs you inside the window toasts at once, then the trailing toast covers the rest', () => {
  const r = toneRig();
  r.svc.ingest([ev('new_commits')]);
  assert.equal(r.toasts.length, 0, 'an update is silent');
  r.clock.advance(5_000);
  r.svc.ingest([ev('ci_failed', { tone: 'needs_you' })]);
  assert.equal(r.toasts.length, 1, 'the entry is Needs you now: it toasts at once');
  assert.equal(r.svc.list().length, 1, 'still one record for the item');
  r.clock.advance(5_000);
  r.svc.ingest([ev('new_comment')]);
  r.clock.advance(60_000);
  assert.equal(r.toasts.length, 2, 'one trailing toast');
});

test('No toast while the cockpit is focused (the bell and the row dot are enough); toasts return when it is not', () => {
  const r = toneRig();
  r.focus.window = true;
  r.focus.cockpit = true;
  r.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  assert.equal(r.toasts.length, 0, 'held back');
  assert.equal(r.svc.unread, 1, 'but in the tray');
  r.focus.cockpit = false;
  r.svc.ingest([ev('review_requested', { tone: 'needs_you', item: 'ghe.example.test/acme/widget-api#2' })]);
  assert.equal(r.toasts.length, 1);
  const off = toneRig({ holdWhileFocused: false });
  off.focus.window = true;
  off.focus.cockpit = true;
  off.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  assert.equal(off.toasts.length, 1, 'with the hold switched off the toast shows even while the cockpit is focused');
});

test('The chime: with a toast while the window is looked at; once per burst; while the cockpit is focused only when chimeWhileFocused is on', () => {
  const r = toneRig({ updatesTrayOnly: false });
  r.focus.window = true;
  r.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  assert.deepEqual(r.chimes, ['needs_you']);
  r.clock.advance(5_000);
  r.svc.ingest([ev('new_comment')]);
  r.clock.advance(60_000);
  assert.deepEqual(r.chimes, ['needs_you'], 'the trailing toast of the burst is quiet: once per burst');
  const quiet = toneRig();
  quiet.focus.window = false;
  quiet.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  assert.equal(quiet.toasts.length, 1);
  assert.deepEqual(quiet.chimes, [], 'a window nobody is looking at stays silent (VISION speaks only while you look)');
  const held = toneRig();
  held.focus.window = true;
  held.focus.cockpit = true;
  held.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  assert.deepEqual(held.chimes, [], 'chime-while-focused defaults off');
  const keep = toneRig({ chimeWhileFocused: true });
  keep.focus.window = true;
  keep.focus.cockpit = true;
  keep.svc.ingest([ev('approved', { tone: 'good_news' }), ev('review_requested', { tone: 'needs_you', item: 'ghe.example.test/acme/widget-api#3' })]);
  assert.deepEqual(keep.chimes, ['needs_you'], 'the audible cue survives the held toast, once');
  assert.equal(keep.toasts.length, 0);
  const off = toneRig({ chime: false, chimeWhileFocused: true });
  off.focus.window = true;
  off.svc.ingest([ev('review_requested', { tone: 'needs_you' })]);
  assert.deepEqual(off.chimes, [], 'the chime switch is the master');
});

test('run_stopped: a run that stops in Needs you is its own kind: toasts, carries Resume, lands on the ticket in the cockpit', async () => {
  const r = toneRig();
  r.commands.registered.add('jobs.cockpit.select').add('jobs.devAgent');
  const entry = r.svc.raise(stoppedFor('abc-7', 'The checks still fail after 2 retries.', 'Checks'))!;
  assert.equal(entry.type, 'run_stopped');
  assert.equal(toneGroupOf(entry), 'needs_you');
  assert.match(entry.text, /^ABC-7 stopped at Checks and waits for you: The checks still fail/);
  assert.equal(r.toasts.length, 1);
  assert.deepEqual(r.toasts[0]!.buttons.map((b) => b.label), ['Resume', 'Open']);
  r.svc.activate(entry.id, 'open');
  await flush();
  assert.deepEqual(r.commands.calls[0], { command: 'jobs.cockpit.select', args: { key: 'ABC-7' } });
  assert.equal(TYPE_LABEL.run_stopped, 'A run stopped');
  const off = toneRig({ types: { run_stopped: false } });
  assert.equal(off.svc.raise(stoppedFor('ABC-7', 'x')), undefined, 'the kind can be switched off: not raised at all');
  assert.equal(off.svc.unread, 0);
});

test('markRead reads the notifications of one item, not the rest', () => {
  const r = toneRig();
  r.svc.ingest([ev('new_comment'), ev('new_commits', { item: 'ghe.example.test/acme/widget-api#2' })]);
  const [a, b] = r.svc.list();
  assert.equal(r.svc.markRead([a!.id]), 1);
  assert.equal(r.svc.markRead([a!.id]), 0, 'already read');
  assert.deepEqual([a!.read, b!.read], [true, false]);
  assert.equal(r.svc.unread, 1);
});

test('B8b M4: a lane escalation is a tray line that names its trigger: an update, no toast, on the ticket', () => {
  const r = toneRig();
  r.commands.registered.add('jobs.cockpit.select');
  const entry = r.svc.raise(laneFor('abc-7', 'Lane: Planned, was Direct: 9 files changed, over 8'))!;
  assert.match(entry.text, /^ABC-7: Lane: Planned, was Direct: 9 files changed, over 8$/);
  assert.equal(toneGroupOf(entry), 'updates');
  assert.equal(r.toasts.length, 0);
});

test('With VS Code notifications off, a J.O.B.S message goes to the bell and resolves as dismissed; a modal question and the switch turned on still show', async () => {
  const shown: string[] = [];
  const progress: unknown[] = [];
  const win: NativeWindow = {
    showInformationMessage: async (m: string) => (shown.push(`info:${m}`), 'Open'),
    showWarningMessage: async (m: string) => (shown.push(`warning:${m}`), 'Open'),
    showErrorMessage: async (m: string) => (shown.push(`error:${m}`), 'Open'),
    withProgress: async (o, task) => (progress.push(o.location), task()),
  };
  let on = false;
  const bell: string[] = [];
  const undo = quietNativeNotifications(win, { allowed: () => on, record: (t, s) => void bell.push(`${s}:${t}`), locations: { notification: 15, window: 10 } });
  assert.equal(await win.showErrorMessage('J.O.B.S: The browser tab could not be opened', 'Open settings'), undefined);
  assert.deepEqual(bell, ['error:The browser tab could not be opened']);
  assert.deepEqual(shown, []);
  assert.equal(await win.showWarningMessage('Delete it?', { modal: true }, 'Delete'), 'Open', 'a modal question is not a notification');
  await win.withProgress({ location: 15, title: 'Working' }, async () => undefined);
  assert.deepEqual(progress, [10], 'progress goes to the status bar');
  on = true;
  assert.equal(await win.showInformationMessage('hello'), 'Open');
  undo();
  assert.equal(await win.showInformationMessage('after'), 'Open');
  assert.deepEqual(bell.length, 1);
});

test('A toast that offers Undo of a write still shows when VS Code notifications are off; one without that button is held as before', async () => {
  const shown: string[] = [];
  const win = {
    showInformationMessage: async (m: string, ...rest: unknown[]) => (shown.push(m), rest[0]),
    showWarningMessage: async (m: string, ...rest: unknown[]) => (shown.push(m), rest[0]),
    showErrorMessage: async (m: string, ...rest: unknown[]) => (shown.push(m), rest[0]),
    withProgress: async () => undefined,
  } as unknown as NativeWindow;
  const bell: string[] = [];
  quietNativeNotifications(win, { allowed: () => false, record: (t) => void bell.push(t), locations: { notification: 15, window: 10 } });
  assert.equal(await win.showInformationMessage('Marked 12 tickets refined.', 'Undo'), 'Undo', 'the person gets the Undo');
  assert.deepEqual(shown, ['Marked 12 tickets refined.']);
  assert.equal(await win.showInformationMessage('Report ready', 'Open report'), undefined);
  assert.deepEqual(bell, ['Report ready']);
});

test('The same notice about the same item is one entry, moved to the top, its count up; read, it pops up again', () => {
  const r = rig();
  const say = () => r.svc.raise({ type: 'followup', tone: 'needs_you', item: 'Dev - ABC-1', title: 'Dev - ABC-1', text: 'Dev - ABC-1 is waiting for you in its chat (a question or a confirmation).' });
  const first = say()!;
  r.clock.advance(1000);
  r.svc.raise({ type: 'followup', tone: 'needs_you', item: 'Dev - ABC-2', title: 'Dev - ABC-2', text: 'other' });
  const toasts = r.toasts.length;
  r.clock.advance(1000);
  const again = say()!;
  assert.equal(again.id, first.id);
  assert.equal(again.count, 2);
  assert.equal(r.svc.list().filter((e) => e.item === 'Dev - ABC-1').length, 1);
  assert.equal(r.svc.list()[0]!.id, first.id, 'bumped to the top');
  assert.equal(r.toasts.length, toasts, 'unread: no second pop-up');
  r.svc.markRead([first.id]);
  r.clock.advance(1000);
  say();
  assert.equal(r.toasts.length, toasts + 1, 'read, then again: it pops up again');
  r.svc.raise({ type: 'followup', tone: 'needs_you', item: 'Dev - ABC-1', title: 'Dev - ABC-1', text: 'Dev - ABC-1 opened its pull request.' });
  assert.equal(r.svc.list().filter((e) => e.item === 'Dev - ABC-1').length, 2, 'another notice is its own entry');
});

test('messages held during the start all reach the bell, and one that fails stops neither the others nor the start', () => {
  const early = new EarlyMessages();
  for (const t of ['one', 'bad', 'three']) early.push(t, 'info');
  const got: string[] = [];
  early.attach((text) => {
    if (text === 'bad') throw new ReferenceError('not ready');
    got.push(text);
  });
  early.push('later', 'warning');
  assert.deepEqual(got, ['one', 'three', 'later']);
});

test('a message raised while the stored history is still being read is saved with that history, not over it', async () => {
  const seed = rig();
  await seed.svc.raise({ type: 'followup', tone: 'info', text: 'from yesterday', toast: false });
  const r = rig({}, { initial: seed.store.saved.map((e) => ({ ...e, id: 'earlier-1' })) });
  const loading = r.svc.load();
  const raised = r.svc.raise({ type: 'followup', tone: 'info', text: 'from the start', toast: false });
  assert.equal(r.store.saved.length, 0, 'nothing is written before the stored list is known');
  await Promise.all([loading, raised]);
  assert.deepEqual(r.store.saved.map((e) => e.text).sort(), ['from the start', 'from yesterday']);
});
