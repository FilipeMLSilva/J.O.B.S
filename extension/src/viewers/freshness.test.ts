// Stage S2 and S3: the refresh trigger gating (manual / open ignore the 60 s gap, focus / timer keep it), single flight, the stale state
// and the freshness line, the focus debounce, and the disk cache behind the cache-first paint. Pure logic, fake clocks.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { RateLimitError } from '../inbox/feedTypes.js';
import { CACHE_FILE, FileViewerCache, MemoryViewerCache } from './cache.js';
import { fixtureListing } from './fixtures.js';
import { PrActions } from './prActions.js';
import { PrSource } from './prSource.js';
import { FOCUS_GAP_MS, freshness, RefreshController, STALE_AFTER_MS, type RefreshState } from './refresh.js';
import { MemorySeenStore } from './seenStore.js';
import { fromConfirm } from './approvals.js';
import type { PrListing } from './types.js';

function rig(over: Partial<ConstructorParameters<typeof RefreshController>[0]> = {}) {
  const clock = { t: 10_000_000 };
  let loads = 0;
  const c = new RefreshController({ name: 'prs', load: async () => void loads++, now: () => clock.t, ...over });
  return { c, clock, loads: () => loads };
}

// ---- trigger gating -----------------------------------------------------------------------------------------------------------

test('trigger gating: a focus within 60 s of the last fetch is skipped (no fetch), after 60 s it runs', async () => {
  const { c, clock, loads } = rig();
  await c.trigger('manual');
  assert.equal(loads(), 1);
  clock.t += FOCUS_GAP_MS - 1;
  await c.trigger('focus');
  assert.equal(loads(), 1, 'one millisecond short of the gap');
  assert.equal(c.skipped, 1);
  clock.t += 1;
  await c.trigger('focus');
  assert.equal(loads(), 2, 'exactly 60 s: allowed');
});

test('trigger gating: manual and open ignore the gap, however recent the last fetch was', async () => {
  const { c, clock, loads } = rig();
  await c.trigger('manual');
  clock.t += 1;
  await c.trigger('manual');
  await c.trigger('open');
  assert.equal(loads(), 3);
  assert.equal(c.skipped, 0);
});

test('trigger gating: the timer keeps the gap like focus does', async () => {
  const { c, clock, loads } = rig();
  await c.trigger('manual');
  clock.t += 10_000;
  await c.trigger('timer');
  assert.equal(loads(), 1);
  clock.t += FOCUS_GAP_MS;
  await c.trigger('timer');
  assert.equal(loads(), 2);
});

test('trigger gating: the default source is manual, and the gap is a dependency (a test or a tunable can change it)', async () => {
  const { c, clock, loads } = rig({ minGapMs: 5_000 });
  await c.trigger();
  clock.t += 1;
  await c.trigger();
  assert.equal(loads(), 2, 'no argument = manual');
  clock.t += 4_999;
  await c.trigger('focus');
  assert.equal(loads(), 2);
  clock.t += 1;
  await c.trigger('focus');
  assert.equal(loads(), 3);
});

test('trigger gating: the gap counts from when the last fetch STARTED, so a failing host is not hammered by focus events', async () => {
  const { c, clock, loads } = rig({ load: async () => { throw new Error('host down'); } });
  await c.trigger('manual');
  assert.equal(c.state.lastUpdated, undefined, 'nothing was updated');
  clock.t += 30_000;
  await c.trigger('focus');
  assert.equal(c.fetches, 1, 'still inside the gap although nothing ever succeeded');
  assert.equal(loads(), 0);
  clock.t += 30_000;
  await c.trigger('focus');
  assert.equal(c.fetches, 2);
});

test('trigger gating: a backoff beats every source, manual included: no fetch, and the wait is recorded', async () => {
  const { c, clock } = rig({ backoffUntil: () => 10_000_000 + 120_000 });
  for (const source of ['manual', 'open', 'focus', 'timer'] as const) {
    const s = await c.trigger(source);
    assert.equal(s.waitUntil, 10_120_000, source);
  }
  assert.equal(c.fetches, 0);
  clock.t += 1;
});

test('trigger gating: a trigger that is skipped never throws and never changes the state', async () => {
  const { c, clock } = rig();
  await c.trigger('manual');
  const before = c.state;
  clock.t += 1000;
  const after = await c.trigger('focus');
  assert.deepEqual(after, before);
});

// ---- single flight ----------------------------------------------------------------------------------------------------------------

test('single flight: a click during a running refresh JOINS it (same promise, one fetch), whatever started it', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { c, loads } = rig({ load: async () => { await gate; } });
  const focus = c.trigger('focus');
  const click = c.trigger('manual');
  const timer = c.trigger('timer');
  assert.strictEqual(focus, click);
  assert.strictEqual(click, timer);
  assert.equal(c.state.busy, true);
  release();
  await focus;
  assert.equal(c.fetches, 1);
  assert.equal(loads(), 0, 'the gate-based load does not count; fetches does');
  assert.equal(c.skipped, 0, 'a joined trigger is not a skipped one');
});

test('single flight: after it ends, the next manual click starts a new fetch even a millisecond later', async () => {
  const { c, clock } = rig();
  await c.trigger('manual');
  clock.t += 1;
  await c.trigger('manual');
  assert.equal(c.fetches, 2);
});

// ---- the stale state --------------------------------------------------------------------------------------------------------------

test('stale: data painted from the cache reads Stale until a fetch confirms it, and a focus right after the paint still fetches', async () => {
  const { c, clock } = rig();
  c.seedFromCache(clock.t - 3_600_000);
  assert.equal(c.state.fromCache, true);
  assert.equal(freshness(c.state, clock.t).stale, true);
  assert.equal(freshness(c.state, clock.t).text, 'Stale · Press to refresh');
  await c.trigger('focus');
  assert.equal(c.fetches, 1, 'an unconfirmed cache is not "recent"');
  assert.equal(c.state.fromCache, undefined);
  assert.equal(freshness(c.state, clock.t).stale, false);
});

test('stale: seeding the cache never overwrites a real update', async () => {
  const { c, clock } = rig();
  await c.trigger('manual');
  const at = c.state.lastUpdated;
  c.seedFromCache(clock.t - 999_999);
  assert.equal(c.state.lastUpdated, at);
  assert.equal(c.state.fromCache, undefined);
});

test('stale: markUpdated (the page opened and read) clears the cache mark', () => {
  const { c } = rig();
  c.seedFromCache(5);
  c.markUpdated(10);
  assert.deepEqual(c.state, { busy: false, lastUpdated: 10 });
});

test('stale: a failure keeps lastUpdated (the old data stays), is stale, and carries the reason', async () => {
  let fail = false;
  const { c, clock } = rig({ load: async () => { if (fail) throw new Error('HTTP 502'); } });
  await c.trigger('manual');
  const at = c.state.lastUpdated!;
  fail = true;
  clock.t += 1000;
  await c.trigger('manual');
  const f = freshness(c.state, clock.t);
  assert.equal(c.state.lastUpdated, at);
  assert.equal(f.stale, true);
  assert.equal(f.tone, 'fail');
  assert.match(f.note ?? '', /^Refresh failed: HTTP 502 Showing what was read at \d\d:\d\d:\d\d\.$/);
  fail = false;
  await c.trigger('manual');
  assert.equal(freshness(c.state, clock.t).stale, false);
});

test('stale: a rate limit starts a wait, the line stays pressable and says until when', async () => {
  const { c, clock } = rig({ load: async () => { throw new RateLimitError('HTTP 429', 90_000, 429); } });
  const s = await c.trigger('manual');
  const f = freshness(s, clock.t);
  assert.equal(f.tone, 'fail');
  assert.match(f.note ?? '', /Next try possible at \d\d:\d\d:\d\d\./);
});

// ---- the freshness line -----------------------------------------------------------------------------------------------------------

const NOW = 50_000_000;
const state = (over: Partial<RefreshState>): RefreshState => ({ busy: false, ...over });

test('freshness: nothing yet is Stale · Press to refresh', () => {
  assert.deepEqual(freshness(undefined, NOW), { text: 'Stale · Press to refresh', stale: true, busy: false, tone: 'stale' });
  assert.equal(freshness(state({}), NOW).text, 'Stale · Press to refresh');
});

test('freshness: fresh reads Updated N min ago, in whole minutes, and just now under a minute', () => {
  assert.equal(freshness(state({ lastUpdated: NOW }), NOW).text, 'Updated just now');
  assert.equal(freshness(state({ lastUpdated: NOW - 59_999 }), NOW).text, 'Updated just now');
  assert.equal(freshness(state({ lastUpdated: NOW - 60_000 }), NOW).text, 'Updated 1 min ago');
  assert.equal(freshness(state({ lastUpdated: NOW - 4 * 60_000 - 30_000 }), NOW).text, 'Updated 4 min ago');
  assert.equal(freshness(state({ lastUpdated: NOW - 4 * 60_000 }), NOW).stale, false);
});

test('freshness: exactly the stale-after age is still fresh; one millisecond more is Stale', () => {
  assert.equal(freshness(state({ lastUpdated: NOW - STALE_AFTER_MS }), NOW).stale, false);
  assert.equal(freshness(state({ lastUpdated: NOW - STALE_AFTER_MS }), NOW).text, 'Updated 5 min ago');
  const old = freshness(state({ lastUpdated: NOW - STALE_AFTER_MS - 1 }), NOW);
  assert.equal(old.stale, true);
  assert.equal(old.text, 'Stale · Press to refresh');
  assert.equal(freshness(state({ lastUpdated: NOW - 2_000_000 }), NOW, 3_600_000).text, 'Updated 33 min ago', 'the threshold is a parameter');
});

test('freshness: busy shows Refreshing and keeps the stale flag of the data underneath', () => {
  const f = freshness(state({ busy: true, lastUpdated: NOW - STALE_AFTER_MS - 5 }), NOW);
  assert.equal(f.text, 'Refreshing');
  assert.equal(f.busy, true);
  assert.equal(f.stale, true);
  assert.equal(freshness(state({ busy: true, lastUpdated: NOW }), NOW).stale, false);
});

test('freshness: hours after 60 minutes', () => {
  assert.equal(freshness(state({ lastUpdated: NOW - 3 * 3_600_000 }), NOW, 10 * 3_600_000).text, 'Updated 3 h ago');
});

// ---- the focus debounce -----------------------------------------------------------------------------------------------------------

function fakeTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout: (fn: () => void, ms: number) => {
      const id = next++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (h: unknown) => void pending.delete(h as number),
    advance: (ms: number) => {
      now += ms;
      for (const [id, t] of [...pending]) if (t.at <= now) (pending.delete(id), t.fn());
    },
    size: () => pending.size,
  };
}

// ---- the disk cache ---------------------------------------------------------------------------------------------------------------

function tmp(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-vcache-'));
}

test('cache: a listing round-trips, with the time it was saved', () => {
  const dir = tmp();
  try {
    const c = new FileViewerCache(dir);
    assert.equal(c.loadPrs(), undefined);
    assert.equal(c.savePrs(fixtureListing({ withError: false }), 1234), true);
    const back = new FileViewerCache(dir).loadPrs();
    assert.equal(back?.savedAt, 1234);
    assert.deepEqual(back?.listing, fixtureListing({ withError: false }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cache: a listing with a repo that could not be read is NOT saved (the last full one stays)', () => {
  const dir = tmp();
  try {
    const c = new FileViewerCache(dir);
    c.savePrs(fixtureListing({ withError: false }), 1);
    const partial: PrListing = { me: 'a', fetchedAt: 2, groups: [{ repo: 'x/y', rows: [], error: 'HTTP 500' }] };
    assert.equal(c.savePrs(partial, 2), false);
    assert.equal(c.loadPrs()?.savedAt, 1);
    assert.equal(c.savePrs({ me: 'a', fetchedAt: 3, groups: [] }, 3), false, 'an empty listing (no repo configured) is not worth keeping');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cache: a corrupt file, another version, or a wrong shape is "no cache", never an error', () => {
  const dir = tmp();
  try {
    const file = path.join(dir, CACHE_FILE);
    const c = new FileViewerCache(dir);
    fs.writeFileSync(file, '{not json');
    assert.equal(c.loadPrs(), undefined);
    fs.writeFileSync(file, JSON.stringify({ version: 99, prs: { savedAt: 1, listing: fixtureListing({ withError: false }) } }));
    assert.equal(c.loadPrs(), undefined, 'a newer file is not read by an older build');
    fs.writeFileSync(file, JSON.stringify({ version: 1, prs: { savedAt: 1, listing: { me: 1, groups: 'no' } } }));
    assert.equal(c.loadPrs(), undefined);
    fs.writeFileSync(file, JSON.stringify({ version: 1, board: { savedAt: 1, board: { tickets: [{ key: 7 }] } } }));
    assert.equal(c.loadBoard(), undefined);
    assert.equal(c.savePrs(fixtureListing({ withError: false }), 5), true, 'and a good save replaces the bad file');
    assert.equal(c.loadPrs()?.savedAt, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cache: the board and the listing live in one file without overwriting each other; no temp file is left; a read-only folder only fails the save', () => {
  const dir = tmp();
  try {
    const c = new FileViewerCache(dir);
    c.savePrs(fixtureListing({ withError: false }), 1);
    c.saveBoard({ me: 'Alice Dev', tickets: [{ key: 'ABC-1', summary: 's', status: 'To Do', assignee: null, kind: 'unassigned' }] }, 2);
    assert.equal(c.loadPrs()?.savedAt, 1);
    assert.equal(c.loadBoard()?.board.tickets[0]?.key, 'ABC-1');
    assert.deepEqual(fs.readdirSync(dir), [CACHE_FILE]);
    const blocked = new FileViewerCache(path.join(dir, CACHE_FILE, 'inside-a-file'));
    assert.equal(blocked.saveBoard({ me: undefined, tickets: [] }, 1), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cache: nothing secret is in the file (a listing holds titles, logins, times and states only)', () => {
  const dir = tmp();
  try {
    new FileViewerCache(dir).savePrs(fixtureListing({ withError: false }), 1);
    const text = fs.readFileSync(path.join(dir, CACHE_FILE), 'utf8');
    assert.doesNotMatch(text, /token|authorization|bearer|password/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cache: the in-memory twin follows the same rule', () => {
  const m = new MemoryViewerCache();
  assert.equal(m.savePrs({ me: 'a', fetchedAt: 1, groups: [{ repo: 'r', rows: [], error: 'x' }] }, 1), false);
  assert.equal(m.loadPrs(), undefined);
  assert.equal(m.savePrs(fixtureListing({ withError: false }), 2), true);
  assert.equal(m.loadPrs()?.savedAt, 2);
});

// ---- cache-first paint and keeping the old rows ----------------------------------------------------------------------------------

function actionsOver(listing: () => Promise<PrListing>): PrActions {
  const source = { list: async () => ({ listing: await listing(), facts: new Map() }) } as unknown as PrSource;
  return new PrActions({
    source,
    targets: () => [],
    drafter: { draft: async () => ({ kind: 'error', message: 'n/a' }), stage: async () => ({ kind: 'error', message: 'n/a' }), post: async () => ({ posted: false }) } as never,
    approvals: fromConfirm({ confirm: async () => true }),
    seen: new MemorySeenStore(),
    trace: () => undefined,
  });
}

test('cache-first: restore puts the stored listing on the page before any fetch, and never replaces a listing already read', async () => {
  const stored = fixtureListing({ withError: false });
  const a = actionsOver(async () => ({ me: 'live', fetchedAt: 9, groups: [] }));
  const current = (): PrListing | undefined => a.listing;
  assert.equal(current(), undefined);
  a.restore(stored);
  assert.equal(current(), stored);
  assert.ok(a.filtered('all')?.groups.length);
  await a.list();
  assert.equal(current()?.me, 'live', 'a real read replaces the cache');
  a.restore(stored);
  assert.equal(current()?.me, 'live', 'restore after a read is ignored');
});

test('old data stays: a repo that fails this time keeps the rows it had, with the error beside them', async () => {
  const before: PrListing = { me: 'a', fetchedAt: 1, groups: [{ repo: 'r/one', rows: [{ ...fixtureListing().groups[0]!.rows[0]!, repo: 'r/one' }] }, { repo: 'r/two', rows: [] }] };
  let next: PrListing = before;
  const a = actionsOver(async () => next);
  await a.list();
  next = { me: 'a', fetchedAt: 2, groups: [{ repo: 'r/one', rows: [], error: 'HTTP 502: Bad Gateway' }, { repo: 'r/two', rows: [] }] };
  const after = await a.list();
  assert.equal(after.groups[0]!.rows.length, 1, 'the page is not emptied by one failing repo');
  assert.equal(after.groups[0]!.error, 'HTTP 502: Bad Gateway');
  assert.equal(after.groups[1]!.error, undefined);
});
