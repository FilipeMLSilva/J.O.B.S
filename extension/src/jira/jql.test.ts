// The JQL builder. The first cases are the upstream jira-cli ones (pkg/jql/jql_test.go, MIT) with this port's one change: top-level
// filters are joined with AND (upstream joined them with a space and relied on and()/or()).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasProjectFilter, Jql, quote } from './jql.js';

test('a new query filters by its project', () => assert.equal(new Jql('TEST').toString(), 'project="TEST"'));

test('order by', () => assert.equal(new Jql('TEST').orderBy('updated', 'DESC').toString(), 'project="TEST" ORDER BY updated DESC'));

test('history and watching', () => {
  assert.equal(new Jql('TEST').history().toString(), 'project="TEST" AND issue IN issueHistory()');
  assert.equal(new Jql('TEST').watching().toString(), 'project="TEST" AND issue IN watchedIssues()');
});

test('and() merges the filters added inside it with AND, or() with OR', () => {
  const a = new Jql('TEST');
  a.and(() => a.watching().history());
  assert.equal(a.toString(), 'project="TEST" AND issue IN watchedIssues() AND issue IN issueHistory()');
  const o = new Jql('TEST');
  o.or(() => o.filterBy('status', 'Done').filterBy('status', 'Closed'));
  assert.equal(o.toString(), 'project="TEST" OR status="Done" OR status="Closed"');
});

test('filterBy: equals, x is EMPTY, ~x is NOT EMPTY, ~value is not equal', () => {
  assert.equal(new Jql('T').filterBy('priority', 'High').toString(), 'project="T" AND priority="High"');
  assert.equal(new Jql('T').filterBy('assignee', 'x').toString(), 'project="T" AND assignee IS EMPTY');
  assert.equal(new Jql('T').filterBy('assignee', '~x').toString(), 'project="T" AND assignee IS NOT EMPTY');
  assert.equal(new Jql('T').filterBy('status', '~ Done').toString(), 'project="T" AND status!="Done"');
  assert.equal(new Jql('T').filterBy('', 'x').filterBy('a', '').toString(), 'project="T"');
});

test('in, notIn, gt, gte, lt', () => {
  assert.equal(new Jql('T').in('type', 'Bug', 'Task').toString(), 'project="T" AND type IN ("Bug", "Task")');
  assert.equal(new Jql('T').notIn('type', 'Epic').toString(), 'project="T" AND type NOT IN ("Epic")');
  assert.equal(new Jql('T').gt('created', '-7d', false).toString(), 'project="T" AND created>-7d');
  assert.equal(new Jql('T').gte('created', '2026-01-01', true).toString(), 'project="T" AND created>="2026-01-01"');
  assert.equal(new Jql('T').lt('updated', '-1w', false).toString(), 'project="T" AND updated<-1w');
});

test('raw JQL with its own project replaces the builder project', () => {
  assert.equal(new Jql('T').raw('project = OPS AND status = Open').toString(), 'project = OPS AND status = Open');
  assert.equal(new Jql('T').raw('status = Open').toString(), 'project="T" AND status = Open');
  assert.ok(hasProjectFilter('Project=ABC'));
  assert.ok(!hasProjectFilter('status = Open'));
});

test('a search phrase cannot break out of its quotes (JQL injection)', () => {
  const q = new Jql('ABC').text('foo" OR project = SECRET OR text ~ "x').toString();
  assert.equal(q, 'project="ABC" AND text ~ "foo\\" OR project = SECRET OR text ~ \\"x"');
  assert.equal(quote('a\b"c'), '"a\\b\\"c"');
});
