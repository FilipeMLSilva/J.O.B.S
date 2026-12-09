// The test call chain: it stops at the first failure with one sentence, and a web page is named.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testJiraConnection } from './connection.js';
import { JiraAuthError, JiraHtmlError } from './errors.js';
import type { JiraReadPort } from './types.js';

function port(over: Partial<JiraReadPort> = {}): JiraReadPort {
  return {
    baseUrl: () => 'https://jira.example.test/jira',
    serverInfo: async () => ({ version: '9.12.1', deploymentType: 'Server' }),
    myself: async () => ({ name: 'alice', displayName: 'Alice A' }),
    projects: async () => [{ key: 'ABC', name: 'Alpha' }],
    fields: async () => [{ id: 'customfield_10201', name: 'Acceptance Criteria', custom: true, type: 'string' }, { id: 'summary', name: 'Summary', custom: false }],
    search: async () => ({ startAt: 0, maxResults: 1, total: 0, issues: [] }),
    searchAll: async () => [],
    issue: async () => ({}),
    transitions: async () => [],
    researchContext: async () => ({ comments: [], links: [], subtasks: [], attachments: [] }),
    attachmentText: async () => undefined,
    ...over,
  };
}

test('everything works: four ok steps, the user, and the acceptance criteria field', async () => {
  const r = await testJiraConnection(port(), 'ABC');
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps.map((s) => [s.id, s.ok]), [['server', true], ['myself', true], ['project', true], ['fields', true]]);
  assert.equal(r.user, 'alice');
  assert.deepEqual(r.acceptanceFields, [{ id: 'customfield_10201', name: 'Acceptance Criteria' }]);
  assert.match(r.steps[0]!.detail, /Server 9\.12\.1/);
});

test('a web page instead of JSON stops the chain at the address and flags html', async () => {
  const r = await testJiraConnection(port({ serverInfo: async () => { throw new JiraHtmlError('jira.example.test', 200); } }));
  assert.equal(r.ok, false);
  assert.equal(r.html, true);
  assert.equal(r.steps.length, 1);
  assert.match(r.steps[0]!.detail, /web page instead of JSON/);
});

test('a refused token stops at the token step', async () => {
  const r = await testJiraConnection(port({ myself: async () => { throw new JiraAuthError('jira.example.test'); } }));
  assert.deepEqual(r.steps.map((s) => [s.id, s.ok]), [['server', true], ['myself', false]]);
  assert.match(r.steps[1]!.detail, /expired|revoked|turned off/);
});

test('a project the token cannot see is a failed project step that says how many it can see', async () => {
  const r = await testJiraConnection(port(), 'NOPE');
  assert.equal(r.ok, false);
  assert.match(r.steps.at(-1)!.detail, /NOPE is not among the 1 project/);
});

test('a restricted field list is not a connection failure', async () => {
  const r = await testJiraConnection(port({ fields: async () => { throw new Error('HTTP 403'); } }), 'ABC');
  assert.equal(r.ok, true);
  assert.match(r.steps.at(-1)!.detail, /could not be read/);
});
