import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ControlEngine, formatControlLabel } from './engine.js';
import { FakeControlNotifier, FakeControlSidecar, FakeControlView } from './fakePorts.js';

function harness(responder: (method: string) => unknown) {
  const sidecar = new FakeControlSidecar((method) => responder(method));
  const view = new FakeControlView();
  const notifier = new FakeControlNotifier();
  return { sidecar, view, notifier, engine: new ControlEngine(sidecar, view, notifier) };
}

test('stopAll calls control/stopAll, shows stopped, and reports how many tasks it halted', async () => {
  const h = harness(() => ({ ok: true, stopped: true, cancelledCount: 3 }));
  await h.engine.stopAll();
  assert.deepEqual(h.sidecar.calls.map((c) => c.method), ['control/stopAll']);
  assert.deepEqual(h.view.last, { kind: 'known', stopped: true, runningCount: 0 });
  assert.match(h.notifier.infos[0], /stopped 3 running tasks/);
});

test('stopAll with a sidecar failure shows unavailable, never a made-up stopped state', async () => {
  const h = harness(() => {
    throw new Error('sidecar exited');
  });
  await h.engine.stopAll();
  assert.deepEqual(h.view.last, { kind: 'unavailable' });
  assert.match(h.notifier.errors[0], /could not confirm the stop/);
});

test('resume calls control/start then re-reads status into the view', async () => {
  const h = harness((method) =>
    method === 'control/status' ? { stopped: false, runningCount: 0 } : { ok: true, stopped: false },
  );
  await h.engine.resume();
  assert.deepEqual(h.sidecar.calls.map((c) => c.method), ['control/start', 'control/status']);
  assert.deepEqual(h.view.last, { kind: 'known', stopped: false, runningCount: 0 });
});

test('refresh mirrors control/status, including a running count', async () => {
  const h = harness(() => ({ stopped: false, runningCount: 2 }));
  const state = await h.engine.refresh();
  assert.deepEqual(state, { kind: 'known', stopped: false, runningCount: 2 });
  assert.equal(formatControlLabel(state), '$(sync~spin) J.O.B.S: 2 running');
});

test('toggle stops when running and resumes when stopped', async () => {
  let stopped = false;
  const h = harness((method) => {
    if (method === 'control/stopAll') {
      stopped = true;
      return { cancelledCount: 0 };
    }
    if (method === 'control/start') {
      stopped = false;
      return { ok: true };
    }
    return { stopped, runningCount: 0 };
  });
  await h.engine.toggle();
  assert.equal(stopped, true);
  await h.engine.toggle();
  assert.equal(stopped, false);
});

test('labels distinguish stopped, idle and unavailable', () => {
  assert.match(formatControlLabel({ kind: 'known', stopped: true, runningCount: 0 }), /stopped/);
  assert.match(formatControlLabel({ kind: 'known', stopped: false, runningCount: 0 }), /idle/);
  assert.match(formatControlLabel({ kind: 'unavailable' }), /unavailable/);
});

test('Stop all also ends the commands J.O.B.S started in this window, and Resume lets them start again', async () => {
  const calls: string[] = [];
  const sidecar = new FakeControlSidecar((m) => (m === 'control/stopAll' ? { cancelledCount: 1 } : m === 'control/status' ? { stopped: false, runningCount: 0 } : {}));
  const notifier = new FakeControlNotifier();
  const engine = new ControlEngine(sidecar, new FakeControlView(), notifier, { onStop: () => (calls.push('stop'), 2), onResume: () => void calls.push('resume') });
  await engine.stopAll();
  assert.deepEqual(calls, ['stop']);
  assert.match(JSON.stringify(notifier), /ended 2 commands it had started/);
  await engine.resume();
  assert.deepEqual(calls, ['stop', 'resume', 'resume'], 'resume, then the status read follows the switch');
});
