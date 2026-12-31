// The live inbox feed with fake ports: a 304 in steady state, backoff on a 429, failed is not empty, cadence.
// The real-sidecar diff is checked by the Rust tests and by sandbox scenarios n01 to n04.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FixedRepoResolver } from '../live/fakePorts.js';
import { FakeClock, FakeTimers, ScriptedSidecar } from './fakePorts.js';
import { FakeBoard, FakeFocus, FakeGhApi, MemoryFeedStore, SETTINGS } from './feedFakes.js';
import { FeedEngine } from './feedEngine.js';
import { RateLimitError, type DiffAnswer, type FeedEvent, type StoredEvent } from './feedTypes.js';
import type { RepoResolver } from '../live/ports.js';
import { GhPrFeed, NOTIFICATIONS_PATH } from './prFeed.js';
import type { GhApiPort, GhResponse } from './ghApi.js';

const HOST = 'ghe.example.test';
const FULL = 'acme/widget-api';
const KEY = `${HOST}/${FULL}#7`;
const BASE = `repos/${FULL}`;
const SHA1 = '1'.repeat(40);

const settle = async (n = 5): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

const NO_EVENTS: DiffAnswer = { events: [], compareNeeded: [], baseline: { prs: false, tickets: false } };

function thread(updated: string, reason = 'author') {
  return { id: '1', reason, updated_at: updated, subject: { type: 'PullRequest', title: 't', url: `https://${HOST}/api/v3/${BASE}/pulls/7` }, repository: { full_name: FULL } };
}

/** A GitHub whose PR #7 can change: head SHA, comments, notification time. */
function world() {
  const w = {
    updated: '2026-10-07T08:00:00Z',
    lastModified: 'Wed, 07 Oct 2026 08:00:00 GMT',
    head: SHA1,
    pull: 'p1',
    comments: [{ id: 1, user: { login: 'bob-dev' }, body: 'looks fine' }] as { id: number; user: { login: string }; body: string }[],
    commentsTag: 'c1',
    runs: [{ name: 'lint', status: 'completed', conclusion: 'success' }] as { name: string; status: string; conclusion: string | null }[],
    runsTag: 'k1',
  };
  const gh = new FakeGhApi();
  gh.on('user', () => ({ status: 200, headers: {}, body: { login: 'alice-dev' } }));
  gh.on(NOTIFICATIONS_PATH, (cond) => {
    if (cond.lastModified === w.lastModified) return { status: 304, headers: { 'x-poll-interval': '60', 'last-modified': w.lastModified }, body: undefined };
    return { status: 200, headers: { 'x-poll-interval': '60', 'last-modified': w.lastModified }, body: [thread(w.updated)] };
  });
  gh.etagged(`${BASE}/pulls/7`, () => ({ title: '[ABC-1] x', html_url: `https://${HOST}/${FULL}/pull/7`, state: 'open', merged: false, user: { login: 'alice-dev' }, head: { sha: w.head }, requested_reviewers: [], assignees: [] }), () => w.pull);
  gh.etagged(`${BASE}/issues/7/comments?per_page=100`, () => w.comments, () => w.commentsTag);
  gh.etagged(`${BASE}/pulls/7/comments?per_page=100`, () => [], () => 'r1');
  gh.etagged(`${BASE}/pulls/7/reviews?per_page=100`, () => [], () => 'v1');
  gh.on(`${BASE}/commits/${SHA1}/check-runs?per_page=100`, (cond) => (cond.etag === w.runsTag ? { status: 304, headers: { etag: w.runsTag }, body: undefined } : { status: 200, headers: { etag: w.runsTag }, body: { check_runs: w.runs } }));
  gh.etagged(`${BASE}/commits/${'2'.repeat(40)}/check-runs?per_page=100`, () => ({ check_runs: [] }), () => 'k2');
  gh.on(`${BASE}/compare/${SHA1}...${'2'.repeat(40)}`, () => ({ status: 200, headers: {}, body: { total_commits: 1, commits: [], files: [] } }));
  return { w, gh };
}

function build(opts: { gh: FakeGhApi; board?: FakeBoard; sidecar?: ScriptedSidecar; focused?: boolean; store?: MemoryFeedStore; sound?: (e: StoredEvent[], f: boolean) => void; settings?: Partial<typeof SETTINGS>; repos?: RepoResolver; defaultHost?: () => Promise<string | undefined>; feedFor?: (host: string) => void }) {
  const clock = new FakeClock(1_000_000_000);
  const timers = new FakeTimers();
  const focus = new FakeFocus(opts.focused ?? true);
  const store = opts.store ?? new MemoryFeedStore();
  const sidecar =
    opts.sidecar ??
    new ScriptedSidecar({
      'control/status': { stopped: false },
      'mode/get': { mode: 'dev' },
      'inbox/diff': NO_EVENTS,
    });
  const board = opts.board ?? new FakeBoard(true, { tickets: [] });
  const views: number[] = [];
  const engine = new FeedEngine({
    sidecar,
    degraded: () => undefined,
    repos: opts.repos ?? new FixedRepoResolver(`${HOST}/${FULL}`),
    ...(opts.defaultHost ? { defaultHost: opts.defaultHost } : {}),
    prFeed: (host) => {
      opts.feedFor?.(host);
      return new GhPrFeed(opts.gh, HOST);
    },
    board,
    store,
    clock,
    timers,
    focus,
    settings: () => ({ ...SETTINGS, ...opts.settings }),
    onChange: (v) => views.push(v.unread),
    onNewEvents: (events, ctx) => opts.sound?.(events, ctx.focused),
  });
  return { engine, clock, timers, focus, store, sidecar, board, views };
}

test('the first poll is a baseline; the second, in steady state, is one 304 and nothing else', async () => {
  const { gh } = world();
  const { engine, sidecar } = build({ gh });
  const first = await engine.refresh({ manual: true });
  assert.equal(first.prs.length, 1);
  assert.equal(first.prs[0]!.key, KEY);
  assert.equal(first.prs[0]!.mine, true);
  // user, notifications, then the five per-PR reads. No Last-Modified was sent: there was no baseline.
  assert.equal(gh.count('notifications'), 1);
  assert.equal(gh.calls.find((c) => c.path === NOTIFICATIONS_PATH)!.cond.lastModified, undefined);

  gh.calls.length = 0;
  const second = await engine.refresh({ manual: true });
  assert.deepEqual(gh.paths(), [NOTIFICATIONS_PATH], 'steady state is exactly one request');
  assert.equal(gh.calls[0]!.cond.lastModified, 'Wed, 07 Oct 2026 08:00:00 GMT');
  assert.equal(second.prs.length, 1, 'a 304 keeps the PRs; it does not empty them');
  assert.deepEqual(second.errors, {});
  assert.equal(sidecar.methods().filter((m) => m === 'inbox/diff').length, 2, 'the local diff is cheap; GitHub was asked once');
});

test('a changed thread re-reads only that PR, and each unchanged resource answers 304 to its ETag', async () => {
  const { w, gh } = world();
  const { engine } = build({ gh });
  await engine.refresh({ manual: true });
  // A new comment lands: the notification moves, the issue-comments ETag moves; everything else is unchanged.
  w.updated = '2026-10-07T08:30:00Z';
  w.lastModified = 'Wed, 07 Oct 2026 08:30:00 GMT';
  w.commentsTag = 'c2';
  w.comments = [...w.comments, { id: 2, user: { login: 'bob-dev' }, body: 'one more thing' }];
  gh.calls.length = 0;
  const view = await engine.refresh({ manual: true });
  const sent = (prefix: string) => gh.calls.filter((c) => c.path.startsWith(prefix));
  assert.equal(sent(`${BASE}/pulls/7`).filter((c) => c.path === `${BASE}/pulls/7`).length, 1);
  for (const c of gh.calls.filter((x) => x.path.startsWith(BASE))) {
    if (c.path.includes('/issues/7/comments')) assert.equal(c.cond.etag, 'c1');
    else assert.ok(c.cond.etag, `${c.path} was conditional`);
  }
  assert.equal(view.prs[0]!.comments.length, 2, 'the issue comment list is replaced by the new 200');
  assert.equal(view.prs[0]!.comments.filter((c) => c.user === 'bob-dev').length, 2);
});

test('a 429 backs off for Retry-After, skips automatic polls, and a manual refresh still goes through', async () => {
  const { w, gh } = world();
  const { engine, clock, timers, store } = build({ gh });
  engine.start();
  await settle();
  w.lastModified = 'Wed, 07 Oct 2026 09:00:00 GMT';
  gh.on(NOTIFICATIONS_PATH, () => new RateLimitError('HTTP 429: slow down', 120_000, 429));
  clock.time += 10 * 60_000;
  const limited = await engine.refresh({ manual: false });
  assert.match(limited.errors.prs ?? '', /slow down/);
  assert.equal(limited.backoffUntil, clock.now() + 120_000);
  assert.equal(limited.prs.length, 1, 'a rate limit is not an empty list');
  assert.equal(store.saved!.backoff.attempts, 1);

  // The armed timer waits at least until the backoff ends.
  const armed = [...timers.armed.values()].at(-1)!;
  assert.ok(armed.ms >= 120_000, `armed for ${armed.ms}`);

  gh.calls.length = 0;
  clock.time += 30_000; // still inside the backoff
  await engine.refresh({ manual: false });
  assert.equal(gh.calls.length, 0, 'no request while backing off');
  await engine.refresh({ manual: true });
  assert.equal(gh.count('notifications'), 1, 'manual refresh is always allowed');
});

test('backoff doubles without a Retry-After, honours it with one, and clears on success', async () => {
  const { gh } = world();
  const { engine, clock, store } = build({ gh });
  await engine.refresh({ manual: true });
  gh.on(NOTIFICATIONS_PATH, () => new RateLimitError('HTTP 403: rate limit', undefined, 403));
  await engine.refresh({ manual: true });
  const first = store.saved!.backoff;
  await engine.refresh({ manual: true });
  const second = store.saved!.backoff;
  assert.equal(second.attempts, 2);
  assert.equal(first.until - clock.now(), 60_000);
  assert.equal(second.until - clock.now(), 120_000);
  gh.on(NOTIFICATIONS_PATH, () => ({ status: 304, headers: {}, body: undefined }));
  await engine.refresh({ manual: true });
  assert.deepEqual(store.saved!.backoff, { attempts: 0, until: 0 });
});

test('failed is not empty: a failing source is reported, its old snapshot is kept and nothing is diffed for it', async () => {
  const { gh } = world();
  const board = new FakeBoard(true, { tickets: [{ key: 'ABC-1', summary: 's', status: 'To Do', assignee: null, url: '', sprint: true }], me: 'Alice Dev' });
  const { engine, sidecar } = build({ gh, board });
  await engine.refresh({ manual: true });
  const before = engine.view;
  assert.equal(before.prs.length, 1);
  assert.equal(before.board?.tickets.length, 1);

  gh.on(NOTIFICATIONS_PATH, () => new Error('gh api notifications failed: not signed in'));
  board.result = new Error('MCP tool reported an error: timeout');
  sidecar.calls.length = 0;
  const after = await engine.refresh({ manual: true });
  assert.match(after.errors.prs ?? '', /not signed in/);
  assert.match(after.errors.board ?? '', /timeout/);
  assert.equal(after.prs.length, 1, 'the PR list is kept, not emptied');
  assert.equal(after.board?.tickets.length, 1, 'the board is kept, not emptied');
  assert.equal(sidecar.methods().includes('inbox/diff'), false, 'a failed source is never diffed');
});

test('a partial board (no sprint on a Kanban project) is shown, flagged, and does not move the baseline', async () => {
  const { gh } = world();
  const board = new FakeBoard(true, { tickets: [{ key: 'ABC-2', summary: 's', status: 'To Do', assignee: null, url: '', sprint: false }], warning: 'the current sprint could not be read: no sprint' });
  const { engine, store } = build({ gh, board });
  const view = await engine.refresh({ manual: true });
  assert.match(view.errors.board ?? '', /sprint could not be read/);
  assert.equal(view.board?.tickets.length, 1);
  assert.equal(store.saved!.snapshot.tickets, undefined, 'the half-read board is not the baseline');
});

test('Jira that is not connected is a failure on an automatic poll, not an empty board', async () => {
  const { gh } = world();
  const board = new FakeBoard(false);
  const { engine } = build({ gh, board });
  const view = await engine.refresh({ manual: false });
  assert.match(view.errors.board ?? '', /not connected/);
  assert.equal(board.loads, 0, 'an automatic poll never prompts for the token');
  const manual = await engine.refresh({ manual: true });
  assert.equal(board.loads, 1);
  assert.equal(manual.errors.board, undefined);
});

test('a missing project key is reported rather than shown as an empty board', async () => {
  const { gh } = world();
  const { engine } = build({ gh, settings: { projectKey: '' } });
  const view = await engine.refresh({ manual: true });
  assert.match(view.errors.board ?? '', /jobs\.jira\.projectKey/);
});

test('events are stored, counted unread until seen, and the chime callback hears them', async () => {
  const { gh } = world();
  const event: FeedEvent = { kind: 'pr', item: KEY, type: 'ci_failed', title: 't', url: '', actor: null, tone: 'needs_you', count: 1, from: null, to: null, commits: [], files: [], additions: 0, deletions: 0, compared: false, summary: 'CI failed on #7 "t": lint.' };
  const heard: { n: number; focused: boolean }[] = [];
  const sidecar = new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': { ...NO_EVENTS, events: [event] } });
  const { engine, store } = build({ gh, sidecar, sound: (e, f) => heard.push({ n: e.length, focused: f }) });
  const view = await engine.refresh({ manual: true });
  assert.equal(view.unread, 1);
  assert.deepEqual(heard, [{ n: 1, focused: true }]);
  assert.equal(store.saved!.events[0]!.summary, event.summary);
  await engine.markSeen();
  assert.equal(engine.view.unread, 0);
});

test('a head SHA that moved asks for compare, then hands the payloads to the second diff', async () => {
  const { w, gh } = world();
  const need: DiffAnswer = { events: [], compareNeeded: [{ item: KEY, repo: `${HOST}/${FULL}`, from: SHA1, to: '2'.repeat(40) }], baseline: { prs: false, tickets: false } };
  let calls = 0;
  const sidecar = new ScriptedSidecar({
    'control/status': { stopped: false },
    'mode/get': { mode: 'dev' },
    'inbox/diff': (params: unknown) => {
      calls += 1;
      const p = params as { compares?: Record<string, unknown> };
      if (calls === 1) return NO_EVENTS; // baseline poll
      return p.compares ? NO_EVENTS : need;
    },
  });
  const { engine } = build({ gh, sidecar });
  await engine.refresh({ manual: true });
  w.head = '2'.repeat(40);
  w.pull = 'p2';
  w.updated = '2026-10-07T09:00:00Z';
  w.lastModified = 'Wed, 07 Oct 2026 09:00:00 GMT';
  await engine.refresh({ manual: true });
  assert.equal(gh.count(`${BASE}/compare/`), 1);
  const last = sidecar.calls.at(-1)!.params as { compares: Record<string, unknown> };
  assert.ok(last.compares[KEY], 'the second diff carries the compare payload');
});

test('a failed diff keeps the old baseline and request state, so the change is found again', async () => {
  const { w, gh } = world();
  let fail = false;
  const sidecar = new ScriptedSidecar({
    'control/status': { stopped: false },
    'mode/get': { mode: 'dev' },
    'inbox/diff': () => (fail ? new Error('sidecar gone') : NO_EVENTS),
  });
  const { engine, store } = build({ gh, sidecar });
  await engine.refresh({ manual: true });
  const cursor = store.saved!.http.notifCursor;
  w.updated = '2026-10-07T10:00:00Z';
  w.lastModified = 'Wed, 07 Oct 2026 10:00:00 GMT';
  w.commentsTag = 'c9';
  fail = true;
  const view = await engine.refresh({ manual: true });
  assert.match(view.errors.diff ?? '', /sidecar gone/);
  assert.equal(store.saved!.http.notifCursor, cursor, 'the cursor did not move past what was never diffed');
});

test('PO mode never reads pull requests', async () => {
  const { gh } = world();
  const sidecar = new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'po' }, 'inbox/diff': NO_EVENTS });
  const { engine } = build({ gh, sidecar });
  await engine.refresh({ manual: true });
  assert.equal(gh.calls.length, 0);
});

test('a stopped J.O.B.S refuses to poll and says so', async () => {
  const { gh } = world();
  const sidecar = new ScriptedSidecar({ 'control/status': { stopped: true } });
  const { engine } = build({ gh, sidecar });
  const view = await engine.refresh({ manual: true });
  assert.match(view.refused ?? '', /stopped/);
  assert.equal(gh.calls.length, 0);
});

test('cadence: 10 minutes focused, 30 unfocused, the one timer re-armed on a focus change and cleared on dispose', async () => {
  const { gh } = world();
  const { engine, timers, focus, clock } = build({ gh });
  engine.start();
  await settle();
  assert.equal(timers.armed.size, 1);
  assert.equal([...timers.armed.values()][0]!.ms, 10 * 60_000);

  focus.isFocused = false;
  engine.setFocused(false);
  assert.equal(timers.armed.size, 1, 'still exactly one timer');
  assert.equal([...timers.armed.values()][0]!.ms, 30 * 60_000);

  clock.time += 25 * 60_000;
  focus.isFocused = true;
  engine.setFocused(true);
  assert.equal([...timers.armed.values()][0]!.ms, 1000, 'focus returned and a poll is overdue: the floor, not a stampede');

  engine.dispose();
  assert.equal(timers.armed.size, 0, 'nothing runs once the window closes');
});

test('settings change the cadence', async () => {
  const { gh } = world();
  const { engine, timers } = build({ gh, settings: { focusedMinutes: 3 } });
  engine.start();
  await settle();
  assert.equal([...timers.armed.values()][0]!.ms, 3 * 60_000);
  engine.dispose();
});

test('X-Poll-Interval is a floor under the cadence', async () => {
  const { gh } = world();
  gh.on(NOTIFICATIONS_PATH, () => ({ status: 200, headers: { 'x-poll-interval': '3600' }, body: [thread('2026-10-07T08:00:00Z')] }));
  const { engine, timers } = build({ gh, settings: { focusedMinutes: 1 } });
  engine.start();
  await settle();
  assert.ok([...timers.armed.values()].at(-1)!.ms >= 3600 * 1000);
  engine.dispose();
});

test('the design notes F8: a failure EPISODE is reported once (stale snapshot kept), the next one only after a poll that worked', async () => {
  const { setResilienceSink, NO_REPORTS } = await import('../resilience/report.js');
  const seen: { kind: string; via?: string; stage?: string }[] = [];
  setResilienceSink({ report: (e) => void seen.push(e) });
  try {
    const { gh } = world();
    const { engine } = build({ gh });
    await engine.refresh({ manual: true });
    gh.on(NOTIFICATIONS_PATH, () => new Error('gh api notifications failed: HTTP 502'));
    await engine.refresh({ manual: true });
    await engine.refresh({ manual: true });
    assert.equal(seen.length, 1, 'one report for the episode, not one per poll');
    assert.deepEqual([seen[0]!.kind, seen[0]!.via, seen[0]!.stage], ['inbox_poll_backoff', 'stale-cache', 'poll']);
    gh.on(NOTIFICATIONS_PATH, () => ({ status: 200, headers: { 'x-poll-interval': '60', 'last-modified': 'Wed, 07 Oct 2026 08:00:00 GMT' }, body: [thread('2026-10-07T08:00:00Z')] }));
    await engine.refresh({ manual: true });
    gh.on(NOTIFICATIONS_PATH, () => new Error('gh api notifications failed: HTTP 502'));
    await engine.refresh({ manual: true });
    assert.equal(seen.length, 2, 'a new episode after a good poll');
  } finally {
    setResilienceSink(NO_REPORTS);
  }
});

test('A snapshot stored before one-run-per-check (a check listed twice) is read again, never kept on a 304; a clean one is', async () => {
  const { w, gh } = world();
  w.runs = [
    { name: 'e2e', status: 'in_progress', conclusion: null },
    { name: 'e2e', status: 'completed', conclusion: 'cancelled' },
  ];
  const feed = new GhPrFeed(gh, HOST);
  const first = await feed.poll({ prs: undefined, http: { etags: {} }, me: 'alice-dev' });
  const snap = first.prs![KEY]!;
  assert.deepEqual(snap.checks.map((c) => [c.name, c.conclusion]), [['e2e', null]], 'stored one run per name');
  // As it was stored before the rule: both runs, and the check-runs ETag that answers 304.
  const stale = { ...snap, checks: [{ name: 'e2e', conclusion: 'cancelled' }, { name: 'e2e', conclusion: null }] };
  w.updated = '2026-10-07T09:00:00Z';
  w.lastModified = 'Wed, 07 Oct 2026 09:00:00 GMT';
  gh.calls.length = 0;
  const again = await feed.poll({ prs: { [KEY]: stale }, http: first.http, me: 'alice-dev' });
  const runsCall = gh.calls.find((c) => c.path.includes('/check-runs'))!;
  assert.equal(runsCall.cond.etag, undefined, 'asked without its ETag, so GitHub answers in full');
  assert.deepEqual(again.prs![KEY]!.checks.map((c) => [c.name, c.conclusion]), [['e2e', null]]);
  gh.calls.length = 0;
  w.updated = '2026-10-07T09:30:00Z';
  w.lastModified = 'Wed, 07 Oct 2026 09:30:00 GMT';
  await feed.poll({ prs: again.prs, http: again.http, me: 'alice-dev' });
  assert.equal(gh.calls.find((c) => c.path.includes('/check-runs'))!.cond.etag, 'k1', 'a clean snapshot keeps the cheap 304');
});

test('A workflow started by hand on the head commit is not one of the pull request\'s checks; a snapshot stored before the rule is read again once', async () => {
  const { w, gh } = world();
  w.runs = [
    { name: 'Build IPA', status: 'completed', conclusion: 'success', check_suite: { id: 11 } },
    { name: 'Detox', status: 'completed', conclusion: 'failure', check_suite: { id: 22 } },
  ] as unknown as typeof w.runs;
  gh.on(`${BASE}/actions/runs?head_sha=${SHA1}&per_page=100`, () => ({ status: 200, headers: {}, body: { workflow_runs: [{ event: 'pull_request', check_suite_id: 11 }, { event: 'workflow_dispatch', check_suite_id: 22 }] } }));
  const feed = new GhPrFeed(gh, HOST);
  const first = await feed.poll({ prs: undefined, http: { etags: {} }, me: 'alice-dev' });
  assert.deepEqual(first.prs![KEY]!.checks.map((c) => [c.name, c.conclusion]), [['Build IPA', 'success']]);
  const { prChecksOnly: _, ...stale } = { ...first.prs![KEY]!, checks: [...first.prs![KEY]!.checks, { name: 'Detox', conclusion: 'failure' }] };
  w.updated = '2026-10-07T09:00:00Z';
  w.lastModified = 'Wed, 07 Oct 2026 09:00:00 GMT';
  gh.calls.length = 0;
  const again = await feed.poll({ prs: { [KEY]: stale }, http: first.http, me: 'alice-dev' });
  assert.equal(gh.calls.find((c) => c.path.includes('/check-runs'))!.cond.etag, undefined, 'the old snapshot is asked again in full');
  assert.deepEqual(again.prs![KEY]!.checks.map((c) => c.name), ['Build IPA']);
});

test('more than 30 changed pull requests: the rest are read on the next poll, none is called a failure, and the cursor then moves', async () => {
  const at = (i: number) => `2026-10-07T08:${String(59 - i).padStart(2, '0')}:00Z`;
  const threads = Array.from({ length: 31 }, (_, i) => ({ reason: 'author', updated_at: at(i), subject: { type: 'PullRequest', url: `https://x/repos/o/r/pulls/${i + 1}` }, repository: { full_name: 'o/r' } }));
  const read: number[] = [];
  const api: GhApiPort = {
    async get(p: string): Promise<GhResponse> {
      if (p === NOTIFICATIONS_PATH) return { status: 200, headers: { 'last-modified': 'lm' }, body: threads };
      const m = /pulls\/(\d+)$/.exec(p);
      if (m) read.push(Number(m[1]));
      return { status: 200, headers: {}, body: m ? { title: 't', state: 'open', head: {}, user: { login: 'alice-dev' } } : [] };
    },
  };
  const feed = new GhPrFeed(api, HOST);
  const first = await feed.poll({ prs: undefined, http: { etags: {} }, me: 'alice-dev' });
  assert.equal(read.length, 30);
  assert.deepEqual(first.failed, []);
  assert.equal(first.http.notifCursor, undefined, 'held until all are read');
  read.length = 0;
  const second = await feed.poll({ prs: first.prs, http: first.http, me: 'alice-dev' });
  assert.deepEqual(read, [31]);
  assert.equal(Object.keys(second.prs!).length, 31);
  assert.equal(second.http.notifCursor, at(0));
});

test('a workspace folder that holds the repositories (not one itself) still reads the pull requests, on the default host', async () => {
  const { gh } = world();
  const hosts: string[] = [];
  const none: RepoResolver = { resolveRepo: async () => { throw new Error('could not tell which GitHub repository this workspace is: not a git repository'); } };
  const { engine } = build({ gh, repos: none, defaultHost: async () => HOST, feedFor: (h) => hosts.push(h) });
  const view = await engine.refresh({ manual: true });
  assert.deepEqual(hosts, [HOST]);
  assert.equal(view.errors.prs, undefined);
  assert.equal(view.prs.length, 1);
});
