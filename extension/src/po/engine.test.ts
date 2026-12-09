import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RefineEngine } from './engine.js';
import { degradedWith, FakePoSidecar, FakePoUi } from './fakePorts.js';
import type { PoAwaiting, PoComplete } from './types.js';

function awaiting(n: number, total = 2): PoAwaiting {
  return {
    status: 'awaiting_answer',
    sessionId: 's1',
    progress: { answered: n, total },
    question: {
      id: `q${n + 1}`,
      prompt: `Question ${n + 1}?`,
      context: 'ctx',
      options: [
        { label: 'Use the docs', recommended: true, citation: null },
        { label: 'Keep as written', recommended: false, citation: null },
      ],
    },
  };
}

const COMPLETE: PoComplete = {
  status: 'complete',
  sessionId: 's1',
  progress: { answered: 2, total: 2 },
  storyText: 'As a x\nI want y\nSo that z\n',
  logMarkdown: '# Resolution log\n',
  storyPath: '/s/story.md',
  logPath: '/s/log.md',
};

interface Setup {
  mode?: 'dev' | 'po';
  stopped?: boolean;
  open?: { sessionId: string; title: string; answered: number; total: number }[];
}

function sidecarFor(setup: Setup = {}, states: unknown[] = [awaiting(0), awaiting(1), COMPLETE]) {
  let next = 0;
  return new FakePoSidecar((method) => {
    switch (method) {
      case 'mode/init':
        return { mode: setup.mode ?? 'po' };
      case 'control/status':
        return { stopped: setup.stopped ?? false };
      case 'po/refineList':
        return { sessions: setup.open ?? [] };
      case 'po/refineStart':
      case 'po/refineNext':
      case 'po/refineAnswer':
        return states[next++];
      default:
        return new Error(`unexpected ${method}`);
    }
  });
}

function engineFor(sidecar: FakePoSidecar, ui: FakePoUi, refusal?: string) {
  return new RefineEngine({
    sidecar,
    degraded: degradedWith(refusal),
    ui,
    storagePath: '/storage',
    workspaceRoot: () => '/ws',
  });
}

const chosen = { kind: 'chosen', option: 1, why: null } as const;

test('PO mode: starts a session, asks every stop, and shows the finished story', async () => {
  const sidecar = sidecarFor();
  const ui = new FakePoUi({ story: 'As a x I want y', answers: [chosen, { kind: 'other', text: 'free', why: 'because' }] });
  const result = await engineFor(sidecar, ui).refineStory();

  assert.equal(result.kind, 'complete');
  assert.equal(ui.asked.length, 2);
  assert.equal(ui.results.length, 1);
  assert.deepEqual(sidecar.methods(), [
    'mode/init',
    'control/status',
    'po/refineList',
    'po/refineStart',
    'po/refineAnswer',
    'po/refineAnswer',
  ]);
  const start = sidecar.calls.find((c) => c.method === 'po/refineStart')!.params as Record<string, unknown>;
  assert.equal(start.storyText, 'As a x I want y');
  assert.equal(start.workspaceRoot, '/ws');
  const last = sidecar.calls[sidecar.calls.length - 1]!.params as Record<string, unknown>;
  assert.deepEqual(last.answer, { kind: 'other', text: 'free', why: 'because' });
  assert.equal(last.questionId, 'q2');
});

test('refused in Dev mode: nothing is asked and no po/* call is made', async () => {
  const sidecar = sidecarFor({ mode: 'dev' });
  const ui = new FakePoUi({ story: 'x' });
  const result = await engineFor(sidecar, ui).refineStory();

  assert.equal(result.kind, 'refused');
  assert.match(ui.messages[0]!.text, /PO-mode command/);
  assert.equal(ui.pickedCount, 0);
  assert.ok(!sidecar.methods().some((m) => m.startsWith('po/')));
});

test('refused while degraded: the sidecar is never called', async () => {
  const sidecar = sidecarFor();
  const ui = new FakePoUi({ story: 'x' });
  const result = await engineFor(sidecar, ui, 'J.O.B.S is degraded: the sidecar is not responding.').refineStory();

  assert.equal(result.kind, 'refused');
  assert.equal(sidecar.calls.length, 0);
  assert.match(ui.messages[0]!.text, /degraded/);
});

test('refused when the kill switch is on', async () => {
  const sidecar = sidecarFor({ stopped: true });
  const ui = new FakePoUi({ story: 'x' });
  const result = await engineFor(sidecar, ui).refineStory();

  assert.equal(result.kind, 'refused');
  assert.match(ui.messages[0]!.text, /kill switch/);
  assert.ok(!sidecar.methods().some((m) => m.startsWith('po/')));
});

test('refused when the mode cannot be confirmed (fail closed)', async () => {
  const sidecar = new FakePoSidecar((method) => (method === 'mode/init' ? new Error('sidecar gone') : {}));
  const ui = new FakePoUi({ story: 'x' });
  const result = await engineFor(sidecar, ui).refineStory();
  assert.equal(result.kind, 'refused');
  assert.match(ui.messages[0]!.text, /could not confirm its mode/);
});

test('a sidecar-side refusal is surfaced, not swallowed', async () => {
  const sidecar = sidecarFor({}, [{ status: 'refused', mode: 'dev', reason: 'Switch to PO mode' }]);
  const ui = new FakePoUi({ story: 'x' });
  const result = await engineFor(sidecar, ui).refineStory();
  assert.deepEqual(result, { kind: 'refused', reason: 'Switch to PO mode' });
  assert.match(ui.messages[0]!.text, /Switch to PO mode/);
});

test('dismissing a stop pauses the session; running again resumes it from the sidecar', async () => {
  const first = sidecarFor();
  const pausedUi = new FakePoUi({ story: 'x', answers: [chosen, undefined] });
  const paused = await engineFor(first, pausedUi).refineStory();
  assert.deepEqual(paused, { kind: 'paused', sessionId: 's1' });
  assert.match(pausedUi.messages[0]!.text, /paused at question 2 of 2/);

  // "Kill VS Code", run the command again: the sidecar lists the open session.
  const second = sidecarFor(
    { open: [{ sessionId: 's1', title: 'y', answered: 1, total: 2 }] },
    [awaiting(1), COMPLETE],
  );
  const resumedUi = new FakePoUi({ resume: { kind: 'resume', sessionId: 's1' }, answers: [chosen] });
  const resumed = await engineFor(second, resumedUi).refineStory();

  assert.equal(resumed.kind, 'complete');
  assert.equal(resumedUi.pickedCount, 0);
  assert.ok(second.methods().includes('po/refineNext'));
  assert.ok(!second.methods().includes('po/refineStart'));
});

test('choosing "new" with an open session starts a fresh one; cancelling the choice does nothing', async () => {
  const open = [{ sessionId: 's0', title: 't', answered: 0, total: 3 }];
  const fresh = sidecarFor({ open });
  const freshUi = new FakePoUi({ resume: { kind: 'new' }, story: 'new story', answers: [chosen, chosen] });
  assert.equal((await engineFor(fresh, freshUi).refineStory()).kind, 'complete');
  assert.ok(fresh.methods().includes('po/refineStart'));

  const cancelled = sidecarFor({ open });
  const cancelledUi = new FakePoUi({ resume: undefined });
  assert.equal((await engineFor(cancelled, cancelledUi).refineStory()).kind, 'cancelled');
  assert.ok(!cancelled.methods().includes('po/refineStart'));
});

test('dismissing the story picker cancels without a session', async () => {
  const sidecar = sidecarFor();
  const result = await engineFor(sidecar, new FakePoUi({ story: undefined })).refineStory();
  assert.equal(result.kind, 'cancelled');
  assert.ok(!sidecar.methods().includes('po/refineStart'));
});

test('a sidecar error mid-run is reported as an error, and the engine is reusable', async () => {
  let fail = true;
  const sidecar = new FakePoSidecar((method) => {
    if (method === 'mode/init') return { mode: 'po' };
    if (method === 'control/status') return { stopped: false };
    if (method === 'po/refineList') return { sessions: [] };
    if (fail) return new Error('store unavailable');
    return COMPLETE;
  });
  const ui = new FakePoUi({ story: 'x' });
  const engine = engineFor(sidecar, ui);
  assert.equal((await engine.refineStory()).kind, 'error');
  assert.match(ui.messages.at(-1)!.text, /store unavailable/);
  assert.equal(engine.running, false);

  fail = false;
  assert.equal((await engine.refineStory()).kind, 'complete');
});

test('a second command while one is running is refused', async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const sidecar = new FakePoSidecar((method) => {
    if (method === 'mode/init') return { mode: 'po' };
    if (method === 'control/status') return { stopped: false };
    if (method === 'po/refineList') return { sessions: [] };
    return COMPLETE;
  });
  const ui = new FakePoUi({ story: 'x' });
  ui.pickStory = async () => {
    await gate;
    return 'x';
  };
  const engine = engineFor(sidecar, ui);
  const first = engine.refineStory();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await engine.refineStory()).kind, 'refused');
  release();
  assert.equal((await first).kind, 'complete');
});
