//
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { filterItems, ticketFilterItem, prFilterItem } from '../../src/viewers/filter';

const T = [
  ticketFilterItem({ key: 'TASK-1234', summary: 'Add end-to-end tests for the ticket board', status: 'In Progress', assignee: 'alice-dev' }),
  ticketFilterItem({ key: 'TASK-12340', summary: 'Rotate the signing certificate', status: 'Review', assignee: 'bob-dev' }),
  ticketFilterItem({ key: 'TASK-5678', summary: 'Fix pagination', status: 'To Do', assignee: null }),
];

test('a key matches exactly: TASK-1234 never finds TASK-12340', () => {
  assert.deepEqual(filterItems(T, 'TASK-1234').ids, ['TASK-1234']);
});

test('TASK-1234 || TASK-5678 and TASK-1234 && status:review: the two forms the user named', () => {
  assert.deepEqual(filterItems(T, 'TASK-1234 || TASK-5678').ids, ['TASK-1234', 'TASK-5678']);
  assert.deepEqual(filterItems(T, 'TASK-12340 && status:review').ids, ['TASK-12340']);
  assert.deepEqual(filterItems(T, 'TASK-1234 && status:review').ids, []);
});

test('a typed key slip is suggested as a correction and applying it finds the ticket', () => {
  for (const slip of ['TASK-12E4', 'TASK-1243', 'task-123']) {
    const r = filterItems(T, slip);
    if (r.ids.length === 0) assert.ok(r.suggestions.some((s) => filterItems(T, s.query).ids.length > 0), slip);
  }
  assert.deepEqual(filterItems(T, 'TASK-5687').suggestions.map((s) => s.query), ['TASK-5678']);
});

test('pull requests are filtered by number, repo, branch and author', () => {
  const P = [
    prFilterItem({ repo: 'acme/widget-api', number: 12, title: '[TASK-1234] Add a rate limiter', author: 'bob-dev', headRef: 'feature/TASK-1234-limiter' }),
    prFilterItem({ repo: 'acme/other', number: 7, title: 'Bump deps', author: 'alice-dev', headRef: 'chore/deps' }),
  ];
  assert.deepEqual(filterItems(P, 'TASK-1234').ids, ['acme/widget-api#12']);
  assert.deepEqual(filterItems(P, '#7').ids, ['acme/other#7']);
  assert.deepEqual(filterItems(P, 'repo:other || branch:limiter').ids, ['acme/widget-api#12', 'acme/other#7']);
  assert.deepEqual(filterItems(P, 'author:alice && !draft').ids, ['acme/other#7']);
});
