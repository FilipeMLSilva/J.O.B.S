import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MODE, ModeEngine } from './engine.js';
import { FakeModeSidecar, FakeModeStore } from './fakePorts.js';

test('a fresh engine starts on the default mode when the store is empty', () => {
  const engine = new ModeEngine(new FakeModeSidecar(), new FakeModeStore());
  assert.equal(engine.mode, DEFAULT_MODE);
});

test('a fresh engine reads whatever the store already has, not the default', () => {
  const store = new FakeModeStore();
  store.set('po');
  const engine = new ModeEngine(new FakeModeSidecar(), store);
  assert.equal(engine.mode, 'po');
});

test('init pulls the sidecar\'s own mode and caches it', async () => {
  const sidecar = new FakeModeSidecar();
  sidecar.respond('mode/get', { mode: 'po', pendingCount: 0, tasksRunning: 0 });
  const store = new FakeModeStore();
  const engine = new ModeEngine(sidecar, store);

  const mode = await engine.init();
  assert.equal(mode, 'po');
  assert.equal(engine.mode, 'po');
  assert.equal(store.get(), 'po');
});

test('an ordinary switch updates the local mode and persists it', async () => {
  const sidecar = new FakeModeSidecar();
  sidecar.respond('mode/set', { ok: true, mode: 'po' });
  const store = new FakeModeStore();
  const engine = new ModeEngine(sidecar, store);

  const result = await engine.setMode('po');
  assert.equal(result.ok, true);
  assert.equal(engine.mode, 'po');
  assert.equal(store.get(), 'po');
  assert.deepEqual(sidecar.calls[0], { method: 'mode/set', params: { mode: 'po' } });
});

// M3 breakpoint: "blocked mid-task, with tests using fakes." A fake
// sidecar scripted with jobs-core's own `task_running` refusal shape
// proves the TS engine surfaces the refusal honestly rather than
// optimistically flipping the mode — the exact "never auto-switches"
// requirement (the design notes B1/P2), tested at the TS boundary the way
// mode_rpc.rs's own 3/3 scenarios test it at the Rust boundary.
test('a task-running refusal from the sidecar leaves the mode unchanged', async () => {
  const sidecar = new FakeModeSidecar();
  sidecar.respond('mode/set', {
    ok: false,
    reason: 'task_running',
    message: 'a task is running — finish or park it before switching mode',
    mode: 'dev',
  });
  const store = new FakeModeStore();
  store.set('dev');
  const engine = new ModeEngine(sidecar, store);

  const result = await engine.setMode('po');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'task_running');
  assert.equal(engine.mode, 'dev', 'mode must not change on a refusal');
  assert.equal(store.get(), 'dev', 'the persisted store must not change on a refusal either');
});

test('a decision-pending refusal from the sidecar also leaves the mode unchanged', async () => {
  const sidecar = new FakeModeSidecar();
  sidecar.respond('mode/set', {
    ok: false,
    reason: 'decision_pending',
    message: 'a decision is pending — answer or park it before switching mode',
    mode: 'dev',
  });
  const engine = new ModeEngine(sidecar, new FakeModeStore());

  const result = await engine.setMode('po');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'decision_pending');
  assert.equal(engine.mode, 'dev');
});

test('the person\'s toggle asks the sidecar to switch past a pending decision', async () => {
  const sidecar = new FakeModeSidecar();
  sidecar.respond('mode/set', { ok: true, mode: 'po' });
  const store = new FakeModeStore();
  const engine = new ModeEngine(sidecar, store);

  const result = await engine.setMode('po', { byPerson: true });
  assert.equal(result.ok, true);
  assert.equal(engine.mode, 'po');
  assert.equal(store.get(), 'po');
  assert.deepEqual(sidecar.calls[0], { method: 'mode/set', params: { mode: 'po', byPerson: true } });
});

test('checkTool passes the tool through and returns the sidecar\'s verdict unchanged', async () => {
  const sidecar = new FakeModeSidecar();
  sidecar.respond('mode/checkTool', {
    allowed: false,
    mode: 'po',
    tool: 'pr_open',
    message: "'pr_open' is a Dev-mode tool, not callable in PO mode",
    pointer: 'Switch to Dev mode',
  });
  const engine = new ModeEngine(sidecar, new FakeModeStore());

  const result = await engine.checkTool('pr_open');
  assert.equal(result.allowed, false);
  assert.equal(result.pointer, 'Switch to Dev mode');
  assert.deepEqual(sidecar.calls[0], { method: 'mode/checkTool', params: { tool: 'pr_open' } });
});

test('a sidecar that is down: the switch ends with its error and the mode stays', async () => {
  const store = new FakeModeStore();
  store.set('dev');
  const engine = new ModeEngine({ request: async () => { throw new Error('the sidecar is not running'); } }, store);
  await assert.rejects(engine.setMode('po', { byPerson: true }), /not running/);
  assert.deepEqual([engine.mode, store.get()], ['dev', 'dev']);
});
