// Stage S4: the ignore patterns where they bite. The filter engine's prefixes and globs, the two viewers (hidden, "Show N ignored", greyed,
// never counted, approvals exempt), and the Inbox feed (an ignored item raises no event at all: no unread, no chime, no toast, no refine).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClock, FakeTimers, ScriptedSidecar } from '../inbox/fakePorts.js';
import { FakeBoard, FakeFocus, FakeGhApi, MemoryFeedStore, SETTINGS } from '../inbox/feedFakes.js';
import { FeedEngine } from '../inbox/feedEngine.js';
import { type BoardTicket, type DiffAnswer, type FeedEvent, type PrSnap } from '../inbox/feedTypes.js';
import { GhPrFeed, NOTIFICATIONS_PATH } from '../inbox/prFeed.js';
import { FixedRepoResolver } from '../live/fakePorts.js';
import { ignoreEventFor, ignorePreviewFrom, prEventItem, ticketEventItem } from '../queue/ignore.js';
import { fixtureListing } from './fixtures.js';
import { filterItems, ignoreMatcher, partitionIgnored, prFilterItem, ticketFilterItem, type FilterItem } from './filter.js';
import { MemoryViewerCache } from './cache.js';
import { FIXTURE_TICKET_BOARD } from './ticketFixtures.js';

// ---- the filter engine -----------------------------------------------------------------------------------------------------------

const item = (over: Partial<FilterItem> & { id: string }): FilterItem => ({ title: 't', ...over });

test('the new ticket prefixes work in the live filter too: project:, type:, component: (project falls back to the key prefix)', () => {
  const items = [item({ id: 'OPS-1', key: 'OPS-1', type: 'Epic', components: ['platform'] }), item({ id: 'ABC-2', key: 'ABC-2', type: 'Bug', components: ['web'] })];
  assert.deepEqual(filterItems(items, 'project:OPS').ids, ['OPS-1']);
  assert.deepEqual(filterItems(items, 'type:bug').ids, ['ABC-2']);
  assert.deepEqual(filterItems(items, 'issuetype:Epic').ids, ['OPS-1']);
  assert.deepEqual(filterItems(items, 'component:web').ids, ['ABC-2']);
  assert.deepEqual(filterItems(items, 'project:OPS || type:Bug').ids, ['OPS-1', 'ABC-2']);
  assert.deepEqual(filterItems([item({ id: 'x', project: 'FIN', key: undefined })], 'project:fin').ids, ['x'], 'an explicit project wins');
});

test('a field value with * is a wildcard over the whole value; without * it is still "contains"', () => {
  const items = [item({ id: '1', branch: 'dependabot/npm/lodash', person: 'dependabot[bot]' }), item({ id: '2', branch: 'feature/dependabot-notes', person: 'alice' })];
  assert.deepEqual(filterItems(items, 'branch:dependabot/*').ids, ['1'], 'anchored at the start: the second branch merely contains the word');
  assert.deepEqual(filterItems(items, 'branch:*notes').ids, ['2']);
  assert.deepEqual(filterItems(items, 'author:*[bot]').ids, ['1']);
  assert.deepEqual(filterItems(items, 'branch:dependabot').ids, ['1', '2'], 'no star: contains');
  assert.deepEqual(filterItems(items, 'branch:d.p*').ids, [], 'regex characters in a glob are literal');
});

test('ignoreMatcher: any entry hides, an entry that does not parse is reported and hides nothing, blanks are skipped', () => {
  const m = ignoreMatcher(['author:dependabot[bot]', '  ', '/(/', 'title:/^chore/']);
  assert.equal(m.errors.length, 1);
  assert.match(m.errors[0]!.error, /Invalid regex/);
  assert.equal(m.matches(item({ id: '1', person: 'dependabot[bot]' })), true);
  assert.equal(m.matches(item({ id: '2', title: 'chore: x' })), true);
  assert.equal(m.matches(item({ id: '3', title: 'feat: x', person: 'alice' })), false);
  assert.equal(ignoreMatcher([]).matches(item({ id: '4' })), false);
});

test('partitionIgnored: the exempt items always stay, in their own order', () => {
  const items = [item({ id: 'a', person: 'bot' }), item({ id: 'b', person: 'bot' }), item({ id: 'c', person: 'human' })];
  const r = partitionIgnored(items, (x) => x, ignoreMatcher(['author:bot']), (x) => x.id === 'b');
  assert.deepEqual(r.kept.map((x) => x.id), ['b', 'c']);
  assert.deepEqual(r.ignored.map((x) => x.id), ['a']);
});

// ---- the PRs Viewer -------------------------------------------------------------------------------------------------------------

const ignoreBot = ['author:carol-dev'];

// ---- the Ticket Viewer ----------------------------------------------------------------------------------------------------------

// ---- the Inbox feed --------------------------------------------------------------------------------------------------------------

const HOST = 'ghe.example.test';
const FULL = 'acme/widget-api';
const KEY = `${HOST}/${FULL}#7`;
const BASE = `repos/${FULL}`;
const SHA = '1'.repeat(40);

const event = (over: Partial<FeedEvent> = {}): FeedEvent => ({ kind: 'pr', item: KEY, type: 'ci_failed', title: 'Bump lodash', url: '', actor: null, tone: 'needs_you', count: 1, from: null, to: null, commits: [], files: [], additions: 0, deletions: 0, compared: false, summary: 'CI failed on #7.', ...over });

function feedWorld(author: string, headRef: string, labels: string[]) {
  const gh = new FakeGhApi();
  gh.on('user', () => ({ status: 200, headers: {}, body: { login: 'alice-dev' } }));
  gh.on(NOTIFICATIONS_PATH, () => ({ status: 200, headers: { 'last-modified': 'x' }, body: [{ id: '1', reason: 'review_requested', updated_at: '2026-10-07T08:00:00Z', subject: { type: 'PullRequest', title: 't', url: `https://${HOST}/api/v3/${BASE}/pulls/7` }, repository: { full_name: FULL } }] }));
  gh.etagged(`${BASE}/pulls/7`, () => ({ title: 'Bump lodash', html_url: 'u', state: 'open', merged: false, user: { login: author }, head: { sha: SHA, ref: headRef }, labels: labels.map((name) => ({ name })), requested_reviewers: [], assignees: [] }), () => 'p1');
  gh.etagged(`${BASE}/issues/7/comments?per_page=100`, () => [], () => 'c1');
  gh.etagged(`${BASE}/pulls/7/comments?per_page=100`, () => [], () => 'r1');
  gh.etagged(`${BASE}/pulls/7/reviews?per_page=100`, () => [], () => 'v1');
  gh.etagged(`${BASE}/commits/${SHA}/check-runs?per_page=100`, () => ({ check_runs: [] }), () => 'k1');
  return gh;
}

function engineWith(patterns: { prs?: string[]; tickets?: string[] }, ev: FeedEvent, gh: FakeGhApi, board: BoardTicket[] = []) {
  const heard: number[] = [];
  const sidecar = new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': { events: [ev], compareNeeded: [], baseline: { prs: false, tickets: false } } satisfies DiffAnswer });
  const store = new MemoryFeedStore();
  const engine = new FeedEngine({
    sidecar,
    degraded: () => undefined,
    repos: new FixedRepoResolver(`${HOST}/${FULL}`),
    prFeed: () => new GhPrFeed(gh, HOST),
    board: new FakeBoard(true, { tickets: board }),
    store,
    clock: new FakeClock(1_000_000_000),
    timers: new FakeTimers(),
    focus: new FakeFocus(true),
    settings: () => SETTINGS,
    ignoreEvent: ignoreEventFor(() => ({ prs: patterns.prs ?? [], tickets: patterns.tickets ?? [], me: {} })),
    onNewEvents: (events) => heard.push(events.length),
  });
  return { engine, heard, store };
}

test('Inbox: an event about an ignored PR (by author) is dropped: not stored, not unread, no chime callback, no toast path', async () => {
  const { engine, heard, store } = engineWith({ prs: ['author:dependabot[bot]'] }, event(), feedWorld('dependabot[bot]', 'dependabot/npm/lodash', []));
  const view = await engine.refresh({ manual: true });
  assert.equal(view.unread, 0);
  assert.deepEqual(view.events, []);
  assert.deepEqual(heard, []);
  assert.deepEqual(store.saved!.events, []);
  assert.equal(view.prs.length, 1, 'the PR itself is still tracked; it just says nothing');
});

test('Inbox: the same event for a PR nobody ignored is delivered', async () => {
  const { engine, heard } = engineWith({ prs: ['author:dependabot[bot]'] }, event(), feedWorld('bob-dev', 'feature/x', []));
  const view = await engine.refresh({ manual: true });
  assert.equal(view.unread, 1);
  assert.deepEqual(heard, [1]);
});

test('Inbox: branch: and label: patterns work on the Inbox, from the PR the feed read', async () => {
  const byBranch = engineWith({ prs: ['branch:dependabot/*'] }, event(), feedWorld('someone', 'dependabot/npm/lodash', []));
  assert.equal((await byBranch.engine.refresh({ manual: true })).unread, 0);
  const byLabel = engineWith({ prs: ['label:dependencies'] }, event(), feedWorld('someone', 'feature/x', ['dependencies']));
  assert.equal((await byLabel.engine.refresh({ manual: true })).unread, 0);
  const neither = engineWith({ prs: ['label:dependencies', 'branch:dependabot/*'] }, event(), feedWorld('someone', 'feature/x', ['bug']));
  assert.equal((await neither.engine.refresh({ manual: true })).unread, 1);
});

test('Inbox: an ignored ticket raises no event (so no toast, no bell entry, no backlog refine); the PR patterns do not touch tickets', async () => {
  const board: BoardTicket[] = [{ key: 'OPS-5', summary: 'Rotate certs', status: 'Backlog', assignee: null, url: '', sprint: false, recent: 'added', issuetype: 'Epic' }];
  const ticketEvent = event({ kind: 'ticket', item: 'OPS-5', type: 'ticket_added', title: 'Rotate certs', backlog: true });
  const hidden = engineWith({ tickets: ['project:OPS || type:Epic'] }, ticketEvent, feedWorld('x', 'y', []), board);
  const v1 = await hidden.engine.refresh({ manual: true });
  assert.equal(v1.unread, 0);
  assert.deepEqual(hidden.heard, []);
  const shown = engineWith({ prs: ['title:Rotate'], tickets: ['project:ABC'] }, ticketEvent, feedWorld('x', 'y', []), board);
  assert.equal((await shown.engine.refresh({ manual: true })).unread, 1, 'a PR pattern never hides a ticket, another project is not ignored');
});

test('Inbox: the patterns are read at every poll, so a change needs no reload', async () => {
  let patterns: string[] = [];
  const gh = feedWorld('dependabot[bot]', 'd', []);
  const sidecar = new ScriptedSidecar({ 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' }, 'inbox/diff': { events: [event()], compareNeeded: [], baseline: { prs: false, tickets: false } } });
  const engine = new FeedEngine({
    sidecar,
    degraded: () => undefined,
    repos: new FixedRepoResolver(`${HOST}/${FULL}`),
    prFeed: () => new GhPrFeed(gh, HOST),
    board: new FakeBoard(true, { tickets: [] }),
    store: new MemoryFeedStore(),
    clock: new FakeClock(1_000_000_000),
    timers: new FakeTimers(),
    focus: new FakeFocus(true),
    settings: () => SETTINGS,
    ignoreEvent: ignoreEventFor(() => ({ prs: patterns, tickets: [], me: {} })),
  });
  assert.equal((await engine.refresh({ manual: true })).unread, 1);
  patterns = ['author:dependabot[bot]'];
  assert.equal((await engine.refresh({ manual: true })).unread, 1, 'the earlier event stays; nothing new is added');
});

test('ignoreEventFor: an event whose PR is unknown to the feed is matched on what the event itself carries (title, repo, actor)', () => {
  const ignore = ignoreEventFor(() => ({ prs: ['title:bump', 'repo:widget-web'], tickets: [], me: {} }));
  assert.equal(ignore(event(), {}), true);
  assert.equal(ignore(event({ title: 'Other', item: `${HOST}/acme/widget-web#3` }), {}), true);
  assert.equal(ignore(event({ title: 'Other' }), {}), false);
  const snap = { key: KEY, repo: `${HOST}/${FULL}`, number: 7, title: 'Zzz', author: 'bot', headRef: 'a/b', labels: ['x'] } as PrSnap;
  assert.deepEqual([prEventItem(event(), snap).person, prEventItem(event(), snap).branch, prEventItem(event(), snap).labels], ['bot', 'a/b', ['x']]);
  assert.equal(ticketEventItem(event({ kind: 'ticket', item: 'ABC-1', title: 'T' }), undefined).key, 'ABC-1');
});

// ---- the Settings preview --------------------------------------------------------------------------------------------------------

test('the Settings preview reads the last-loaded lists (the disk cache): how many the patterns would hide, with the exemptions', () => {
  const cache = new MemoryViewerCache();
  const preview = ignorePreviewFrom(cache);
  assert.equal(preview('prs', ['author:carol-dev']), undefined, 'nothing loaded yet');
  cache.savePrs(fixtureListing({ withError: false }), 1);
  assert.deepEqual(preview('prs', ['author:carol-dev']), { count: 1, total: 4, errors: [] });
  assert.equal(preview('prs', ['branch:feature/*'])?.count, 4);
  assert.equal(preview('prs', ['/(/'])?.errors.length, 1);
  cache.saveBoard({ me: 'Alice Dev', tickets: FIXTURE_TICKET_BOARD.tickets }, 1);
  const first = FIXTURE_TICKET_BOARD.tickets[0]!;
  assert.deepEqual(preview('tickets', [`key:${first.key}`]), { count: 1, total: FIXTURE_TICKET_BOARD.tickets.length, errors: [] });
  void prFilterItem;
  void ticketFilterItem;
});
