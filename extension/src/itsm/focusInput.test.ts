// The ITSM focus actions.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itsmActionsFor } from './focusInput.js';

// ---- Revert & Let Go is offered only where it means something ----------------------------------------------------------------

test('Revert & Let Go: a bare ITSM ticket that is mine and open; never for one someone else holds, one that is closed, or one with a Jira counterpart', () => {
  const mine = { assignedToMe: true, state: { value: '2', label: 'In Progress' } };
  const ids = (rec: typeof mine, canWrite: boolean, bare: boolean): string[] => itsmActionsFor(rec, canWrite, bare).map((a) => a.id);
  assert.ok(ids(mine, true, true).includes('itsm-letgo'));
  assert.equal(itsmActionsFor(mine, true, true).find((a) => a.id === 'itsm-letgo')!.label, 'Revert & Let Go');
  assert.ok(!ids({ ...mine, assignedToMe: false }, true, true).includes('itsm-letgo'), 'not mine: nothing to let go of');
  assert.ok(!ids({ ...mine, state: { value: '7', label: 'Closed' } }, true, true).includes('itsm-letgo'), 'closed');
  assert.ok(!ids(mine, true, false).includes('itsm-letgo'), 'with a Jira counterpart the shipped Jira Revert & Let Go is the one');
  assert.ok(!ids(mine, false, true).includes('itsm-letgo'), 'no write path, no button');
});
