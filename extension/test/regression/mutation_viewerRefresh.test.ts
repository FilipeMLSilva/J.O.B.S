// Mutation-killing tests for src/viewers/refresh.ts and src/viewers/conditional.ts (named mutation_<area>; edit only for a mutant).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeGhApi } from '../../src/inbox/feedFakes';
import { RateLimitError } from '../../src/inbox/feedTypes';
import type { GhApiPort, GhResponse } from '../../src/inbox/ghApi';
import type { ResilienceEvent } from '../../src/resilience/report';
import { conditionalApi } from '../../src/viewers/conditional';
import { clockLabel, RefreshController, refreshLine, refreshPrs, type RefreshState } from '../../src/viewers/refresh';
import type { PrListing } from '../../src/viewers/types';

const NOW = Date.UTC(2026, 9, 12, 14, 3, 22);

function ctl(over: Partial<ConstructorParameters<typeof RefreshController>[0]> = {}) {
  const clock = { t: NOW };
  const events: ResilienceEvent[] = [];
  const c = new RefreshController({ name: 'prs', load: async () => undefined, now: () => clock.t, report: (e) => events.push(e), ...over });
  return { c, clock, events };
}

// ------------------------------------------------------------------------------------------------ conditional reads

const res = (status: number, headers: Record<string, string>, body: unknown): GhResponse => ({ status, headers, body });

test('conditional: a 304 for a path never read is asked again, counted as one fetch, and remembered only when it is a 200 with an ETag', async () => {
  const gh = new FakeGhApi();
  gh.on('a', (cond) => (cond.etag === 'stale' ? res(304, {}, undefined) : res(200, { etag: 'e1' }, { n: 1 })));
  const api = conditionalApi(gh);
  assert.deepEqual((await api.get('a', { etag: 'stale' })).body, { n: 1 });
  assert.deepEqual(api.stats, { notModified: 0, fetched: 1 });
  await api.get('a');
  assert.equal(gh.calls.at(-1)!.cond.etag, 'e1', 'the ETag of the re-asked answer was remembered');
  assert.deepEqual(api.stats, { notModified: 0, fetched: 2 }, 'the second read sent the ETag and got a fresh 200');
});

test('conditional: an answer that is not a 200, or has no ETag, is not remembered, and a 200 without an ETag forgets', async () => {
  const gh = new FakeGhApi();
  let mode: 'tagged' | 'untagged' | 'created' = 'tagged';
  gh.on('p', () => (mode === 'tagged' ? res(200, { etag: 't1' }, 1) : mode === 'untagged' ? res(200, {}, 2) : res(201, { etag: 't2' }, 3)));
  const api = conditionalApi(gh);
  await api.get('p');
  await api.get('p');
  assert.equal(gh.calls[1]!.cond.etag, 't1', 'remembered');
  mode = 'untagged';
  await api.get('p');
  await api.get('p');
  assert.equal(gh.calls[3]!.cond.etag, undefined, 'a 200 without an ETag made it forget');
  mode = 'created';
  await api.get('p');
  await api.get('p');
  assert.equal(gh.calls[5]!.cond.etag, undefined, 'a 201 is not remembered even with an ETag');
  assert.equal(api.stats.fetched, 6);
});

test('conditional: an ETag the caller passes is used as given, and the stats object may be shared', async () => {
  const gh = new FakeGhApi();
  gh.on('q', () => res(200, { etag: 'x' }, 0));
  const stats = { notModified: 5, fetched: 7 };
  const api = conditionalApi(gh, stats);
  await api.get('q');
  assert.equal(stats.fetched, 8);
  await api.get('q', { etag: 'mine' });
  assert.equal(gh.calls[1]!.cond.etag, 'mine');
  const inner: GhApiPort = { get: async () => res(304, {}, undefined) };
  const odd = conditionalApi(inner);
  assert.equal((await odd.get('z')).status, 304, 'a 304 with nothing remembered is passed on after the second ask');
  assert.deepEqual(odd.stats, { notModified: 0, fetched: 1 });
});

// ----------------------------------------------------------------------------------------------------- the controller

test('the controller starts idle, drops cleared fields, and a wait is not busy', async () => {
  const { c, clock } = ctl({ backoffUntil: () => NOW + 1000 });
  assert.deepEqual(c.state, { busy: false });
  const s = await c.trigger();
  assert.equal(s.busy, false);
  assert.equal(s.waitUntil, NOW + 1000);
  assert.equal('failed' in s, false);
  clock.t = NOW;
  const ok = ctl();
  const done = await ok.c.trigger();
  assert.equal('failed' in done, false, 'a success leaves no failed key');
  assert.equal('waitUntil' in done, false);
});

test('a backoff that ends exactly now is over; one second later it still holds', async () => {
  let held = NOW;
  let calls = 0;
  const { c } = ctl({ load: async () => void calls++, backoffUntil: () => held });
  const s = await c.trigger();
  assert.equal(calls, 1);
  assert.equal(s.lastUpdated, NOW, 'a wait that ended exactly now does not hold the page back');
  assert.equal('waitUntil' in s, false);
  held = NOW + 1;
  const w = await c.trigger();
  assert.equal(calls, 1);
  assert.equal(w.waitUntil, NOW + 1);
});

test('a fetch that ends with a wait that ends exactly now has read something', async () => {
  const { c } = ctl({ load: async () => undefined, backoffUntil: (() => { let n = 0; return () => (n++ === 0 ? 0 : NOW); })() });
  const s = await c.trigger();
  assert.equal(s.lastUpdated, NOW);
  assert.equal(s.busy, false);
});

test('a fetch that ends in a wait is not busy and does not move last updated', async () => {
  let held = 0;
  const { c } = ctl({ load: async () => { held = NOW + 5000; }, backoffUntil: () => held });
  c.markUpdated(123);
  const s = await c.trigger();
  assert.equal(s.busy, false);
  assert.equal(s.lastUpdated, 123);
  assert.equal(s.waitUntil, NOW + 5000);
});

test('failures: null or undefined thrown, no report sink, attempts counted, and a bad Retry-After is ignored', async () => {
  const a = ctl({ load: () => Promise.reject(undefined) });
  assert.equal((await a.c.trigger()).failed, 'undefined');
  const b = ctl({ load: () => Promise.reject(null) });
  assert.equal((await b.c.trigger()).failed, 'null');
  const noSink = new RefreshController({ name: 'tickets', load: async () => { throw new Error('boom'); }, now: () => NOW });
  assert.equal((await noSink.trigger()).failed, 'boom');
  const n = ctl({ load: async () => { throw new Error('again'); } });
  await n.c.trigger();
  await n.c.trigger();
  assert.deepEqual(n.events.map((e) => e.attempts), [1, 2]);
  assert.equal(n.events[0]!.subject, 'prs');
  const bad = ctl({ load: async () => { throw Object.assign(new RateLimitError('HTTP 429: slow', undefined, 429), { retryAfterMs: 'soon' }); } });
  const s = await bad.c.trigger();
  assert.equal(s.waitUntil, NOW + 60_000, 'the default wait, not a made-up one');
  assert.equal(s.busy, false);
  assert.equal(bad.events[0]!.outcome, 'fell-back');
  assert.equal(bad.events[0]!.via, 'stale-cache');
});

test('a rate limit with a Retry-After waits exactly that, and a failure that is not one is gave-up with no way out', async () => {
  const lim = ctl({ load: async () => { throw new RateLimitError('HTTP 429', 90_000, 429); } });
  assert.equal((await lim.c.trigger()).waitUntil, NOW + 90_000);
  const fail = ctl({ load: async () => { throw new Error('HTTP 500'); } });
  const s = await fail.c.trigger();
  assert.equal('waitUntil' in s, false);
  assert.deepEqual([fail.events[0]!.outcome, fail.events[0]!.via, fail.events[0]!.stage, fail.events[0]!.sample], ['gave-up', 'none', 'viewer-refresh', 'HTTP 500']);
});

// --------------------------------------------------------------------------------------------------------- the line

test('refreshLine says what happened and when', () => {
  const last = NOW - 60_000;
  const wait = NOW + 30_000;
  assert.deepEqual(refreshLine(undefined, NOW), { text: 'Not updated yet', tone: 'ok' });
  assert.deepEqual(refreshLine({ busy: false }, NOW), { text: 'Not updated yet', tone: 'ok' });
  assert.deepEqual(refreshLine({ busy: false, lastUpdated: last }, NOW), { text: `Last updated ${clockLabel(last)}`, tone: 'ok' });
  const base: RefreshState = { busy: false, lastUpdated: last };
  assert.deepEqual(refreshLine({ ...base, failed: 'HTTP 500' }, NOW), { text: `Refresh failed: HTTP 500 Last updated ${clockLabel(last)}`, tone: 'fail' });
  assert.deepEqual(refreshLine({ busy: false, failed: 'HTTP 500' }, NOW), { text: 'Refresh failed: HTTP 500 Not updated yet', tone: 'fail' });
  assert.deepEqual(refreshLine({ ...base, failed: 'HTTP 429', waitUntil: wait }, NOW), { text: `Refresh failed: HTTP 429 Next try possible at ${clockLabel(wait)}. Last updated ${clockLabel(last)}`, tone: 'fail' });
  assert.deepEqual(refreshLine({ ...base, failed: 'x', waitUntil: NOW }, NOW), { text: `Refresh failed: x Last updated ${clockLabel(last)}`, tone: 'fail' }, 'a wait that has ended is not mentioned');
  assert.deepEqual(refreshLine({ ...base, failed: 'x', waitUntil: NOW - 1 }, NOW).text, `Refresh failed: x Last updated ${clockLabel(last)}`);
  assert.deepEqual(refreshLine({ ...base, waitUntil: wait }, NOW), { text: `The server asked us to wait: next refresh possible at ${clockLabel(wait)}. Last updated ${clockLabel(last)}`, tone: 'wait' });
  assert.deepEqual(refreshLine({ ...base, waitUntil: NOW }, NOW), { text: `Last updated ${clockLabel(last)}`, tone: 'ok' });
  assert.deepEqual(refreshLine({ ...base, waitUntil: NOW - 1 }, NOW), { text: `Last updated ${clockLabel(last)}`, tone: 'ok' });
  assert.deepEqual(refreshLine({ busy: false, waitUntil: wait }, NOW).text, `The server asked us to wait: next refresh possible at ${clockLabel(wait)}. Not updated yet`);
  assert.match(clockLabel(NOW), /^\d\d:\d\d:\d\d$/);
});

// -------------------------------------------------------------------------------------------------------- the flow

test('refreshPrs: a listing rate limit without a message says so, and the wait it names is passed on', async () => {
  const feed = { refreshOnDemand: async () => ({ backoffUntil: undefined }) };
  const listing = (g: PrListing['groups'][number]): PrListing => ({ me: 'a', fetchedAt: 1, groups: [g] });
  await assert.rejects(
    refreshPrs({ feed, list: async () => listing({ repo: 'r', rows: [], rateLimited: {} }) }),
    (e: Error & { retryAfterMs?: number; status?: number }) => e.message === 'GitHub asked us to slow down.' && e.retryAfterMs === undefined && e.status === 429,
  );
  await assert.rejects(
    refreshPrs({ feed, list: async () => listing({ repo: 'r', rows: [], error: 'HTTP 429: slow', rateLimited: { retryAfterMs: 5 } }) }),
    (e: Error & { retryAfterMs?: number }) => e.message === 'HTTP 429: slow' && e.retryAfterMs === 5,
  );
  await assert.rejects(refreshPrs({ feed, list: async () => ({ me: 'a', fetchedAt: 1, groups: [{ repo: 'one', rows: [], error: 'bad one' }, { repo: 'two', rows: [] }] }) }), /^Error: Could not read one: bad one$/);
  await assert.rejects(refreshPrs({ feed, list: async () => ({ me: 'a', fetchedAt: 1, groups: [{ repo: 'one', rows: [], error: 'e1' }, { repo: 'two', rows: [], error: 'e2' }] }) }), /^Error: Could not read any repository: e1$/, 'how many repos, never the list of them');
});
