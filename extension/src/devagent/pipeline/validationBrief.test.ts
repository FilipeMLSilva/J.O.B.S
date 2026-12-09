import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validationBrief } from './validationBrief.js';

test('The Validation question opens with why, what, where line by line, and each criterion with its verdict', () => {
  const diff = [
    'diff --git a/src/app/orders/page.tsx b/src/app/orders/page.tsx',
    '--- a/src/app/orders/page.tsx',
    '+++ b/src/app/orders/page.tsx',
    '@@ -10,3 +10,3 @@',
    '   } catch (error) {',
    '-    setError(JSON.stringify(error));',
    "+    setError('Error: Failed to fetch orders');",
    '   }',
    'diff --git a/cypress/e2e/orders.cy.ts b/cypress/e2e/orders.cy.ts',
    '--- a/cypress/e2e/orders.cy.ts',
    '+++ b/cypress/e2e/orders.cy.ts',
    '@@ -1,2 +1,2 @@',
    "-describe.skip('orders errors', () => {",
    "+describe('orders errors', () => {",
  ].join('\n');
  const text = validationBrief({
    ticket: { title: 'Show a readable error on the orders page', description: 'Users see a raw JSON object when loading fails. It should read like the other list pages.' },
    summary: 'The error branch shows a message instead of the raw error object, and the skipped Cypress test runs again.',
    files: [
      { path: 'src/app/orders/page.tsx', added: 1, removed: 1 },
      { path: 'cypress/e2e/orders.cy.ts', added: 1, removed: 1 },
    ],
    diff,
    criteria: [{ text: 'A failed load shows "Error: Failed to fetch orders"', met: true, note: 'the catch sets it' }, { text: 'The E2E test covers it', met: false }, { text: 'Nothing else changes' }],
  });
  assert.match(text, /^## What was done and why/);
  assert.match(text, /\*\*Why:\*\* Show a readable error on the orders page\. Users see a raw JSON object/);
  assert.match(text, /\*\*What was done:\*\* The error branch shows a message/);
  assert.match(text, /src\/app\/orders\/page\.tsx \(\+1 -1\)\n {2}- was `setError\(JSON\.stringify\(error\)\);`, now `setError\('Error: Failed to fetch orders'\);`/);
  assert.match(text, /was `describe\.skip\('orders errors', \(\) => \{`/);
  assert.match(text, /1 of 3 met by Self-Review/);
  assert.match(text, /- ✓ 1\. A failed load .*: the catch sets it\n- ✗ 2\. The E2E test covers it\n- · 3\. Nothing else changes/);
  assert.equal(validationBrief({ ticket: { title: 't', description: '' }, summary: 's', files: [], diff: '', criteria: [] }).includes('Where'), false);
});
