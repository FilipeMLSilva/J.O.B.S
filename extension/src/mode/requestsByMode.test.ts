//

import '../testEnv';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { FakeClock, FakePrs, FakeTickets, FakeTimers, MemoryState, ScriptedSidecar } from '../inbox/fakePorts.js';
import { InboxEngine } from '../inbox/engine.js';
import { FakeBoard, FakeFocus, FakeGhApi, MemoryFeedStore, SETTINGS } from '../inbox/feedFakes.js';
import { FeedEngine } from '../inbox/feedEngine.js';
import { GhPrFeed, NOTIFICATIONS_PATH } from '../inbox/prFeed.js';
import { FixedRepoResolver } from '../live/fakePorts.js';
import { PoRefresher, PO_FOCUSED_MS, PO_UNFOCUSED_MS } from '../po/refresh.js';
import { RefreshController } from '../viewers/refresh.js';
import type { ExecMode } from '../wizard/types.js';
import { isDevMode, isPoMode, ModeChanges } from './modeChanges.js';

const HOST = 'ghe.example.test';
const FULL = 'acme/widget-api';
const settle = async (n = 8): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

function rig(opts: { gated?: boolean } = {}) {
  const gated = opts.gated ?? true;
  let mode: ExecMode = 'dev';
  const changes = new ModeChanges();
  const clock = new FakeClock(1_000_000_000);
  const focus = new FakeFocus(true);

  const gh = new FakeGhApi();
  gh.on('user', () => ({ status: 200, headers: {}, body: { login: 'alice-dev' } }));
  gh.on(NOTIFICATIONS_PATH, () => ({ status: 200, headers: { 'x-poll-interval': '60' }, body: [] }));
  const board = new FakeBoard(true, { tickets: [] });
  const feedTimers = new FakeTimers();
  const feed = new FeedEngine({
    sidecar: new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': { events: [], compareNeeded: [], baseline: { prs: false, tickets: false } } }),
    degraded: () => undefined,
    repos: new FixedRepoResolver(`${HOST}/${FULL}`),
    prFeed: () => new GhPrFeed(gh, HOST),
    board,
    store: new MemoryFeedStore(),
    clock,
    timers: feedTimers,
    focus,
    settings: () => SETTINGS,
    ...(gated ? { active: () => isDevMode(mode) } : {}),
  });

  const prs = new FakePrs([]);
  const tickets = new FakeTickets(true, { assigned: [], created: [] });
  const inboxTimers = new FakeTimers();
  const inbox = new InboxEngine({
    sidecar: new ScriptedSidecar({
      'mode/get': { mode: 'dev' },
      'control/status': { stopped: false },
      'adhoc/unfinished': { unfinished: [] },
      'inbox/group': { groups: [], counts: { prs_in: 0, prs_grouped: 0, prs_keyed: 0, prs_unlinked: 0, tickets: 0 }, mode: 'dev', prsHidden: null },
    }),
    degraded: () => undefined,
    storagePath: '/tmp/jobs-test',
    repos: new FixedRepoResolver(),
    prs,
    tickets,
    clock,
    timers: inboxTimers,
    state: new MemoryState(),
    ...(gated ? { active: () => isDevMode(mode) } : {}),
  });

  const loads = { prs: 0, tickets: 0 };
  const active = gated ? () => isDevMode(mode) : undefined;
  const prsRefresh = new RefreshController({ name: 'prs', load: async () => void loads.prs++, now: () => clock.now(), ...(active ? { active } : {}) });
  const ticketsRefresh = new RefreshController({ name: 'tickets', load: async () => void loads.tickets++, now: () => clock.now(), ...(active ? { active } : {}) });

  let poReads = 0;
  const poTimers = new FakeTimers();
  const po = new PoRefresher<number>({ read: async () => ++poReads, active: () => isPoMode(mode), focused: () => focus.isFocused, timers: poTimers });

  // The production glue: what each file does when `jobs.toggleMode` announces the new mode.
  changes.on((m) => {
    feed.modeChanged();
    inbox.modeChanged();
    if (isDevMode(m)) {
      void prsRefresh.trigger('open');
      void ticketsRefresh.trigger('open');
    }
    po.modeChanged();
  });

  const switchTo = async (m: ExecMode): Promise<void> => {
    mode = m;
    changes.emit(m);
    await settle();
  };
  /** Every request a Dev loop made: the board reads, the inbox's PR reads, the cockpit's two refreshes. */
  const dev = () => ({ board: board.loads, inboxPrs: prs.asked.length, inboxTickets: tickets.assignedCalls, prs: loads.prs, tickets: loads.tickets });
  const start = async (): Promise<void> => {
    feed.start();
    inbox.start();
    po.start();
    await settle();
  };
  return { feed, inbox, po, prsRefresh, ticketsRefresh, feedTimers, inboxTimers, poTimers, focus, gh, switchTo, dev, poReads: () => poReads, start };
}

test('Dev mode: Dev loops request, the PO refresher makes none and its button refuses', async () => {
  const r = rig();
  await r.start();
  const afterStart = r.dev();
  assert.equal(afterStart.board, 1, 'the feed polled once on start');
  assert.equal(afterStart.inboxPrs, 1, 'the inbox fetched once on open');
  await r.prsRefresh.trigger('open');
  await r.ticketsRefresh.trigger('open');
  assert.deepEqual([r.dev().prs, r.dev().tickets], [1, 1]);
  assert.equal(r.poReads(), 0, 'no PO request in Dev mode');
  assert.equal(r.poTimers.armed.size, 0, 'no PO timer armed in Dev mode');
  assert.deepEqual(await r.po.refresh(), { ran: false, reason: 'not-po-mode' });
  assert.equal(r.poReads(), 0);
  r.feedTimers.fire();
  await settle();
  assert.equal(r.dev().board, 2, 'the feed timer polls in Dev mode');
});

test('PO mode: no Dev request of any kind, PO reads at once and on its own cadence (1 min focused, 30 min unfocused)', async () => {
  const r = rig();
  await r.start();
  const dev = r.dev();
  await r.switchTo('po');
  assert.equal(r.poReads(), 1, 'switching to PO reads at once');
  assert.equal(r.feedTimers.armed.size, 0, 'the Dev feed timer is stopped');
  assert.equal([...r.poTimers.armed.values()][0]!.ms, PO_FOCUSED_MS);
  assert.equal(PO_FOCUSED_MS, 60_000);

  // Everything Dev could do on its own: its timers, a poll, the cockpit's open / focus refreshes, the daily fetch.
  r.feedTimers.fire();
  r.inboxTimers.fire();
  await r.feed.refresh({ manual: false });
  await r.prsRefresh.trigger('open');
  await r.prsRefresh.trigger('focus');
  await r.ticketsRefresh.trigger('focus');
  r.feed.setFocused(false);
  r.feed.setFocused(true);
  await settle();
  assert.deepEqual(r.dev(), dev, 'not one Dev request was made in PO mode');
  assert.equal(r.feedTimers.armed.size, 0, 'and no Dev timer was armed');

  r.poTimers.fire();
  await settle();
  assert.equal(r.poReads(), 2, 'the PO timer reads');
  r.focus.isFocused = false;
  r.po.setFocused();
  assert.equal([...r.poTimers.armed.values()][0]!.ms, PO_UNFOCUSED_MS);
  assert.equal(PO_UNFOCUSED_MS, 30 * 60_000);
  r.poTimers.fire();
  await settle();
  assert.equal(r.poReads(), 3);
  assert.deepEqual(r.dev(), dev, 'still no Dev request');
  assert.equal((await r.po.refresh()).ran, true, 'the S1 button reads in PO mode');
  assert.equal(r.poReads(), 4);
});

test('switching back to Dev starts Dev now and stops PO; the PO button and timer go quiet', async () => {
  const r = rig();
  await r.start();
  await r.switchTo('po');
  const dev = r.dev();
  const poReads = r.poReads();
  await r.switchTo('dev');
  const after = r.dev();
  assert.equal(after.board, dev.board + 1, 'the feed polled at once');
  assert.equal(after.inboxPrs, dev.inboxPrs + 1, 'the inbox fetched at once');
  assert.equal(after.prs, dev.prs + 1, 'the cockpit PR refresh ran at once');
  assert.equal(after.tickets, dev.tickets + 1);
  assert.equal(r.poTimers.armed.size, 0, 'the PO timer is stopped');
  assert.equal(r.feedTimers.armed.size, 1, 'the Dev feed timer is armed again');
  assert.deepEqual(await r.po.refresh(), { ran: false, reason: 'not-po-mode' });
  assert.equal(r.poReads(), poReads, 'no PO request after the switch');
});

test('a manual refresh is the persons own act and still runs; a PO refresh joins a running one; a failed read is reported and the schedule continues', async () => {
  const r = rig();
  await r.start();
  await r.switchTo('po');
  const before = r.dev().prs;
  await r.prsRefresh.trigger('manual');
  assert.equal(r.dev().prs, before + 1);

  let reads = 0;
  let release!: () => void;
  const lines: string[] = [];
  const timers = new FakeTimers();
  const po = new PoRefresher<number>({
    read: () =>
      new Promise<number>((res, rej) => {
        release = () => (++reads > 1 ? rej(new Error('Jira said no')) : res(reads));
      }),
    active: () => true,
    focused: () => true,
    timers,
    log: (l) => lines.push(l),
  });
  po.start();
  const a = po.refresh();
  const b = po.refresh();
  release();
  assert.equal(await a, await b, 'one flight');
  assert.equal(reads, 1);
  const c = po.refresh();
  release();
  assert.deepEqual(await c, { ran: false, reason: 'failed', message: 'Jira said no' });
  assert.match(lines[0]!, /tracker refresh failed: Jira said no/);
  assert.equal(timers.armed.size, 1, 'the next read is still scheduled');
  po.dispose();
  assert.equal(timers.armed.size, 0);
});

test('without the gate Dev would keep requesting in PO mode (this is what the gate stops)', async () => {
  const r = rig({ gated: false });
  await r.start();
  await r.switchTo('po');
  const dev = r.dev();
  r.feedTimers.fire();
  await r.prsRefresh.trigger('open');
  await settle();
  assert.ok(r.dev().board > dev.board && r.dev().prs > dev.prs, 'ungated loops DO request in PO mode');
});

test('activation wires the gate: each Dev loop gets `active`, the toggle announces the mode, PO registers its refresher', () => {
  const read = (...p: string[]): string => readFileSync(join(__dirname, '..', ...p), 'utf8');
  const inbox = read('inbox', 'panel.ts');
  assert.match(inbox, /new InboxEngine\(\{[\s\S]*?active: \(\) => isDevMode\(currentMode\(\)\)/);
  assert.match(inbox, /new FeedEngine\(\{[\s\S]*?active: \(\) => isDevMode\(currentMode\(\)\)/);
  assert.match(inbox, /modeChanges\.on\(\(\) => \(feed\.modeChanged\(\), engine\.modeChanged\(\)\)\)/);
  const cockpit = read('cockpit', 'panel.ts');
  assert.equal((cockpit.match(/active: \(\) => isDevMode\(currentMode\(\)\)/g) ?? []).length, 2, 'the PR and the ticket refresh');
  assert.match(cockpit, /modeChanges\.on\(\(m\) => \{\s*if \(isDevMode\(m\) && panel\)/);
  assert.match(read('mode', 'statusBar.ts'), /modeChanges\.emit\(next\)/);
  const po = read('po', 'actions', 'register.ts');
  assert.match(po, /new PoRefresher<TrackerView>\(\{[\s\S]*?readTracker\(/);
  assert.match(po, /active: \(\) => isPoMode\(currentMode\(\)\)/);
  assert.match(po, /modeChanges\.on\(\(\) => refresher\?\.modeChanged\(\)\)/);
  assert.match(po, /refresher\.start\(\)/);
});
