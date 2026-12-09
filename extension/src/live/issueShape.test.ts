// J10: the Atlassian MCP answered flat on Data Center, REST answers nested; both are read.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readIssue } from './issueShape.js';
import { issuesFromSearch } from '../inbox/sources.js';

test('readIssue: a Data Center issue is read flat', () => {
  assert.deepEqual(readIssue({ key: 'ABC-123', summary: 'S', description: 'D', status: 'In Progress', labels: ['a', 'b'] }), {
    summary: 'S',
    description: 'D',
    status: 'In Progress',
    labels: ['a', 'b'],
  });
});

test('readIssue: a Cloud issue is read from fields, and flat wins when both are present', () => {
  assert.deepEqual(readIssue({ fields: { summary: 'N', description: null, status: { name: 'Done' }, labels: [{ name: 'x' }], issuetype: { name: 'Bug' } } }), { summary: 'N', description: '', status: 'Done', labels: ['x'], type: 'Bug' });
  assert.equal(readIssue({ summary: 'flat', fields: { summary: 'nested' } }).summary, 'flat');
  assert.equal(readIssue({ summary: '', fields: { summary: 'nested' } }).summary, 'nested');
  assert.deepEqual(readIssue(null), { summary: '', description: '', status: '', labels: [] });
});

test('a Data Center search result (flat issues, status a string) maps to rows', () => {
  const rows = issuesFromSearch(({ issues: [{ key: 'ABC-1', summary: 'One', status: 'To Do' }, { key: 'ABC-2', fields: { summary: 'Two', status: { name: 'Done' } } }], total: 2 }), 'assigned');
  assert.deepEqual(rows.map((r) => [r.key, r.summary, r.status]), [['ABC-1', 'One', 'To Do'], ['ABC-2', 'Two', 'Done']]);
});
