// The stop mark is per kind of work and ticket; a Stop that came after the work landed never undoes it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearItemStop, itemStopReason, runKindInScope, stopItem, stopStillApplies, withRunKind } from './itemStops.js';

test('B-02: a review and a dev run of one ticket stop and clear independently', () => {
  stopItem('ABC-1', 'Stopped by you', 'review');
  assert.equal(itemStopReason('ABC-1', 'review'), 'Stopped by you');
  assert.equal(itemStopReason('ABC-1', 'dev'), undefined, 'the dev run of the ticket goes on');
  stopItem('abc-1', 'Stopped too', 'dev');
  clearItemStop('ABC-1', 'review'); // the review ends first
  assert.equal(itemStopReason('ABC-1', 'dev'), 'Stopped too', 'the dev run keeps its own mark');
  assert.equal(itemStopReason('ABC-1', 'review'), undefined);
  assert.equal(itemStopReason('ABC-1'), 'Stopped too', 'a call that names no kind is stopped by either');
  clearItemStop('ABC-1', 'dev');
  assert.equal(itemStopReason('ABC-1'), undefined);
});

test('B-02: the kind of the running work is carried through async calls', async () => {
  assert.equal(runKindInScope(), undefined);
  await withRunKind('review', async () => {
    await Promise.resolve();
    assert.equal(runKindInScope(), 'review');
  });
});

test('B-01: a delivered or committed run is never turned into "stopped"', () => {
  assert.equal(stopStillApplies('delivered'), false);
  assert.equal(stopStillApplies('committed'), false);
  assert.equal(stopStillApplies('uncommitted'), true);
  assert.equal(stopStillApplies('checks_failed'), true);
});
