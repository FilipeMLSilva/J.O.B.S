import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GuardedRunner } from '../live/allowList.js';
import { RecordingRunner } from '../live/fakePorts.js';
import { FakeJira, restIssue } from '../jira/fakeJira.js';
import { ASSIGNED_JQL, GhPrLister, JiraTicketSearch, NEW_JQL, issuesFromSearch, scopedJql } from './sources.js';

test('gh pr list is read-only, goes through the allow-list, and maps the JSON', async () => {
  const runner = new RecordingRunner(() => ({
    code: 0,
    stdout: JSON.stringify([
      { number: 4, title: '[ABC-1] x', url: 'https://example.invalid/pull/4', headRefName: 'feat/x', author: { login: 'octo' } },
      { number: 'bad' },
      { number: 5, title: 'No key', url: 'https://example.invalid/pull/5' },
    ]),
    stderr: '',
  }));
  const prs = await new GhPrLister(new GuardedRunner(runner), '/w').list('o/r');
  assert.deepEqual(runner.lines, ['gh pr list --repo o/r --state open --json number,title,url,headRefName,author --limit 100']);
  assert.equal(prs.length, 2);
  assert.deepEqual(prs[0], { number: 4, title: '[ABC-1] x', url: 'https://example.invalid/pull/4', repo: 'o/r', branch: 'feat/x', author: 'octo' });
  assert.equal(prs[1].author, undefined);
});

test('a failing gh is an error, never an empty list', async () => {
  const runner = new RecordingRunner(() => ({ code: 1, stdout: '', stderr: 'auth required' }));
  await assert.rejects(new GhPrLister(runner, undefined).list('o/r'), /auth required/);
  await assert.rejects(new GhPrLister(runner, undefined).list('--bad'), /refused/);
});

test('issues are read from both search result shapes', () => {
  const flat = issuesFromSearch(({ issues: [{ key: 'A-1', summary: 's', status: { name: 'To Do' } }] }), 'assigned');
  assert.deepEqual(flat, [{ key: 'A-1', summary: 's', status: 'To Do', kind: 'assigned' }]);
  const nested = issuesFromSearch(([{ key: 'A-2', fields: { summary: 't', status: { name: 'Done' } } }, { key: 'A-3' }]), 'new');
  assert.deepEqual(nested, [{ key: 'A-2', summary: 't', status: 'Done', kind: 'new' }]);
  assert.deepEqual(issuesFromSearch({ issues: [] }, 'new'), []);
});

test('ticket search runs the two JQL searches, read-only: assigned, then recently created', async () => {
  const jira = new FakeJira({ search: () => [{ key: 'A-1', fields: { summary: 's', status: { name: 'To Do' } } }] });
  const search = new JiraTicketSearch(jira);
  assert.equal(search.ready(), true);
  const assigned = await search.assigned();
  const created = await search.recentlyCreated();
  assert.equal(assigned[0].kind, 'assigned');
  assert.equal(created[0].kind, 'new');
  assert.deepEqual(
    jira.calls.map((c) => [c.op, c.args.jql]),
    [
      ['searchAll', ASSIGNED_JQL],
      ['searchAll', NEW_JQL],
    ],
  );
  assert.equal(jira.writes().length, 0);
});

// ---- M6

test('M6 the ticket searches ask for the priority field and the rows carry its name', async () => {
  const jira = new FakeJira({ issues: { 'A-1': restIssue('A-1', { priority: { id: '1', name: 'Highest' } }), 'A-2': restIssue('A-2') } });
  const rows = await new JiraTicketSearch(jira).assigned();
  assert.deepEqual(jira.calls.find((c) => c.op === 'searchAll')!.args.fields, ['summary', 'status', 'priority', 'issuetype', 'labels']);
  assert.deepEqual(rows.map((r) => [r.key, r.priority]), [['A-1', 'Highest'], ['A-2', undefined]]);
});

test('the ticket searches are limited to the configured projects, and the rows carry the issue type and labels', async () => {
  const jira = new FakeJira({ issues: { 'ALPHA-1': restIssue('ALPHA-1', { issuetype: { name: 'Epic' }, labels: ['po-draft'] }) } });
  const rows = await new JiraTicketSearch(jira, () => ['ALPHA', ' beta ', '', 'ALPHA', 'bad key)']).recentlyCreated();
  assert.equal(jira.calls[0].args.jql, `project in (ALPHA, BETA) AND ${NEW_JQL}`);
  assert.deepEqual(rows.map((r) => [r.issuetype, r.labels]), [['Epic', ['po-draft']]]);
  assert.equal(scopedJql(ASSIGNED_JQL, []), ASSIGNED_JQL);
});
