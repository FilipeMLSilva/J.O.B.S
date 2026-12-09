import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localDecisionParams } from './localDecisionParams.js';

test('off, unset or non-true sends nothing', () => {
  assert.deepEqual(localDecisionParams(), {});
  assert.deepEqual(localDecisionParams(() => false), {});
  assert.deepEqual(localDecisionParams(() => 'yes' as unknown as boolean), {});
});

test('on sends localDecisions.enabled', () => {
  assert.deepEqual(localDecisionParams(() => true), { localDecisions: { enabled: true } });
});
