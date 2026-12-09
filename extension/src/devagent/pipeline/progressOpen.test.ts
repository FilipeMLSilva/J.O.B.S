// The steps behind a run
// that are still open, the rule the session asks on before it enters a later step.
import '../../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindRun, emitPhase, openBehind } from './progress.js';

const ORDER = ['planning', 'development', 'self-review', 'validation', 'tests', 'checks'];
const recorder = { steps() {}, worktrees() {}, gateFiles() {}, progress() {} };

test('a step behind with a phase sent back or failed, and no later round that finished, is open; a later done phase (a round, or the person) closes it', () => {
  const off = bindRun('r1', recorder, () => undefined);
  try {
    emitPhase('r1', 'development', { id: 'write', label: 'Write the change', status: 'done' });
    emitPhase('r1', 'self-review', { id: 'review:1', label: 'Review the change', status: 'sent-back', round: 1 });
    assert.deepEqual(openBehind('r1', 'tests', ORDER).map((o) => [o.step, o.open.map((p) => p.id)]), [['self-review', ['review:1']]]);
    assert.deepEqual(openBehind('r1', 'self-review', ORDER), [], 'only the steps BEFORE the one entered');
    emitPhase('r1', 'self-review', { id: 'review:accepted:1', label: 'Open findings accepted by you', status: 'done' });
    assert.deepEqual(openBehind('r1', 'tests', ORDER), []);
    emitPhase('r1', 'tests', { id: 'validate-tests', label: 'Validate the tests', status: 'failed', detail: '2 problem(s) left' });
    assert.deepEqual(openBehind('r1', 'checks', ORDER).map((o) => o.step), ['tests']);
    assert.deepEqual(openBehind('nobody', 'checks', ORDER), [], 'an unbound run has nothing open');
  } finally {
    off();
  }
});
