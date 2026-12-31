//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NotifyEntry } from '../notify/types.js';
import { groupByTicket } from './model.js';
import { DEMO_NOW, demoDigest, demoEntries, demoQueue } from './notifyDemo.js';
import {
  ageShort,
  awayText,
  describeKinds,
  digestOf,
  dotOf,
  itemFor,
  keysOfItem,
  labelOf,
  refOf,
  trayActionOf,
  trayOf,
  unreadCounts,
  unreadIdsFor,
  unreadOfItem,
  wholeOf,
  whenOf,
} from './notifyView.js';
import type { QueueItem } from '../queue/states.js';

const items = demoQueue().items;
const MIN = 60_000;

function e(over: Partial<NotifyEntry> & Pick<NotifyEntry, 'type' | 'item'>): NotifyEntry {
  return { id: `e${Math.random().toString(36).slice(2, 8)}`, at: DEMO_NOW, lastAt: DEMO_NOW - MIN, types: [over.type], tone: 'info', text: 'something happened', lines: ['something happened'], count: 1, title: 'A title', actions: [], read: false, ...over };
}

test('an entry is matched to its item by key: a PR by repo tail and number, a ticket by its key, a run by its key', () => {
  assert.deepEqual(refOf({ item: 'ghe.example.test/acme/api#45' }), { pr: { repo: 'ghe.example.test/acme/api', number: 45 } });
  assert.deepEqual(refOf({ item: 'abc-12' }), { key: 'ABC-12' });
  assert.deepEqual(refOf({ item: '' }), {});
  assert.equal(labelOf({ item: 'ghe.example.test/acme/api#45' }), 'PR #45');
  assert.equal(labelOf({ item: 'ABC-12' }), 'ABC-12');
  assert.equal(labelOf({ item: '' }), 'J.O.B.S');
  const pr = items.find((i) => i.key === '#45')!;
  assert.equal(itemFor({ item: 'github.com/acme/api#45' }, items)?.id, pr.id, 'the host does not matter, `owner/name` does');
  assert.equal(itemFor({ item: 'ABC-12' }, items)?.id, 'ABC-12');
  assert.equal(itemFor({ item: 'ABC-99' }, items), undefined, 'an item that is not in the queue');
});

test('one record per ticket: a notification about a PR of a ticket that is a collapsed item lands on the collapsed item, and so does the ticket\'s own', () => {
  const api = 'ghe.example.test/acme/api';
  const mk = (n: number, key: string): QueueItem => ({ ...items.find((i) => i.key === '#45')!, id: `${api}#${n}`, key: `#${n}`, ref: { repo: api, number: n }, title: `[${key}] work ${n}` });
  const a = mk(60, 'ABC-7');
  const b = mk(61, 'ABC-7');
  const ticket: QueueItem = { ...items.find((i) => i.key === 'ABC-12')!, id: 'ABC-7', kind: 'ticket', key: 'ABC-7', ref: { key: 'ABC-7' } };
  const grouped = groupByTicket([a, b, ticket], { [a.id]: 'ABC-7', [b.id]: 'ABC-7' });
  const group = grouped.find((i) => i.kind === 'prgroup');
  assert.ok(group, 'two PRs and the ticket are one collapsed item');
  assert.ok(keysOfItem(group!).includes('key:ABC-7') && keysOfItem(group!).includes('pr:acme/api#60') && keysOfItem(group!).includes('pr:acme/api#61'));
  const entries = [e({ type: 'ci_failed', item: `${api}#60`, tone: 'needs_you' }), e({ type: 'approved', item: `${api}#61`, tone: 'good_news' }), e({ type: 'status_changed', item: 'ABC-7' })];
  for (const n of entries) assert.equal(itemFor(n, grouped)?.id, group!.id, `${n.type} lands on the collapsed item`);
  const counts = unreadCounts(entries);
  assert.equal(unreadOfItem(group!, counts), 3, 'the collapsed item carries all three');
  assert.equal(unreadIdsFor(group!, entries).length, 3, 'focusing it reads all three');
  const tray = trayOf(entries, grouped, DEMO_NOW);
  assert.equal(tray.items, 1, 'one line for the one record');
  assert.equal(tray.lines[0]!.entryIds.length, 3);
  assert.equal(tray.lines[0]!.itemId, group!.id);
});

test('the unread signal: counts per row, nothing for a read entry, a PR row and a ticket row each carry their own', () => {
  const entries = demoEntries();
  const counts = unreadCounts(entries);
  const by = (key: string): QueueItem => items.find((i) => i.key === key)!;
  assert.equal(unreadOfItem(by('#45'), counts), 1);
  assert.equal(unreadOfItem(by('ABC-23'), counts), 3, 'three unread comments; the read "phase done" does not count');
  assert.equal(unreadOfItem(by('ABC-12'), counts), 2, 'two unread on the ticket');
  assert.equal(unreadOfItem(by('#38'), counts), 0);
  const read = entries.map((n) => ({ ...n, read: true }));
  assert.deepEqual(unreadCounts(read), {});
  assert.deepEqual(unreadIdsFor(by('#45'), entries), [entries[0]!.id]);
});

test('the tray: one line per item, newest first, at most one action, a tone dot, the age, "Unread · N items"', () => {
  const entries = demoEntries();
  const tray = trayOf(entries, items, DEMO_NOW);
  assert.equal(tray.items, 7, 'the seven items with something unread, in the design (ABC-12 has two, ABC-23 three)');
  assert.deepEqual(tray.lines.map((l) => l.key), ['PR #45', 'ABC-12', 'PR #17', 'ABC-19', 'PR #41', 'ABC-23', 'ABC-14']);
  assert.deepEqual(tray.lines.map((l) => l.age), ['2m', '6m', '14m', '31m', '48m', '1h', '1h']);
  assert.deepEqual(tray.lines.map((l) => l.dot), ['red', 'yellow', 'yellow', 'yellow', 'green', 'blue', 'grey']);
  assert.deepEqual(tray.lines.map((l) => l.action?.label), ['Re-check', 'Validate', 'Review', 'Reply', 'Merge', undefined, undefined]);
  assert.equal(tray.lines[2]!.action!.kind, 'quick', 'Review is the entry\'s own Dispatch Review action');
  assert.equal(tray.lines[2]!.action!.button, 'dispatch-review');
  assert.equal(tray.lines[0]!.action!.kind, 'focus', 'Re-check lands on the PR, where the control is; the tray runs nothing itself');
  assert.equal(tray.lines[4]!.action!.kind, 'focus', 'Merge only focuses: merging stays the person\'s click in the focus pane');
  assert.equal(tray.lines[0]!.what, 'CI failed · 2 checks');
  assert.equal(tray.lines[5]!.what, '3 new comments', 'three unread of one kind about one item say so together');
  assert.deepEqual(tray.lines[1]!.entryIds.length, 2, 'ABC-12: both unread are read by one click');
  assert.deepEqual(trayOf(entries.map((n) => ({ ...n, read: true })), items, DEMO_NOW), { items: 0, lines: [] });
});

test('the tray action rule: a quick action wins; comments and autonomous actions carry none', () => {
  assert.equal(trayActionOf(e({ type: 'new_comment', item: 'ABC-1' })), undefined);
  assert.equal(trayActionOf(e({ type: 'autonomous', item: 'ABC-1', autonomous: true })), undefined);
  assert.deepEqual(trayActionOf(e({ type: 'comment_addressed', item: 'a/b#1', actions: [{ id: 'recheck', label: 'Re-check', command: 'x', args: {}, background: true }] })), { label: 'Re-check', kind: 'quick', button: 'recheck' });
  assert.deepEqual(trayActionOf(e({ type: 'run_stopped', item: 'ABC-1', actions: [{ id: 'run', label: 'Resume', command: 'x', args: {}, background: true }] })), { label: 'Resume', kind: 'quick', button: 'run' });
});

test('the whole view: chips with counts by tone, day groups newest first, unread flagged, the filter and the search narrow it', () => {
  const entries = demoEntries('whole');
  const all = wholeOf(entries, items, { filter: 'all', query: '' }, DEMO_NOW);
  assert.deepEqual(all.chips.map((c) => [c.filter, c.count]), [['all', 24], ['needs_you', 4], ['updates', 20]]);
  assert.equal(all.total, 24);
  assert.equal(all.days[0]!.label, 'Today');
  assert.equal(all.days[1]!.label, 'Yesterday');
  const today = all.days[0]!.rows;
  assert.deepEqual(today.slice(0, 7).map((r) => r.unread), [true, true, true, true, true, false, false], 'five unread (the bell reads 5), then the rebase and the finished phase, read and dim');
  assert.equal(today[0]!.count, 3, 'the merged burst carries its count as a pill');
  assert.equal(today[0]!.sub, 'acme/api · Trim the access log');
  assert.equal(all.days[1]!.rows[0]!.when, '17:42', 'another day shows the time it happened');
  assert.equal(today[0]!.when, '2m', 'today shows how long ago');
  const needs = wholeOf(entries, items, { filter: 'needs_you', query: '' }, DEMO_NOW);
  assert.equal(needs.shown, 4);
  assert.deepEqual(needs.chips.find((c) => c.on)?.filter, 'needs_you');
  const found = wholeOf(entries, items, { filter: 'all', query: 'jane' }, DEMO_NOW);
  assert.deepEqual(found.days.flatMap((d) => d.rows).map((r) => r.key), ['PR #17']);
  assert.equal(wholeOf(entries, items, { filter: 'all', query: 'ABC-12' }, DEMO_NOW).shown, 1, 'the key is searchable');
  assert.equal(wholeOf(entries, items, { filter: 'all', query: 'zzzz' }, DEMO_NOW).shown, 0);
  assert.equal(wholeOf([], items, { filter: 'all', query: '' }, DEMO_NOW).total, 0);
  const sel = wholeOf(entries, items, { filter: 'all', query: '', selected: entries[0]!.id }, DEMO_NOW);
  assert.equal(sel.days[0]!.rows[0]!.selected, true);
});

test('the dot: CI failed and changes requested red, other Needs you amber, good news green, an update blue, J.O.B.S grey', () => {
  assert.equal(dotOf(e({ type: 'ci_failed', item: 'a/b#1', tone: 'needs_you' })), 'red');
  assert.equal(dotOf(e({ type: 'changes_requested', item: 'a/b#1', tone: 'needs_you' })), 'red');
  assert.equal(dotOf(e({ type: 'mentioned', item: 'a/b#1', tone: 'needs_you' })), 'yellow');
  assert.equal(dotOf(e({ type: 'merged', item: 'a/b#1', tone: 'good_news' })), 'green');
  assert.equal(dotOf(e({ type: 'new_comment', item: 'a/b#1' })), 'blue');
  assert.equal(dotOf(e({ type: 'autonomous', item: 'a/b#1', autonomous: true })), 'grey');
});

test('"Since you were away": only when something happened while away, counted by tone, with the kinds in words', () => {
  const entries = demoEntries('whole');
  const d = digestOf(entries, DEMO_NOW - (2 * 60 + 14) * MIN, DEMO_NOW)!;
  assert.equal(d.away, '2h 14m');
  assert.deepEqual(d.lines.map((l) => l.group), ['needs_you', 'updates']);
  assert.match(d.lines[0]!.head, /^4 need you$/);
  assert.match(d.lines[0]!.detail, /CI failed/);
  assert.match(d.lines[0]!.detail, /a review/);
  assert.match(d.lines[0]!.detail, /a mention/);
  assert.equal(digestOf(entries, DEMO_NOW, DEMO_NOW), undefined, 'nothing happened after the last open: no digest');
  assert.equal(digestOf([], DEMO_NOW - 3_600_000, DEMO_NOW), undefined);
  assert.equal(digestOf(entries, undefined, DEMO_NOW), undefined, 'never been away');
  assert.deepEqual(demoDigest(entries).lines.length, 2);
  assert.equal(describeKinds([e({ type: 'new_comment', item: 'a/b#1', count: 3 }), e({ type: 'approved', item: 'a/b#1' }), e({ type: 'status_changed', item: 'ABC-1' })]), '3 comments, an approval, a move');
});

test('small words: ages, away text and the time of day', () => {
  assert.equal(ageShort(DEMO_NOW - 20_000, DEMO_NOW), 'now');
  assert.equal(ageShort(DEMO_NOW - 59 * MIN, DEMO_NOW), '59m');
  assert.equal(ageShort(DEMO_NOW - 2 * 60 * MIN, DEMO_NOW), '2h');
  assert.equal(ageShort(DEMO_NOW - 49 * 60 * MIN, DEMO_NOW), '2d');
  assert.equal(awayText(134 * MIN), '2h 14m');
  assert.equal(awayText(120 * MIN), '2h');
  assert.equal(awayText(45 * MIN), '45m');
  assert.equal(awayText(50 * 60 * MIN), '2d 2h');
  assert.match(whenOf(DEMO_NOW - 30 * 60 * MIN * 2 * 24, DEMO_NOW), /^\d\d:\d\d$/);
});

test('An entry about a row with no ticket key or pull request (ad-hoc work) finds that row by its id, so a click on it opens it', () => {
  const adhoc = { ...items[0]!, id: 'adhoc:chat-7', kind: 'adhoc', key: 'Ad-hoc', ref: {} } as QueueItem;
  assert.equal(itemFor({ item: 'adhoc:chat-7' }, [...items, adhoc])?.id, 'adhoc:chat-7');
  assert.equal(itemFor({ item: 'nothing-like-it' }, items), undefined);
});
