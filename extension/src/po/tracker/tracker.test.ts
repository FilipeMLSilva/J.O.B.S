// S0 M3: the PO tracker model, its sources over fakes, the sort rules, stale and blocked, and the draft numbers.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkRecord } from '../../cockpit/ledger.js';
import { FakeJira } from '../../jira/fakeJira.js';
import type { JiraRawIssue } from '../../jira/types.js';
import { DAY_MS } from '../../queue/states.js';
import { DEFAULT_LIFECYCLE, memento, poRig } from '../actions/fakes.js';
import { ChangeBook } from './changeBook.js';
import { CreationBook, createdTitle, creatingTitle, DraftNumbers, BATCH_COUNTER_KEY, DRAFT_NUMBER_RE, normaliseDraftNumber } from './creations.js';
import { hasJiraKey } from './options.js';
import { classifyIssue, fetchJiraItems, normalizeIssue, scopeJql, type TrackerContext } from './jira.js';
import { agentRunsFromLedger, buildTracker } from './model.js';
import { readTracker } from './sources.js';
import type { TrackerIssue } from './types.js';

const NOW = Date.UTC(2026, 9, 29, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
const me = { name: 'alice', displayName: 'Alice A' };
const PRIORITIES = ['Highest', 'High', 'Medium', 'Low'];

function ctx(over: Partial<TrackerContext> = {}): TrackerContext {
  return { now: NOW, me, lifecycle: DEFAULT_LIFECYCLE, staleDays: 5, priorities: PRIORITIES, changeKept: () => false, ...over };
}

interface RawOver {
  status?: string;
  statusCategory?: string;
  priority?: string;
  labels?: string[];
  updated?: number;
  reporter?: string;
  comments?: { id: string; author: string; body: string; at: number }[];
  links?: unknown[];
  flagged?: boolean;
}

function raw(key: string, o: RawOver = {}): JiraRawIssue {
  return {
    key,
    fields: {
      summary: `Summary of ${key}`,
      status: { name: o.status ?? 'To Do', statusCategory: { key: o.statusCategory ?? 'new' } },
      priority: { name: o.priority ?? 'Medium' },
      labels: o.labels ?? [],
      project: { key: key.replace(/-\d+$/, '') },
      reporter: { name: o.reporter ?? 'alice', displayName: o.reporter === 'ghopper' ? 'G. Hopper' : 'Alice A' },
      created: iso(NOW - 30 * DAY_MS),
      updated: iso(o.updated ?? NOW - DAY_MS),
      issuelinks: o.links ?? [],
      ...(o.flagged ? { flagged: true } : {}),
      comment: { comments: (o.comments ?? []).map((c) => ({ id: c.id, body: c.body, created: iso(c.at), author: { name: c.author === 'Alice A' ? 'alice' : 'ghopper', displayName: c.author } })) },
    },
  };
}

const issue = (key: string, o: RawOver = {}, history?: unknown): TrackerIssue => normalizeIssue(raw(key, o), { me, priorities: PRIORITIES, now: NOW }, history);
const item = (key: string, o: RawOver = {}, c: Partial<TrackerContext> = {}, history?: unknown) => classifyIssue(issue(key, o, history), ctx(c));

const history = (author: { name: string; displayName: string }, field: string, from: string, to: string, at: number) => ({ changelog: { histories: [{ id: '77', author, created: iso(at), items: [{ field, fromString: from, toString: to }] }] } });
const HOPPER = { name: 'ghopper', displayName: 'G. Hopper' };

test('The mention phrase escapes what Jira\'s text search reads as a range or a fuzzy query (an unescaped [~name] fails the whole search with HTTP 400)', () => {
  const jql = scopeJql(['SHOP'], { ...me, name: 'user42' })!;
  for (const phrase of [...jql.matchAll(/~ "([^"]*)"/g)].map((m) => m[1]!)) assert.doesNotMatch(phrase.replace(/\\\\./g, ''), /[[\]~]/, phrase);
  assert.match(jql, /comment ~ "\\\\\[\\\\~user42\\\\\]"/);
});

test('scopeJql: the PO\'s projects, what they reported or are mentioned on, and what J.O.B.S created; nothing without a project', () => {
  assert.equal(scopeJql([], me), undefined);
  assert.equal(scopeJql(['bad key', '1x'], me), undefined);
  assert.equal(
    scopeJql(['shop', 'BILL'], me, ['SHOP-77', 'nope']),
    'project in (SHOP, BILL) AND (reporter = currentUser() OR comment ~ "\\\\[\\\\~alice\\\\]" OR description ~ "\\\\[\\\\~alice\\\\]" OR key in (SHOP-77)) ORDER BY updated DESC',
  );
});

test('a ticket moved to Pending is red; a developer question, new comments, a flag and a change by someone else are amber', () => {
  const pending = item('SHOP-1', { status: 'Pending' })!;
  assert.deepEqual([pending.kind, pending.pill, pending.tone], ['pending', 'Decide', 'yellow']);
  const q = item('SHOP-2', { comments: [{ id: '1', author: 'G. Hopper', body: 'Can the basket last 7 days?', at: NOW - 3 * DAY_MS }] })!;
  assert.deepEqual([q.kind, q.pill, q.tone, q.since], ['developer-question', 'Reply', 'yellow', NOW - 3 * DAY_MS]);
  const c = item('SHOP-3', { comments: [{ id: '1', author: 'G. Hopper', body: 'Updated the mock-up.', at: NOW - DAY_MS }, { id: '2', author: 'G. Hopper', body: 'And the copy.', at: NOW - 2 * DAY_MS }] })!;
  assert.deepEqual([c.kind, c.detail], ['comment', '2 new comments']);
  assert.equal(c.since, NOW - 2 * DAY_MS, 'the longest waiting comment');
  const f = item('SHOP-4', { flagged: true })!;
  assert.deepEqual([f.kind, f.pill], ['blocked', 'Unblock'], 'a flag is an impediment: blocked');
  const changed = item('SHOP-5', {}, {}, history(HOPPER, 'description', 'old', 'new', NOW - 2 * DAY_MS))!;
  assert.deepEqual([changed.kind, changed.detail], ['changed', 'G. Hopper changed the description']);
});

test('a reply by the PO answers the comments; a change they kept, or made themself, or a Done ticket, needs nothing', () => {
  assert.equal(item('SHOP-6', { comments: [{ id: '1', author: 'G. Hopper', body: 'Why?', at: NOW - 3 * DAY_MS }, { id: '2', author: 'Alice A', body: 'Because.', at: NOW - 2 * DAY_MS }] }), undefined);
  assert.equal(item('SHOP-7', {}, { changeKept: () => true }, history(HOPPER, 'description', 'a', 'b', NOW - DAY_MS)), undefined);
  assert.equal(item('SHOP-8', {}, {}, history(me, 'description', 'a', 'b', NOW - DAY_MS)), undefined);
  assert.equal(item('SHOP-9', { status: 'Done', statusCategory: 'done', flagged: true }), undefined);
  assert.equal(item('SHOP-10', {}, {}, history(HOPPER, 'description', 'a', 'b', NOW - 40 * DAY_MS)), undefined, 'a change older than the window is history');
});

test('stale: a refinement ticket crosses the threshold and appears (amber, "Stale", "N days untouched"), is touched and disappears', () => {
  const at = (days: number, c: Partial<TrackerContext> = {}) => item('SHOP-20', { labels: ['po-check'], updated: NOW - days * DAY_MS }, c);
  assert.equal(at(5), undefined, 'exactly 5 days is not yet more than 5');
  const stale = at(6)!;
  assert.deepEqual([stale.kind, stale.pill, stale.tone, stale.detail], ['stale', 'Refine', 'yellow', '6 days untouched']);
  assert.equal(stale.since, NOW - 6 * DAY_MS);
  assert.equal(at(0), undefined, 'touched: gone');
  assert.equal(at(6, { staleDays: 10 }), undefined, 'jobs.po.staleDays moves the line');
  assert.ok(at(11, { staleDays: 10 }));
  assert.equal(item('SHOP-21', { updated: NOW - 30 * DAY_MS }), undefined, 'a ticket outside refinement is never stale');
  assert.equal(item('SHOP-22', { labels: ['po-check', 'backlog-ready'], updated: NOW - 30 * DAY_MS }), undefined, 'Backlog ready is done refining');
  assert.ok(item('SHOP-23', { labels: ['refine-by-devs'], updated: NOW - 9 * DAY_MS }));
  const byStatus = item('SHOP-24', { status: 'Refining', updated: NOW - 9 * DAY_MS }, { lifecycle: { ...DEFAULT_LIFECYCLE, mode: 'statuses', poCheck: 'Refining' } });
  assert.equal(byStatus?.kind, 'stale', 'statuses mode reads the status');
});

test('blocked: a blocked label, a flag or a blocks link from an open ticket makes it red with the reason; it clears when unblocked', () => {
  const link = (otherKey: string, otherStatus: string, cat: string) => [{ type: { name: 'Blocks' }, inwardIssue: { key: otherKey, fields: { status: { name: otherStatus, statusCategory: { key: cat } } } } }];
  const byLink = item('SHOP-30', { links: link('OPS-4', 'In Progress', 'indeterminate') })!;
  assert.deepEqual([byLink.kind, byLink.pill, byLink.tone, byLink.detail], ['blocked', 'Unblock', 'red', 'Blocked by OPS-4 (In Progress)']);
  assert.equal(item('SHOP-30', { links: link('OPS-4', 'Done', 'done') }), undefined, 'the blocker is done: cleared');
  assert.equal(item('SHOP-30', {}), undefined, 'the link is gone: cleared');
  assert.equal(item('SHOP-31', { labels: ['blocked'] })!.detail, 'Marked as blocked');
  assert.equal(item('SHOP-31', { labels: [] }), undefined, 'label removed: cleared');
  assert.equal(item('SHOP-32', { flagged: true })!.detail, 'Flagged as an impediment');
  const outward = [{ type: { name: 'Blocks' }, outwardIssue: { key: 'OPS-9', fields: { status: { name: 'To Do', statusCategory: { key: 'new' } } } } }];
  assert.equal(item('SHOP-33', { links: outward }), undefined, 'a ticket that blocks others is not itself blocked');
});

test('one row per ticket: the most urgent reason leads and the others ride along', () => {
  const i = item('SHOP-40', { status: 'Pending', labels: ['blocked', 'po-check'], updated: NOW - 9 * DAY_MS, comments: [{ id: '1', author: 'G. Hopper', body: 'ping', at: NOW - DAY_MS }] })!;
  assert.equal(i.kind, 'pending');
  assert.deepEqual(i.also, ['blocked', 'comment', 'stale']);
});

test('Needs you sorts by priority, then the longest waiting; the other groups by most recent', () => {
  const rows = [
    item('SHOP-51', { status: 'Pending', priority: 'Low', updated: NOW - 9 * DAY_MS })!,
    item('SHOP-52', { status: 'Pending', priority: 'Highest', updated: NOW - 1 * DAY_MS })!,
    item('SHOP-53', { status: 'Pending', priority: 'Highest', updated: NOW - 4 * DAY_MS })!,
    item('SHOP-54', { status: 'Pending', priority: 'Medium', updated: NOW - 6 * DAY_MS })!,
  ];
  const view = buildTracker({ jira: rows, agents: [], creations: [] });
  assert.deepEqual(view.needsYou.map((r) => r.key), ['SHOP-53', 'SHOP-52', 'SHOP-54', 'SHOP-51']);
  assert.equal(view.needYouCount, 4);
  const agents = agentRunsFromLedger([ledger('r1', 'SHOP-60', 'refine', 'running', NOW - 5000), ledger('r2', 'SHOP-61', 'write', 'running', NOW - 1000), ledger('r3', 'SHOP-62', 'refine', 'done', NOW)]);
  const v2 = buildTracker({ jira: [], agents, creations: [] });
  assert.deepEqual(v2.running.map((r) => [r.key, r.pill]), [['SHOP-61', 'Drafting'], ['SHOP-60', 'Researching']], 'most recent first; the finished one is gone');
  assert.equal(v2.running[0]!.tone, 'blue');
});

function ledger(id: string, key: string, agent: WorkRecord['agent'], status: WorkRecord['status'], updatedAt: number, kind: WorkRecord['kind'] = 'agent'): WorkRecord {
  return { id, kind, title: `T ${key}`, key, agent, status, startedAt: updatedAt - 1000, updatedAt };
}

test('the ledger: only the PO\'s agents (refine = researching, write = drafting) in scope; a review agent and a run are Dev\'s', () => {
  const runs = agentRunsFromLedger([ledger('a', 'SHOP-1', 'refine', 'running', 1), ledger('b', 'SHOP-2', 'review', 'running', 1), ledger('c', 'SHOP-3', undefined, 'running', 1, 'run'), ledger('d', 'OTHER-4', 'write', 'running', 1)], (k) => k.startsWith('SHOP'));
  assert.deepEqual(runs.map((r) => [r.key, r.role]), [['SHOP-1', 'researching']]);
});

test('a ticket that needs the PO is not also listed under Agent working', () => {
  const needs = item('SHOP-70', { status: 'Pending' })!;
  const v = buildTracker({ jira: [needs], agents: agentRunsFromLedger([ledger('a', 'SHOP-70', 'refine', 'running', NOW)]), creations: [] });
  assert.equal(v.running.length, 0);
  assert.equal(v.needsYou.length, 1);
});

test('creations: a draft in chat is Being created by its draft number; a gap to answer or a Jira refusal is Needs you; created ones are gone', () => {
  const t = NOW;
  const rec = (number: string, status: 'chat' | 'drafting' | 'gaps' | 'review' | 'created' | 'refused' | 'abandoned', extra: object = {}) => ({ number, kind: number.startsWith('Batch') ? ('batch' as const) : ('ticket' as const), title: `Title ${number}`, project: 'SHOP', status, startedAt: t - 1000, updatedAt: t, ...extra });
  const v = buildTracker({
    jira: [],
    agents: [],
    creations: [rec('Ticket #7', 'chat'), rec('Batch #3', 'review', { count: 12 }), rec('Ticket #8', 'gaps', { gapsOpen: 2 }), rec('Ticket #9', 'refused', { refusedReason: 'Epic is required' }), rec('Ticket #10', 'created', { createdKey: 'SHOP-77' }), rec('Ticket #11', 'abandoned'), rec('Ticket #12', 'gaps', { gapsOpen: 0 })],
  });
  assert.deepEqual(v.running.map((r) => [r.key, r.pill, r.title]).sort(), [['Ticket #7', 'Creating', 'Title Ticket #7'], ['Ticket #12', 'Creating', 'Title Ticket #12']].sort());
  assert.deepEqual(v.needsYou.map((r) => [r.key, r.kind, r.pill, r.tone, r.detail]).sort(), [
    ['Batch #3', 'draft-ready', 'Review', 'yellow', '12 tickets ready for your check'],
    ['Ticket #8', 'gap', 'Decide', 'yellow', '2 questions to answer'],
    ['Ticket #9', 'refused-create', 'Retry', 'red', 'Jira refused it: Epic is required'],
  ]);
});

test('draft numbers: "Ticket #n" and "Batch #n" are sequential, separate sequences, and never reused', () => {
  const m = memento();
  const n = new DraftNumbers(m);
  assert.deepEqual([n.next('ticket'), n.next('ticket'), n.next('batch'), n.next('ticket')], ['Ticket #1', 'Ticket #2', 'Batch #1', 'Ticket #3']);
  assert.equal(new DraftNumbers(m).next('ticket'), 'Ticket #4', 'a new instance on the same memento continues');
  assert.equal(m.data[BATCH_COUNTER_KEY], 1);
  const lossy = new DraftNumbers({ get: () => undefined, update: () => undefined });
  assert.deepEqual([lossy.next('batch'), lossy.next('batch')], ['Batch #1', 'Batch #2'], 'a memento whose writes never land still never repeats');
  assert.equal(creatingTitle('Ticket #7'), 'Creating - Ticket #7');
  assert.equal(creatingTitle('Batch #3', 12), 'Creating - Batch #3 (12)');
  assert.equal(createdTitle('SHOP-77'), 'PO - SHOP-77');
  // One ticket sequence for singles AND the tickets inside a batch; batches count on their own; no number is ever a Jira key.
  const shared = new DraftNumbers(memento());
  const batch = shared.next('batch');
  assert.deepEqual([shared.next('ticket'), batch, shared.next('ticket'), shared.next('batch')], ['Ticket #1', 'Batch #1', 'Ticket #2', 'Batch #2']);
  assert.equal(creatingTitle(batch, 5), 'Creating - Batch #1 (5)');
  for (const n of ['Ticket #7', 'Batch #3']) assert.ok(DRAFT_NUMBER_RE.test(n) && !hasJiraKey({ key: n }), n);
  assert.ok(hasJiraKey({ key: 'SHOP-7' }) && !DRAFT_NUMBER_RE.test('SHOP-7'));
  assert.deepEqual([' ticket  #07 ', 'BATCH#3', 'SHOP-7', 'Ticket 7'].map(normaliseDraftNumber), ['Ticket #7', 'Batch #3', undefined, undefined]);
});

test('the creation book persists, hands out numbers, lists created keys for the scope, and pruning never lets a number come back', () => {
  const m = memento();
  let clock = NOW;
  const mk = () => new CreationBook(m, new DraftNumbers(m), () => clock);
  const book = mk();
  const a = book.start('ticket', 'Keep a basket', 'SHOP');
  const b = book.start('batch', 'QA report', 'SHOP', 12);
  assert.deepEqual([a.number, b.number], ['Ticket #1', 'Batch #1']);
  book.update(a.number, { status: 'created', createdKey: 'SHOP-77' });
  assert.deepEqual(mk().createdKeys(), ['SHOP-77']);
  clock += 40 * DAY_MS;
  book.prune(30);
  assert.deepEqual(book.list().map((r) => r.number), ['Batch #1'], 'the finished one is forgotten');
  assert.equal(book.start('ticket', 'Next', 'SHOP').number, 'Ticket #2', 'its number is not reused');
});

test('readTracker: the JQL goes to Jira, the changelog is read, the change book is filled, and with no project nothing is asked', async () => {
  const jqls: string[] = [];
  const jira = new FakeJira({
    issues: {},
    search: (q) => {
      jqls.push(q.jql);
      return [raw('SHOP-80', { comments: [{ id: '1', author: 'G. Hopper', body: 'Is 7 days right?', at: NOW - DAY_MS }] }), raw('SHOP-81', {}), raw('SHOP-82', { labels: ['po-check'], updated: NOW - 8 * DAY_MS })];
    },
    histories: { 'SHOP-81': history(HOPPER, 'description', 'before', 'after', NOW - 2 * DAY_MS) },
  });
  const book = new ChangeBook();
  const m = memento();
  const creations = new CreationBook(m, new DraftNumbers(m), () => NOW);
  creations.start('ticket', 'A draft', 'SHOP');
  let projects: string[] = ['SHOP'];
  const read = () => readTracker({ jira, projects: () => projects, creations, ledger: () => [ledger('a', 'SHOP-80', 'refine', 'running', NOW)], context: () => ctx(), changes: book, state: poRig().state });
  const v = await read();
  assert.equal(jqls.length, 1);
  assert.match(jqls[0]!, /^project in \(SHOP\) AND/);
  assert.deepEqual(v.needsYou.map((r) => [r.key, r.kind]), [['SHOP-82', 'stale'], ['SHOP-81', 'changed'], ['SHOP-80', 'developer-question']], 'same priority: the longest waiting first');
  assert.deepEqual(v.running.map((r) => r.key), ['Ticket #1']);
  assert.equal(v.running.some((r) => r.key === 'SHOP-80'), false, 'SHOP-80 is Needs you');
  assert.equal(v.needsSetup, false);
  const change = await book.get('SHOP-81', '77-0');
  assert.deepEqual([change?.by, change?.before, change?.after], ['G. Hopper', 'before', 'after']);
  projects = [];
  const none = await read();
  assert.equal(jqls.length, 1, 'no project, no call');
  assert.deepEqual([none.needsSetup, none.needsYou.length], [true, 0]);
});

test('fetchJiraItems survives a changelog that cannot be read: the ticket still shows by its other reasons', async () => {
  const jira = new FakeJira({ search: () => [raw('SHOP-90', { status: 'Pending' })], fail: { history: new Error('HTTP 500') } });
  const out = await fetchJiraItems({ jira, projects: ['SHOP'], ctx: ctx() });
  assert.deepEqual(out.items.map((i) => i.kind), ['pending']);
});

// Leave it
test('Leave it: a flag the person left stays quiet; a comment after it brings the ticket back', () => {
  const left = { at: NOW - DAY_MS / 2, kinds: ['blocked'] }; // a flag reads as an impediment (Unblock)
  assert.equal(item('SHOP-70', { flagged: true }, { leftOf: () => left }), undefined);
  const back = item('SHOP-70', { flagged: true, comments: [{ id: '9', author: 'G. Hopper', body: 'Still flagged?', at: NOW - 60_000 }] }, { leftOf: () => left })!;
  assert.equal(back.kind, 'developer-question');
  assert.equal(back.also, undefined, 'the left impediment does not ride along');
  // a comment from before Leave it stays quiet
  assert.equal(item('SHOP-71', { comments: [{ id: '1', author: 'G. Hopper', body: 'Updated the mock-up.', at: NOW - DAY_MS }] }, { leftOf: () => left }), undefined);
});

test('Leave it is offered on what Jira says of a ticket, not on a draft or a decision', async () => {
  const { optionsFor } = await import('./options.js');
  const flag = item('SHOP-72', { flagged: true })!;
  assert.ok(optionsFor(flag).some((o) => o.id === 'leaveIt'));
  assert.ok(!optionsFor({ ...flag, key: 'Ticket #3', kind: 'draft-ready' }).some((o) => o.id === 'leaveIt'));
});

test('Leave it is recorded locally, quiets what was waiting, and can be undone', () => {
  const rig = poRig();
  rig.state.leave('SHOP-73', ['incomplete']);
  assert.deepEqual(rig.state.leftOf('SHOP-73')?.kinds, ['incomplete']);
  assert.ok(rig.state.acknowledgedAt('SHOP-73') !== undefined);
  assert.equal(rig.state.unleave('SHOP-73'), true);
  assert.equal(rig.state.leftOf('SHOP-73'), undefined);
});

test('The developers\' technical refinement is a Review item with Mark as Ready, until it is read, marked or picked up', async () => {
  const { optionsFor } = await import('./options.js');
  const body = 'Technical refinement by the developers (J.O.B.S): Feasible.\n\nGoal: Guests check out.';
  const comments = [{ id: '9', author: 'G. Hopper', body, at: NOW - 3_600_000 }];
  const it = item('SHOP-90', { comments });
  assert.equal(it?.kind, 'refined');
  assert.equal(it?.pill, 'Review');
  assert.match(it?.detail ?? '', /Refined by G\. Hopper: read it, then Mark as Ready/);
  assert.deepEqual(optionsFor(it!).slice(0, 1).map((o) => [o.id, o.label, o.action]), [['markReady', 'Mark as Ready', 'markBacklogReady']]);
  assert.notEqual(item('SHOP-90', { comments, statusCategory: 'indeterminate', status: 'In Progress' })?.kind, 'refined', 'a developer picked it up');
  assert.notEqual(item('SHOP-90', { comments }, { acknowledgedAt: () => NOW })?.kind, 'refined', 'marked Ready (read)');
  assert.notEqual(item('SHOP-90', { comments, labels: ['refine-by-devs'] })?.kind, 'refined', 'tagged again for the developers');
  assert.notEqual(item('SHOP-91', { comments: [{ id: '1', author: 'G. Hopper', body: 'Just a note.', at: NOW - 1000 }] })?.kind, 'refined');
});
