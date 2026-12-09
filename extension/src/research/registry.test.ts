// The registration slots for the Jira source and the sensitive-scan text.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jiraSlot, registerJiraResearchSource } from './registry.js';

test('the Jira slot is empty until registered, is called per use, and a failing factory is an empty slot', () => {
  registerJiraResearchSource(undefined);
  assert.equal(jiraSlot(), undefined);
  let built = 0;
  registerJiraResearchSource(() => {
    built += 1;
    return { id: 'jira-context', gather: async () => [] };
  });
  assert.equal(jiraSlot()?.id, 'jira-context');
  jiraSlot();
  assert.equal(built, 2, 'the factory runs per call: that is where a per-run memo is made');
  registerJiraResearchSource(() => {
    throw new Error('no client');
  });
  assert.equal(jiraSlot(), undefined);
  registerJiraResearchSource(undefined);
});
