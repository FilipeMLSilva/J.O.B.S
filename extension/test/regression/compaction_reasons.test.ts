// The topic-shift proposal became the scope guard's "New topic?" question; the rule is unchanged: it must say WHY.
// Found by the Stage J compaction unit tests: the topic-shift proposal is meant to say WHY ("the topic looks new (ticket key changed
// from ABC-1 to ABC-2)"), but `afterTurn` cleared the turn's topic verdict (`remember`) before the proposal text was built, so the
// reasons were always empty and the person only read "the topic looks new". The reasons also have to survive a deferral: a shift
// noticed while a handoff was running is proposed on a later quiet turn with the reasons it was noticed with.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatTurn, makeRig, modelSummary } from '../../src/context/testRig';

test('a ticket-key change question names the key change', async () => {
  const rig = makeRig();
  rig.ask.script['context-summary'] = modelSummary();
  await chatTurn(rig, 'please work on ABC-1');
  const { follow } = await chatTurn(rig, 'now ABC-2 please');
  assert.match(follow!.markdown, /^\*\*New topic\?\*\* ticket key changed from ABC-1 to ABC-2\./);
});

test('a shift noticed while work is running is still asked at once with its reasons (it is a question, not a compaction)', async () => {
  const rig = makeRig();
  await chatTurn(rig, 'please work on ABC-1');
  rig.store.update((s) => void s.handoffs.push({ id: 'h-1', role: 'dev-writer', ticket: 'ABC-1', status: 'running', startedAt: 1, updatedAt: 1, resumed: 0, report: '', milestones: [], transcript: '/t.md' }));
  const now = await chatTurn(rig, 'now ABC-2 please');
  assert.match(now.follow!.markdown, /ticket key changed from ABC-1 to ABC-2/);
  assert.equal(rig.store.get().compactions.length, 0, 'and nothing was compacted mid-task');
});

test('a phrase that says so is quoted in the proposal', async () => {
  const rig = makeRig();
  await chatTurn(rig, 'status of the plan please');
  const { follow } = await chatTurn(rig, "now let's talk about licences");
  assert.match(follow!.markdown, /you said so \("now let's"\)/);
});
