//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryRunMemory, recordFollowUpPlan, retainDelivered } from './runMemory.js';
import { planPrompt } from './plan.js';

test('delivery keeps the approved plan as the delivered background and forgets the rest; a follow-up delivered on top is added after it', async () => {
  const m = new MemoryRunMemory();
  await m.write('ABC-1', { ticket: 'h', research: 'r', plan: 'the first plan', planApproved: true });
  await retainDelivered(m, 'ABC-1', 100);
  assert.deepEqual(await m.read('ABC-1'), { ticket: 'h', deliveredPlan: 'the first plan', deliveredAt: 100 });
  await m.write('ABC-1', { ...(await m.read('ABC-1'))!, research: 'r2', plan: 'address comment 1', planApproved: true, followUp: true });
  await retainDelivered(m, 'ABC-1', 200);
  assert.deepEqual(await m.read('ABC-1'), { ticket: 'h', deliveredPlan: 'the first plan\n\n## Follow-up delivered later\naddress comment 1', deliveredAt: 200 });
  await m.write('ABC-2', { ticket: 'h', research: 'r', plan: 'never approved', planApproved: false });
  await retainDelivered(m, 'ABC-2');
  assert.equal(await m.read('ABC-2'), undefined, 'nothing approved, nothing delivered before: forgotten');
});

test('an Address comments plan approved in the cockpit becomes the approved follow-up contract, the delivered work kept', async () => {
  const m = new MemoryRunMemory();
  await m.write('ABC-1', { ticket: 'h', deliveredPlan: 'the first plan', deliveredAt: 1 });
  await recordFollowUpPlan(m, 'ABC-1', '| PR | comment | Fix |', 5);
  assert.deepEqual(await m.read('ABC-1'), { ticket: 'h', deliveredPlan: 'the first plan', deliveredAt: 1, plan: '| PR | comment | Fix |', planAt: 5, planApproved: true, followUp: true });
  await recordFollowUpPlan(m, 'XYZ-9', 'p', 5);
  assert.equal((await m.read('XYZ-9'))!.ticket, '', 'no earlier memo: no ticket hash (never stale for that)');
});

test('the planner of a follow-up is told what was delivered and plans what is left, the delivered plan fenced as data', () => {
  const p = planPrompt({ key: 'ABC-1', title: 't', description: 'd', research: '', criteria: [], files: [], repos: ['api'], delivered: 'the first plan ```x``` end' });
  assert.match(p, /FOLLOW-UP: work on this ticket was delivered earlier/);
  assert.match(p, /```delivered\nthe first plan '''x''' end\n```/);
  assert.doesNotMatch(planPrompt({ key: 'ABC-1', title: 't', description: 'd', research: '', criteria: [], files: [], repos: ['api'] }), /FOLLOW-UP/);
});
