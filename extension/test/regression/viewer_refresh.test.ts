//
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClock, FakeTimers, ScriptedSidecar } from '../../src/inbox/fakePorts';
import { FakeBoard, FakeFocus, FakeGhApi, MemoryFeedStore, SETTINGS } from '../../src/inbox/feedFakes';
import { FeedEngine } from '../../src/inbox/feedEngine';
import { type DiffAnswer } from '../../src/inbox/feedTypes';
import { GhPrFeed, NOTIFICATIONS_PATH } from '../../src/inbox/prFeed';
import { FixedRepoResolver } from '../../src/live/fakePorts';
import type { ResilienceEvent } from '../../src/resilience/report';
import { RefreshController, refreshPrs } from '../../src/viewers/refresh';
import type { PrListing } from '../../src/viewers/types';

const HOST = 'ghe.example.test';
const FULL = 'acme/widget-api';
const BASE = `repos/${FULL}`;
const SHA = '1'.repeat(40);
const NO_EVENTS: DiffAnswer = { events: [], compareNeeded: [], baseline: { prs: false, tickets: false } };
const settle = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

function world() {
  const lastModified = 'Wed, 07 Oct 2026 08:00:00 GMT';
  const gh = new FakeGhApi();
  gh.on('user', () => ({ status: 200, headers: {}, body: { login: 'alice-dev' } }));
  gh.on(NOTIFICATIONS_PATH, (cond) =>
    cond.lastModified === lastModified
      ? { status: 304, headers: { 'last-modified': lastModified }, body: undefined }
      : { status: 200, headers: { 'last-modified': lastModified }, body: [{ id: '1', reason: 'author', updated_at: '2026-10-07T08:00:00Z', subject: { type: 'PullRequest', title: 't', url: `https://${HOST}/api/v3/${BASE}/pulls/7` }, repository: { full_name: FULL } }] },
  );
  gh.etagged(`${BASE}/pulls/7`, () => ({ title: '[ABC-1] x', html_url: `https://${HOST}/${FULL}/pull/7`, state: 'open', merged: false, user: { login: 'alice-dev' }, head: { sha: SHA }, requested_reviewers: [], assignees: [] }), () => 'p1');
  gh.etagged(`${BASE}/issues/7/comments?per_page=100`, () => [], () => 'c1');
  gh.etagged(`${BASE}/pulls/7/comments?per_page=100`, () => [], () => 'r1');
  gh.etagged(`${BASE}/pulls/7/reviews?per_page=100`, () => [], () => 'v1');
  gh.etagged(`${BASE}/commits/${SHA}/check-runs?per_page=100`, () => ({ check_runs: [] }), () => 'k1');
  return gh;
}

function build(gh: FakeGhApi, sidecar?: { request<T = unknown>(m: string, p: unknown): Promise<T> }) {
  const clock = new FakeClock(1_000_000_000);
  const engine = new FeedEngine({
    sidecar: sidecar ?? new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': NO_EVENTS }),
    degraded: () => undefined,
    repos: new FixedRepoResolver(`${HOST}/${FULL}`),
    prFeed: () => new GhPrFeed(gh, HOST),
    board: new FakeBoard(true, { tickets: [] }),
    store: new MemoryFeedStore(),
    clock,
    timers: new FakeTimers(),
    focus: new FakeFocus(true),
    settings: () => SETTINGS,
  });
  return { engine, clock };
}

const emptyListing = (over: Partial<PrListing['groups'][number]> = {}): PrListing => ({ me: 'alice-dev', fetchedAt: 1, groups: [{ repo: `${HOST}/${FULL}`, rows: [], ...over }] });

test('a refresh with a 304 changes nothing and costs one free request', async () => {
  const gh = world();
  const { engine, clock } = build(gh);
  const first = await engine.refreshOnDemand();
  assert.equal(first.prs.length, 1);
  gh.calls.length = 0;
  clock.time += 60_000;
  const second = await engine.refreshOnDemand();
  assert.deepEqual(gh.paths(), [NOTIFICATIONS_PATH], 'exactly one request, and it carries the Last-Modified it already holds');
  assert.equal(gh.calls[0]!.cond.lastModified, 'Wed, 07 Oct 2026 08:00:00 GMT');
  assert.deepEqual(second.prs, first.prs, 'the data is the same');
  assert.deepEqual(second.events, first.events);
  assert.ok(second.fetchedAt! > first.fetchedAt!, 'but the "last updated" moved: the check happened');
  assert.deepEqual(second.errors, {});
});

test('a click while a poll is running joins it: any number of clicks, one set of requests', async () => {
  const gh = world();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const inner = new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': NO_EVENTS });
  const { engine } = build(gh, { request: async (m, p) => (m === 'control/status' ? (await gate, inner.request(m, p)) : inner.request(m, p)) });
  const background = engine.refresh({ manual: false });
  await settle();
  const clicks = [engine.refreshOnDemand(), engine.refreshOnDemand(), engine.refreshOnDemand()];
  release();
  await Promise.all([background, ...clicks]);
  assert.equal(gh.count('notifications'), 1, 'GitHub was asked once');
  assert.equal((await background).prs.length, 1);
});

test('a 429 is honoured: the Retry-After starts a wait, the next click makes no request, and the page says when', async () => {
  const gh = world();
  const { engine, clock } = build(gh);
  await engine.refreshOnDemand();
  clock.time += 10 * 60_000;
  const events: ResilienceEvent[] = [];
  let lists = 0;
  let limited = true;
  // The listing is what GitHub rate-limits now (the PR refresh no longer waits for the feed): its 429 carries the Retry-After.
  const c = new RefreshController({
    name: 'prs',
    load: () => refreshPrs({ feed: engine, list: async () => (lists++, limited ? emptyListing({ error: 'HTTP 429: slow down', rateLimited: { retryAfterMs: 120_000 } }) : emptyListing()) }),
    backoffUntil: () => engine.view.backoffUntil,
    now: () => clock.now(),
    report: (e) => events.push(e),
  });
  const waiting = await c.trigger('manual');
  assert.equal(lists, 1);
  assert.equal(waiting.waitUntil, clock.now() + 120_000, 'the Retry-After of the server, not a guess');
  assert.equal(engine.view.prs.length, 1, 'a rate limit is not an empty list');
  assert.equal(events[0]?.stage, 'rate-limit');
  clock.time += 30_000;
  const again = await c.trigger('manual');
  assert.equal(lists, 1, 'inside the wait: no request at all, even from a click');
  assert.ok(again.waitUntil! > clock.now());
  clock.time += 120_000;
  limited = false;
  const done = await c.trigger('manual');
  assert.equal(lists, 2, 'after the wait the next click goes through');
  assert.equal(done.failed, undefined);
});

test('a refresh while J.O.B.S is stopped says so instead of reading anything', async () => {
  const gh = world();
  let lists = 0;
  const events: ResilienceEvent[] = [];
  const c = new RefreshController({
    name: 'prs',
    load: () => refreshPrs({ gate: async () => 'J.O.B.S is stopped. Resume it to refresh.', list: async () => (lists++, emptyListing()) }),
    now: () => 1,
    report: (e) => events.push(e),
  });
  const s = await c.trigger('manual');
  assert.match(s.failed ?? '', /stopped/);
  assert.equal(lists, 0);
  assert.equal(gh.calls.length, 0);
});

test('the feed poll that runs beside the listing still stops while J.O.B.S is stopped (it reports, it does not poll)', async () => {
  const gh = world();
  const { engine } = build(gh, new ScriptedSidecar({ 'control/status': { stopped: true }, 'mode/get': { mode: 'dev' }, 'inbox/diff': NO_EVENTS }));
  const view = await engine.refreshOnDemand();
  assert.match(view.refused ?? '', /stopped/);
  assert.equal(gh.calls.length, 0);
});
