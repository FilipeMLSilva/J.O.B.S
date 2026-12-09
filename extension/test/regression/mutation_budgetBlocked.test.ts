// Mutation-killing tests for src/budget/blocked.ts (the admin budget words): each alternative of the regex, singular and plural.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAdminBudgetBlock } from '../../src/budget/blocked';

test('each budget phrase is matched in its singular and plural forms', () => {
  for (const m of ['you have no AI credit left', 'you have no credit left', 'no credits', 'out of credit', 'out of AI credit', 'out of credits', 'credit is exhausted', 'credit used up', 'credits are depleted', 'credits is used']) {
    assert.ok(isAdminBudgetBlock(new Error(m)), m);
  }
  assert.ok(!isAdminBudgetBlock(new Error('no AI creditworthy host')), 'a word that merely starts with credit is not the phrase');
});
