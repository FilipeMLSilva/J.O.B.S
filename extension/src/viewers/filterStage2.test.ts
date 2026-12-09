// The filter's second stage: did-you-mean suggestions and related items (BM25), after the exact search. Invented data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildIndex, countLabel, editDistanceAtMostOne, filterItems, minRelevance, normalise, setSynonyms, stem, ticketFilterItem, type FilterItem } from './filter.js';

const BOARD: FilterItem[] = [
  ticketFilterItem({ key: 'ABC-101', summary: 'Add end-to-end tests for the ticket board', status: 'In Progress', assignee: 'alice-dev' }),
  ticketFilterItem({ key: 'ABC-102', summary: 'Fix pagination in the pull request list', status: 'To Do', assignee: null, labels: ['ui'] }),
  ticketFilterItem({ key: 'ABC-103', summary: 'Rotate the signing certificate', status: 'Review', assignee: 'bob-dev' }),
  ticketFilterItem({ key: 'ABC-104', summary: 'Document the release process', status: 'Done', assignee: 'bob-dev', labels: ['docs'] }),
];

test('stage 1 is always first: with an exact hit there are no suggestions and no related items', () => {
  const r = filterItems(BOARD, 'pagination');
  assert.deepEqual(r.ids, ['ABC-102']);
  assert.equal(r.mode, 'exact');
  assert.deepEqual(r.suggestions, []);
  assert.deepEqual(r.related, []);
  assert.deepEqual(r.shown, ['ABC-102']);
});

test('0 exact hits on free text: "e2e testing" finds "Add end-to-end tests for the ticket board", with a relevance and a suggestion', () => {
  const r = filterItems(BOARD, 'e2e testing');
  assert.deepEqual(r.ids, []);
  assert.equal(r.mode, 'related');
  assert.equal(r.related[0]?.id, 'ABC-101');
  assert.ok(r.related[0]!.relevance > 0.9, 'both words match');
  assert.deepEqual(r.shown, r.related.map((x) => x.id));
  assert.equal(countLabel(r), `${r.shown.length} of 4`);
  assert.ok(r.suggestions.some((s) => /end-to-end/.test(s.query)), 'it suggests the spelling the board uses');
});

test('the typo case: a related item and a corrected query for a misspelt word; a short word gets no typo allowance', () => {
  const r = filterItems(BOARD, 'paginaton');
  assert.equal(r.related[0]?.id, 'ABC-102');
  assert.deepEqual(r.suggestions.map((s) => s.query), ['pagination']);
  assert.deepEqual(filterItems(BOARD, 'pagx').related, []);
  assert.ok(filterItems(BOARD, 'pagin').ids.includes('ABC-102'), 'a piece of a word is already an exact substring hit');
  assert.ok(filterItems(BOARD, 'paginatoin').suggestions.length >= 1);
});

test('the threshold cuts off noise: nonsense and half a match are not related', () => {
  assert.deepEqual(filterItems(BOARD, 'bananas smoothie').related, []);
  assert.deepEqual(filterItems(BOARD, 'certificate unicorn').related, [], 'one word of two is 0.5, under the cut-off');
  assert.equal(minRelevance(), 0.55);
});

test('a regex, an operator, a field or a pure key never falls back to related items', () => {
  for (const q of ['/e2e testing/', 'e2e && testing', 'e2e || testing', 'status:foo', 'ABC-999', '!zzzz']) {
    const r = filterItems(BOARD, q);
    assert.deepEqual(r.related, [], q);
    assert.notEqual(r.mode, 'related', q);
  }
});

test('key typos are suggested: a letter O for a zero, a transposed pair; a real key has none; a key is never a semantic query', () => {
  assert.deepEqual(filterItems(BOARD, 'ABC-1O1').suggestions.map((s) => s.query), ['ABC-101']);
  assert.deepEqual(filterItems(BOARD, 'ABC-110').suggestions.map((s) => s.query), ['ABC-101']);
  assert.deepEqual(filterItems(BOARD, 'ABC-101').suggestions, []);
  assert.deepEqual(filterItems(BOARD, 'ABC-1O1').related, []);
});

test('a suggestion is a query that finds something: applying it gives the hit', () => {
  for (const q of ['e2e testing', 'paginaton', 'ABC-1O1']) {
    const first = filterItems(BOARD, q);
    assert.ok(first.suggestions.length > 0, q);
    for (const s of first.suggestions) assert.ok(filterItems(BOARD, s.query).ids.length > 0, `${q} -> ${s.query}`);
  }
  assert.deepEqual(filterItems(BOARD, filterItems(BOARD, 'paginaton').suggestions[0]!.query).ids, ['ABC-102']);
});

test('the Semantic toggle adds related items after the exact hits and never repeats one', () => {
  const r = filterItems(BOARD, 'test', { semantic: true });
  assert.deepEqual(r.ids, filterItems(BOARD, 'test').ids, 'the exact set is the same either way');
  assert.deepEqual(r.shown.slice(0, r.ids.length), r.ids);
  assert.equal(new Set(r.shown).size, r.shown.length);
});

test('the synonym table is replaceable and the index follows it', () => {
  try {
    setSynonyms([['unicorn', 'certificate']]);
    assert.equal(filterItems(BOARD, 'unicorn').related[0]?.id, 'ABC-103');
  } finally {
    setSynonyms(undefined);
  }
  assert.equal(filterItems(BOARD, 'e2e testing').related[0]?.id, 'ABC-101');
});

test('description is searched; hundreds of items are indexed and queried in real time', () => {
  const big: FilterItem[] = Array.from({ length: 800 }, (_, i) => ({ id: `ABC-${i + 1}`, key: `ABC-${i + 1}`, title: `Task number ${i} about widget ${i % 17}`, status: 'To Do', labels: [] }));
  big[500] = ticketFilterItem({ key: 'ABC-501', summary: 'Plain title', status: 'To Do', assignee: null, description: 'This covers the kubernetes migration of the cluster' });
  const t0 = performance.now();
  assert.equal(buildIndex(big).n, 800);
  const r = filterItems(big, 'kubernetes migraton');
  assert.equal(r.related[0]?.id, 'ABC-501');
  assert.ok(performance.now() - t0 < 2000, 'index and query are fast');
});

test('a pull request has no key of its own: the ticket keys in its title and branch are suggested', () => {
  const P = [
    { id: 'acme/widget-api#12', title: '[ABC-101] Add a rate limiter', person: 'bob-dev', repo: 'acme/widget-api', branch: 'feature/ABC-101-rate-limiter', number: 12 },
    { id: 'acme/widget-api#13', title: '[ABC-102] Fix the cache key', person: 'bob-dev', repo: 'acme/widget-api', branch: 'feature/ABC-102-cache-key', number: 13 },
  ];
  assert.deepEqual(filterItems(P, 'ABC-1O1').suggestions.map((s) => s.query), ['ABC-101']);
  assert.deepEqual(filterItems(P, 'ABC-101').ids, ['acme/widget-api#12']);
  assert.equal(filterItems(P, 'limitr').related[0]?.id, 'acme/widget-api#12');
});

test('helpers', () => {
  assert.equal(stem('testing'), 'test');
  assert.equal(stem('tests'), 'test');
  assert.deepEqual(normalise('Pull-Request E2E for the end to end'), ['pr', 'e2e', 'e2e']);
  assert.ok(editDistanceAtMostOne('login', 'logn'));
  assert.ok(editDistanceAtMostOne('login', 'loqin'));
  assert.ok(editDistanceAtMostOne('abcde', 'abdce'), 'a swap of neighbours');
  assert.ok(!editDistanceAtMostOne('login', 'lgn'));
  assert.equal(countLabel({ shown: ['a'], total: 3, mode: 'exact' }), '1 of 3');
  assert.equal(countLabel({ shown: [], total: 3, mode: 'all' }), '3');
});
