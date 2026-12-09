// The viewers' filter: parser, matcher, fuzzy pass. Invented data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { countLabel, editDistanceAtMostOne, filterItems, normalise, parseQuery, prFilterItem, stem, ticketFilterItem, type FilterItem } from './filter.js';

const T: FilterItem[] = [
  ticketFilterItem({ key: 'ABC-1', summary: 'Add end-to-end tests for login', status: 'In Progress', assignee: 'alice-dev' }),
  ticketFilterItem({ key: 'ABC-10', summary: 'Fix the pagination bug', status: 'To Do', assignee: null }),
  ticketFilterItem({ key: 'ABC-104', summary: 'Update the pull request template', status: 'Review', assignee: 'bob-dev', labels: ['docs'] }),
];
const P: FilterItem[] = [
  prFilterItem({ repo: 'acme/widget-api', number: 12, title: '[ABC-1] Add a rate limiter', author: 'bob-dev', headRef: 'feature/ABC-1-rate-limit' }),
  prFilterItem({ repo: 'acme/other', number: 7, title: 'Bump deps', author: 'alice-dev', headRef: 'chore/deps', draft: true }),
];
const ids = (items: FilterItem[], q: string, me?: string) => filterItems(items, q, { me }).ids;

test('empty query shows everything and says so', () => {
  const r = filterItems(T, '   ');
  assert.equal(r.ids.length, 3);
  assert.equal(r.mode, 'all');
  assert.equal(countLabel(r), '3');
});

test('plain words are case-insensitive substrings, side by side means AND', () => {
  assert.deepEqual(ids(T, 'PAGINATION'), ['ABC-10']);
  assert.deepEqual(ids(T, 'fix bug'), ['ABC-10']);
  assert.deepEqual(ids(T, 'fix login'), []);
});

test('phrases are exact substrings', () => {
  assert.deepEqual(ids(T, '"pull request"'), ['ABC-104']);
  assert.deepEqual(ids(T, '"request pull"'), []);
  assert.equal(parseQuery('"open').ok, false);
});

test('a key matches exactly: ABC-1 is not ABC-10 or ABC-104, but is the key inside a PR title or branch', () => {
  assert.deepEqual(ids(T, 'ABC-1'), ['ABC-1']);
  assert.deepEqual(ids(T, 'abc-10'), ['ABC-10']);
  assert.deepEqual(ids(P, 'ABC-1'), ['acme/widget-api#12']);
  assert.deepEqual(ids(P, 'ABC-12'), []);
});

test('|| and &&, with the aliases & | and the words OR AND NOT', () => {
  assert.deepEqual(ids(T, 'ABC-1 || ABC-104'), ['ABC-1', 'ABC-104']);
  assert.deepEqual(ids(T, 'ABC-1 | ABC-104'), ['ABC-1', 'ABC-104']);
  assert.deepEqual(ids(T, 'ABC-1 OR ABC-104'), ['ABC-1', 'ABC-104']);
  assert.deepEqual(ids(T, 'ABC-1&&status:progress'), ['ABC-1']);
  assert.deepEqual(ids(T, 'ABC-104 AND status:review'), ['ABC-104']);
  assert.deepEqual(ids(T, 'ABC-1 & status:review'), []);
  assert.deepEqual(ids(T, 'NOT ABC-1 AND bug'), ['ABC-10']);
});

test('precedence: NOT over AND over OR, parentheses override', () => {
  // a || b && c  is  a || (b && c)
  assert.deepEqual(ids(T, 'ABC-1 || ABC-104 && status:progress'), ['ABC-1']);
  assert.deepEqual(ids(T, '(ABC-1 || ABC-104) && status:review'), ['ABC-104']);
  assert.deepEqual(ids(T, '!ABC-1 && !ABC-10'), ['ABC-104']);
  assert.deepEqual(ids(T, '!(ABC-1 || ABC-10)'), ['ABC-104']);
});

test('regex with flags; an invalid regex is an inline error and shows everything', () => {
  assert.deepEqual(ids(T, '/^abc-10\\d?$/i'), ['ABC-10', 'ABC-104']);
  assert.deepEqual(ids(T, '/pagination|login/i'), ['ABC-1', 'ABC-10']);
  assert.deepEqual(ids(T, '/PAGINATION/'), []);
  const bad = filterItems(T, '/(unclosed/');
  assert.match(bad.error ?? '', /Invalid regex/);
  assert.equal(bad.ids.length, 3, 'never shown as empty');
  assert.doesNotThrow(() => filterItems(T, '/[/'));
  assert.equal(filterItems(T, '/' + 'a'.repeat(300) + '/').error !== undefined, true);
  assert.deepEqual(ids(T, '/x/g/'), []); // a lone slash word does not throw
});

test('field:value: status, assignee, author, label, repo, branch, number, key, title', () => {
  assert.deepEqual(ids(T, 'status:"In Progress"'), ['ABC-1']);
  assert.deepEqual(ids(T, 'assignee:alice'), ['ABC-1']);
  assert.deepEqual(ids(T, 'label:docs'), ['ABC-104']);
  assert.deepEqual(ids(T, 'key:ABC-10'), ['ABC-10']);
  assert.deepEqual(ids(T, 'title:/^fix/i'), ['ABC-10']);
  assert.deepEqual(ids(P, 'repo:widget-api'), ['acme/widget-api#12']);
  assert.deepEqual(ids(P, 'branch:chore'), ['acme/other#7']);
  assert.deepEqual(ids(P, 'author:bob'), ['acme/widget-api#12']);
  assert.deepEqual(ids(P, 'pr:12'), ['acme/widget-api#12']);
  assert.deepEqual(ids(P, '#7'), ['acme/other#7']);
  assert.deepEqual(ids(P, 'status:draft'), ['acme/other#7']);
});

test('assignee:me resolves to the signed-in user; without one it is the word me', () => {
  assert.deepEqual(ids(T, 'assignee:me', 'bob-dev'), ['ABC-104']);
  assert.deepEqual(ids(T, 'assignee:me'), []);
});

test('an unknown field name is just a word (a URL still works)', () => {
  assert.deepEqual(ids(T, 'foo:bar'), []);
  assert.equal(parseQuery('foo:bar').ok, true);
});

test('syntax errors are reported, never thrown', () => {
  for (const q of ['(ABC-1', 'ABC-1)', 'ABC-1 &&', '|| ABC-1', '!', '()', 'a && || b']) {
    const r = filterItems(T, q);
    assert.ok(r.error, `${q} should be an error`);
    assert.equal(r.ids.length, 3);
  }
  assert.equal(filterItems(T, 'x'.repeat(600)).error !== undefined, true);
});

