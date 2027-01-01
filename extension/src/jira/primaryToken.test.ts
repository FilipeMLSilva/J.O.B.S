// The token kept without an instance's name belongs to the primary Jira or Confluence; while the primary is not known, no named host gets it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confluenceEnvSource } from '../confluence/credentials.js';
import { jiraEnvSource } from './credentials.js';

for (const [what, source] of [
  ['Jira', (primary?: () => string | undefined) => jiraEnvSource({ JOBS_JIRA_PAT: 'made-up' }, primary)],
  ['Confluence', (primary?: () => string | undefined) => confluenceEnvSource({ JOBS_CONFLUENCE_PAT: 'made-up' }, primary)],
] as const) {
  test(`${what}: the shared token goes to the primary host only, and to none while the primary is unknown`, async () => {
    assert.equal(await source(() => 'one.example.test').get('one.example.test'), 'made-up');
    assert.equal(await source(() => 'one.example.test').get('two.example.test'), undefined);
    assert.equal(await source(() => '').get('two.example.test'), undefined);
    assert.equal(await source(() => undefined).get('two.example.test'), undefined);
    assert.equal(await source().get('two.example.test'), 'made-up', 'one instance only');
  });
}
