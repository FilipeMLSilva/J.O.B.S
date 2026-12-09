// The batch model on S2's store: the split (one ticket per line, the cap, repeats merged into the first line, "maybe KEY"), the numbering ("Ticket #n" is ONE
// sequence, a batch is "Batch #n"), the read-only "maybe existing" search, and a batch that survives a reload. The tickets of a batch are drafts of the S2 store.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TicketDraftStore } from '../create/store.js';
import { createRig } from '../create/fakes.js';
import { BATCH_CAP, lineKey, rawLines, splitSource } from './split.js';
import { overlap } from './maybe.js';

const list = (n: number): string => Array.from({ length: n }, (_, i) => `Problem number ${i + 1} on the checkout page`).join('\n');
const QA = [
  '- Checkout button does nothing on Safari 17',
  '- Discount code accepted twice',
  '2) Price shows 0,00 for bundle items',
  '',
  '  Safari checkout button DEAD? no: Checkout button does nothing on Safari 17!',
  '* checkout button does nothing on safari 17',
  'Basket empties after login on Android app - maybe SHOP-44',
].join('\n');

test('split: one ticket per line, bullets and numbers stripped, blank lines skipped', () => {
  assert.deepEqual(rawLines(QA).slice(0, 3), ['Checkout button does nothing on Safari 17', 'Discount code accepted twice', 'Price shows 0,00 for bundle items']);
  const r = splitSource(QA);
  assert.ok(r.ok);
  if (r.ok) assert.equal(r.lines.length, 6);
});

test('split: a line that repeats an earlier one merges into the FIRST line it repeats (case, punctuation and spacing ignored); the others stay', () => {
  const r = splitSource(QA);
  assert.ok(r.ok);
  if (!r.ok) return;
  const merged = r.lines.filter((l) => l.mergedInto !== undefined);
  assert.deepEqual(merged.map((l) => [l.order, l.mergedInto]), [[4, 0]], 'the lower-case repeat merges into line 0; the reworded one is a different line');
  assert.equal(r.unique, 5);
  assert.equal(lineKey('Safari checkout, BUTTON dead!'), lineKey('safari  checkout button dead'));
});

test('split: "maybe SHOP-44" is lifted out of the text and kept beside the line', () => {
  const r = splitSource(QA);
  assert.ok(r.ok);
  if (!r.ok) return;
  const l = r.lines[5]!;
  assert.equal(l.maybe, 'SHOP-44');
  assert.equal(l.text, 'Basket empties after login on Android app');
  const paren = splitSource('Footer link broken (maybe shop-7)');
  assert.ok(paren.ok && paren.lines[0]!.maybe === 'SHOP-7' && paren.lines[0]!.text === 'Footer link broken');
});

test('split: the cap is 25 lines, said in words with the count, and nothing is drafted past it', () => {
  assert.equal(BATCH_CAP, 25);
  assert.ok(splitSource(list(25)).ok);
  const over = splitSource(list(26));
  assert.ok(!over.ok);
  if (!over.ok) assert.match(over.message, /26 lines.*at most 25.*nothing was drafted/i);
  const empty = splitSource('  \n\n - \n');
  assert.ok(!empty.ok);
});

test('start: Batch #1 holds Ticket #n drafts of the S2 store, numbered in the ONE ticket sequence, in order; repeats say who they merged into', async () => {
  const rig = createRig();
  const single = rig.service.start('SHOP'); // Ticket #1
  assert.equal(single.id, 'Ticket #1');
  const r = await rig.batches.start({ text: QA, label: 'QA report, sprint 14' });
  assert.ok(r.ok, r.message);
  assert.equal(r.batchId, 'Batch #1');
  const items = rig.store.itemsOf('Batch #1');
  assert.deepEqual(items.map((t) => t.id), ['Ticket #2', 'Ticket #3', 'Ticket #4', 'Ticket #5', 'Ticket #6', 'Ticket #7']);
  assert.equal(items[0]!.what, 'Checkout button does nothing on Safari 17', 'the line is the person\'s own What');
  assert.equal(items[4]!.batch!.mergedInto, 'Ticket #2');
  assert.equal(items[0]!.title, 'Checkout button does nothing on Safari 17', 'the title is the line, made slug-safe');
  assert.match(r.message, /nothing is in Jira/);
  // each ticket IS an S2 draft: the one store holds the single draft and the batch's tickets
  assert.equal(rig.store.all().length, 7);
  assert.equal(rig.store.get('Ticket #1')!.batch, undefined);
  // the tracker's record of the batch: one record, with its count and its name "Creating - Batch #1"
  const rec = rig.creations.list().find((x) => x.number === 'Batch #1')!;
  assert.equal(rec.kind, 'batch');
  assert.equal(rec.count, 6);
  assert.equal(rec.title, 'Creating - Batch #1');
  // the next batch is Batch #2 and its tickets continue the sequence
  const r2 = await rig.batches.start({ text: 'One more problem\nAnother problem' });
  assert.equal(r2.batchId, 'Batch #2');
  assert.deepEqual(rig.store.itemsOf('Batch #2').map((t) => t.id), ['Ticket #8', 'Ticket #9']);
});

test('start: over the cap is refused in words BEFORE anything is drafted: no ticket, no record, no number used', async () => {
  const rig = createRig();
  const r = await rig.batches.start({ text: list(26) });
  assert.ok(!r.ok);
  assert.match(r.message, /26 lines.*at most 25/);
  assert.equal(rig.store.all().length, 0);
  assert.equal(rig.creations.list().length, 0);
  assert.equal(rig.book.all().length, 0);
  assert.equal(rig.numbers.next('ticket'), 'Ticket #1', 'no number was taken');
  assert.match(rig.batches.plan(list(26)).message, /26 lines/);
  const ok = rig.batches.plan(QA);
  assert.ok(ok.ok && ok.lines === 6 && ok.merged === 1, 'the count is stated before anything is drafted');
});

test('maybe existing: a read-only search of the project; a close enough hit becomes a Gap with the default "new", never linked or closed', async () => {
  const rig = createRig();
  rig.jira.hits = [{ key: 'SHOP-44', summary: 'Basket empties after login on the Android app' }];
  const r = await rig.batches.start({ text: 'Basket empties after login on Android app\nPrice shows 0,00 for bundle items' });
  assert.ok(r.ok);
  const [a, b] = rig.store.itemsOf('Batch #1');
  assert.equal(a!.batch!.maybe!.key, 'SHOP-44');
  assert.equal(a!.batch!.maybe!.choice, undefined, 'the person has not answered: it is a Gap, and nothing is decided for them');
  assert.equal(b!.batch!.maybe, undefined, 'a hit that shares too little with the line is not offered');
  assert.ok(rig.jira.jqls.length >= 2 && rig.jira.jqls.every((q) => /^project = SHOP AND /.test(q) || q.startsWith('GET ')), `only reads: ${rig.jira.jqls.join(' | ')}`);
  assert.equal(rig.writes.length, 0, 'nothing was written anywhere');
  assert.ok(rig.store.get(a!.id) && rig.batches.get('Batch #1')!.groups.some((g) => g.id === 'maybe'));
});

test('maybe existing: the key the person typed is read to show its summary; an unreadable key stays a Gap; a failed search finds nothing and breaks nothing', async () => {
  const rig = createRig();
  rig.jira.issues['SHOP-44'] = 'Basket empties on Android';
  rig.jira.failSearch = true;
  const r = await rig.batches.start({ text: 'Basket empties after login - maybe SHOP-44\nFooter link 404 (maybe SHOP-99)\nGift card balance wrong' });
  assert.ok(r.ok);
  const [a, b, c] = rig.store.itemsOf('Batch #1');
  assert.equal(a!.batch!.maybe!.summary, 'Basket empties on Android');
  assert.equal(b!.batch!.maybe!.key, 'SHOP-99');
  assert.equal(c!.batch!.maybe, undefined);
});

test('a batch survives a reload: a store over the same memento has the tickets, their lines and the merge', async () => {
  const rig = createRig();
  await rig.batches.start({ text: QA });
  const again = new TicketDraftStore(rig.mem);
  const items = again.itemsOf('Batch #1');
  assert.equal(items.length, 6);
  assert.equal(items[4]!.batch!.mergedInto, 'Ticket #1');
  assert.equal(rig.book.get('Batch #1')!.lineCount, 6);
});

test('overlap: shared significant words over the smaller set', () => {
  assert.ok(overlap('Basket empties after login on Android app', 'Basket empties after login on the Android app') >= 0.6);
  assert.ok(overlap('Price shows 0,00 for bundle items', 'Basket empties after login on the Android app') < 0.6);
});
