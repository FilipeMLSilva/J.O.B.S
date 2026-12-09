// Found by the real-window E2E: "Stop everything" pressed while a ticket was running in the editor did not stop it. The writer's
// answer came back after the stop, and the Apply and Commit questions were asked and, once approved, went through: a ticket
// that was stopped was committed. The kill switch now gates every approval question of the local developer pipeline.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { killGate } from '../../src/devagent/killGate';

test('while the kill switch is engaged the question is not asked and the answer is no', async () => {
  const asked: string[] = [];
  const said: string[] = [];
  const confirm = killGate(() => 'the kill switch is engaged', (m) => said.push(m), async (title) => (asked.push(title), true));
  assert.equal(await confirm('J.O.B.S: apply developer agent edits?', 'detail', 'Apply'), false);
  assert.deepEqual(asked, [], 'a modal that could be answered yes is never shown');
  assert.match(said[0]!, /kill switch is engaged.*nothing was changed.*Resume/);
});

test('with the switch clear the question is asked and its answer stands', async () => {
  let reason: string | undefined = 'the kill switch is engaged';
  const confirm = killGate(() => reason, () => undefined, async () => true);
  assert.equal(await confirm('t', 'd', 'Apply'), false);
  reason = undefined; // Resume
  assert.equal(await confirm('t', 'd', 'Apply'), true);
});

test('it is checked at every question, so a stop in the middle of a run holds from then on', async () => {
  let reason: string | undefined;
  const answers: boolean[] = [];
  const confirm = killGate(() => reason, () => undefined, async () => true);
  answers.push(await confirm('apply', 'd', 'Apply')); // asked and approved
  reason = 'the kill switch is engaged'; // Stop everything is pressed
  answers.push(await confirm('commit', 'd', 'Commit'));
  answers.push(await confirm('push', 'd', 'Push'));
  assert.deepEqual(answers, [true, false, false]);
});
