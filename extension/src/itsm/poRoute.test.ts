// PO mode and ITSM rows: a click on an ITSM row is the cockpit's own selection (the same focus as Dev), and the right column follows it.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { poFocusOwner, poSelectOwner } from './poRoute.js';

const items = [
  { id: 'itsm:INC0012345', group: 'itsm' as const },
  { id: 'itsm:INC0012388', group: 'itsm' as const },
  { id: 'ABC-140', group: 'backlog' as const },
];

test('a click on an ITSM row is answered by the cockpit, a click on anything else by the PO surface', () => {
  assert.equal(poSelectOwner('itsm:INC0012345', items), 'itsm');
  assert.equal(poSelectOwner('needs-you:BILL-14', items), 'po');
  assert.equal(poSelectOwner('ABC-140', items), 'po');
  assert.equal(poSelectOwner(undefined, items), 'po');
});

test('an itsm: id the queue does not have (the ticket left) falls back to the PO surface, which shows the Overview', () => {
  assert.equal(poSelectOwner('itsm:INC9999999', items), 'po');
});

test('the right column is the shared ITSM focus while an ITSM item is selected, else the PO focus', () => {
  assert.equal(poFocusOwner('itsm:INC0012388', items), 'itsm');
  assert.equal(poFocusOwner(undefined, items), 'po');
  assert.equal(poFocusOwner('ABC-140', items), 'po');
});
