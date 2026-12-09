// Found by the Stage J sandbox scenario j07: the "Open <title> in its own chat" buttons that `@jobs /context` and `/handoff` show for each
// handoff carry the handoff id as the command argument, but `btn` in chat/core.ts rebuilt every button from its command and title only, so
// the argument was dropped: the button opened the "pick a handoff" list instead of the handoff its label names.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleChat, type ChatDeps } from '../../src/chat/core';
import { makeRig } from '../../src/context/testRig';

function chat(rig: ReturnType<typeof makeRig>) {
  const buttons: { command: string; title: string; arguments?: unknown[] }[] = [];
  const answers: Record<string, unknown> = { 'control/status': { stopped: false }, 'mode/get': { mode: 'dev' } };
  const deps: ChatDeps = {
    sidecar: { request: async <T>(m: string) => (answers[m] ?? {}) as T },
    degraded: () => undefined,
    storagePath: '/s',
    trace: () => undefined,
    tools: () => [],
    invokeTool: async () => 'STATUS: done\nMILESTONE: m\nSUMMARY: reviewed',
    waiting: () => 0,
    briefing: async () => undefined,
    master: rig.session,
  };
  const ask = (command: string, prompt = '') => handleChat({ command, prompt, history: [] }, { markdown: () => undefined, button: (b) => void buttons.push(b), progress: () => undefined }, deps);
  return { buttons, ask };
}

test('/context offers each handoff\'s Open in chat button WITH the handoff id', async () => {
  const rig = makeRig();
  rig.store.update((s) => void s.handoffs.push({ id: 'h-reviewer-PR-12-x', role: 'reviewer', ticket: 'PR-12', status: 'done', startedAt: 1, updatedAt: 1, resumed: 0, report: 'r', milestones: [], transcript: '/t' }));
  const c = chat(rig);
  await c.ask('context');
  const open = c.buttons.find((b) => b.command === 'jobs.openHandoff');
  assert.equal(open?.title, 'Open Review - PR-12 in its own chat');
  assert.deepEqual(open?.arguments, ['h-reviewer-PR-12-x']);
});

test('/handoff offers the Open in chat button for the handoff it just ran, with its id', async () => {
  const rig = makeRig();
  const c = chat(rig);
  await c.ask('handoff', 'reviewer PR-12 acme/widget-api#12');
  const open = c.buttons.find((b) => b.command === 'jobs.openHandoff');
  assert.equal(open?.title, 'Open Review - PR-12 in its own chat');
  assert.deepEqual(open?.arguments, [rig.store.get().handoffs[0]!.id]);
});

test('a button with no argument stays without one', async () => {
  const c = chat(makeRig());
  await c.ask('context');
  const compact = c.buttons.find((b) => b.command === 'jobs.context.compact');
  assert.ok(compact);
  assert.ok(!('arguments' in compact) || compact.arguments === undefined);
});
