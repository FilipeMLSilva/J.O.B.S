// The Mechanism page lists the steps of a Dev run from the pipeline itself: each one says what it does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devStepIds, reconcileDevStages, UNDESCRIBED_STEP_NOTE } from './devSteps.js';

test('Self-Review, which the engine says nothing about, is described; a step nobody described yet still shows', () => {
  const steps = reconcileDevStages([]);
  assert.deepEqual(steps.map((s) => s.id), devStepIds(), 'none is dropped');
  assert.match(steps.find((s) => s.id === 'self-review')!.note, /reads the finished change/);
  assert.equal(steps.find((s) => s.id === 'planning')!.note, UNDESCRIBED_STEP_NOTE);
});
