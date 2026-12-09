// The spend hardline on ServiceNow text: what it refuses and, as important, what it lets through (a false positive blocks real ticket work).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertNoSpend, spendIn, SpendInTextError } from './spendGuard.js';

const REFUSED = [
  'Remaining Budget: $41.20',
  'Estimate $6.40 · 16% of the $41.20 left',
  'Estimate $0.90',
  '$108.80 used of $150',
  '$41.20 left this month',
  'This triage spent 12 credits',
  'the run spent $3.10 on the fix',
  'Copilot budget is nearly gone',
  'AI Credits used: 40',
  'token spend for this ticket was high',
  '12 credits used so far',
  'J.O.B.S spend: 2.5 EUR',
];
const CLEAN = [
  'Card payments from Ireland time out at checkout after 30 s.',
  '3 orders lost, 40 EUR each',
  'The customer was refunded $25 and confirmed it works.',
  'Fixed in ABC-135: the rounding now matches the ledger.',
  'Marketing budget report loads slowly',
  'Please send the credit note to the customer',
  'Credits are shown in the account page',
  'An estimate of two days from the vendor',
];

for (const t of REFUSED) test(`refused: ${t}`, () => assert.ok(spendIn(t), `"${t}" should be refused`));
for (const t of CLEAN) test(`allowed: ${t}`, () => assert.equal(spendIn(t), undefined, `"${t}" should pass`));

test('assertNoSpend names where the spend was found and writes nothing to say it', () => {
  assert.throws(() => assertNoSpend({ comment: 'fine', 'work note': 'Estimate $6.40' }), (e) => e instanceof SpendInTextError && e.where === 'work note' && /never puts/.test(e.message));
  assert.doesNotThrow(() => assertNoSpend({ comment: 'fine', notes: undefined }));
});
