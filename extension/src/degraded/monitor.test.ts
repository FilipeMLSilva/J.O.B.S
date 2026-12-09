import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeDegradedView, FakeProbe, FakeScheduler } from './fakePorts.js';
import { DegradedMonitor, formatDegradedBanner } from './monitor.js';
import { createSidecarProbe } from './probes.js';

function build(probes: FakeProbe[]) {
  const scheduler = new FakeScheduler();
  const view = new FakeDegradedView(scheduler);
  const monitor = new DegradedMonitor({ probes, scheduler, view });
  return { scheduler, view, monitor };
}

// The B2 breakpoint is "degraded banner in <= 5 s". Each phase starts the
// failure at a different point in the tick so the bound is not an accident
// of alignment.
for (const failureMode of ['hang', 'throw', 'down'] as const) {
  for (const phaseMs of [0, 250, 500, 999]) {
    test(`degraded banner within 5 s of the sidecar failing (${failureMode}, ${phaseMs} ms into a tick)`, async () => {
      const sidecar = new FakeProbe('sidecar');
      const { scheduler, view, monitor } = build([sidecar]);
      monitor.start();
      await scheduler.advance(3000 + phaseMs); // healthy for a while
      assert.equal(view.shown.length, 0, 'no banner while healthy');

      const failedAt = scheduler.now();
      sidecar.mode = failureMode;
      await scheduler.advance(5000);

      assert.equal(view.shown.length >= 1, true, 'banner must have been shown');
      const latency = view.shownAt[0] - failedAt;
      assert.ok(latency <= 5000, `banner took ${latency} ms, bound is 5000`);
      assert.deepEqual(view.shown[0].down, ['sidecar']);
      monitor.stop();
    });
  }
}

test('degraded banner within 5 s of the MCP probe going down, sidecar staying up', async () => {
  const sidecar = new FakeProbe('sidecar');
  const mcp = new FakeProbe('mcp');
  const { scheduler, view, monitor } = build([sidecar, mcp]);
  monitor.start();
  await scheduler.advance(2500);

  const failedAt = scheduler.now();
  mcp.mode = 'hang';
  await scheduler.advance(5000);

  assert.ok(view.shownAt[0] - failedAt <= 5000);
  assert.deepEqual(view.shown[0].down, ['mcp']);
  assert.equal(formatDegradedBanner(view.shown[0]), 'J.O.B.S degraded: MCP down');
});

test('a single missed heartbeat does not raise the banner', async () => {
  const sidecar = new FakeProbe('sidecar');
  const { scheduler, view, monitor } = build([sidecar]);
  monitor.start();
  await scheduler.advance(2000);
  sidecar.mode = 'throw';
  await scheduler.advance(1000); // one failed tick
  sidecar.mode = 'up';
  await scheduler.advance(3000);
  assert.equal(view.shown.length, 0);
  assert.equal(view.clears, 0);
});

test('recovery clears the banner and resets sidecarDownMs', async () => {
  const sidecar = new FakeProbe('sidecar');
  const { scheduler, view, monitor } = build([sidecar]);
  monitor.start();
  await scheduler.advance(1000);
  sidecar.mode = 'throw';
  await scheduler.advance(4000);
  assert.equal(monitor.state().degraded, true);

  sidecar.mode = 'up';
  await scheduler.advance(2000);
  assert.equal(monitor.state().degraded, false);
  assert.equal(monitor.state().sidecarDownMs, 0);
  assert.equal(view.clears, 1);
});

test('sidecarDownMs is measured from the first failed heartbeat and grows with time', async () => {
  const sidecar = new FakeProbe('sidecar');
  const { scheduler, monitor } = build([sidecar]);
  monitor.start();
  await scheduler.advance(1000);
  sidecar.mode = 'throw';
  await scheduler.advance(3000);
  const early = monitor.state().sidecarDownMs;
  assert.ok(early > 0 && early <= 3000, `expected 0 < ${early} <= 3000`);
  await scheduler.advance(10_000);
  assert.ok(monitor.state().sidecarDownMs >= early + 9000);
});

test('modes that need a down dependency refuse cleanly; others still run', async () => {
  const sidecar = new FakeProbe('sidecar');
  const mcp = new FakeProbe('mcp');
  const { scheduler, monitor } = build([sidecar, mcp]);
  monitor.start();
  await scheduler.advance(1000);
  assert.equal(monitor.refusalFor(['sidecar', 'mcp']), undefined);

  mcp.mode = 'down';
  await scheduler.advance(4000);
  assert.match(monitor.refusalFor(['sidecar', 'mcp']) ?? '', /MCP server down/);
  assert.equal(monitor.refusalFor(['sidecar']), undefined, 'a mode that only needs the sidecar still runs');

  mcp.mode = 'up';
  await scheduler.advance(2000);
  assert.equal(monitor.refusalFor(['sidecar', 'mcp']), undefined, 'recovery lifts the refusal');
});

test('unmonitored is neither a failure nor a recovery signal that hides a real one', async () => {
  const sidecar = new FakeProbe('sidecar');
  sidecar.mode = 'unmonitored';
  const { scheduler, view, monitor } = build([sidecar]);
  monitor.start();
  await scheduler.advance(10_000);
  assert.equal(view.shown.length, 0);
});

test('onChange reports entering and leaving degraded with the previous state', async () => {
  const sidecar = new FakeProbe('sidecar');
  const scheduler = new FakeScheduler();
  const view = new FakeDegradedView(scheduler);
  const changes: [boolean, boolean][] = [];
  const monitor = new DegradedMonitor({
    probes: [sidecar],
    scheduler,
    view,
    onChange: (next, prev) => changes.push([prev.degraded, next.degraded]),
  });
  monitor.start();
  await scheduler.advance(1000);
  sidecar.mode = 'throw';
  await scheduler.advance(4000);
  sidecar.mode = 'up';
  await scheduler.advance(2000);
  assert.deepEqual(changes, [
    [false, true],
    [true, false],
  ]);
});

test('the sidecar probe treats restarting as down, starting/stopped as unmonitored, ready as a ping', async () => {
  let pings = 0;
  const manager = {
    currentState: 'ready' as 'starting' | 'ready' | 'restarting' | 'stopped',
    async ping() {
      pings += 1;
    },
  };
  const probe = createSidecarProbe(manager);
  assert.equal(await probe.check(), 'up');
  assert.equal(pings, 1);
  manager.currentState = 'restarting';
  assert.equal(await probe.check(), 'down');
  manager.currentState = 'starting';
  assert.equal(await probe.check(), 'unmonitored');
  manager.currentState = 'stopped';
  assert.equal(await probe.check(), 'unmonitored');
  assert.equal(pings, 1, 'non-ready states never ping');
});

test('A sidecar that is only slow (a busy machine) shows in the banner but refuses nothing until it has been silent 10 s', async () => {
  const sidecar = new FakeProbe('sidecar');
  const { scheduler, monitor } = build([sidecar]);
  monitor.start();
  await scheduler.advance(1000);
  sidecar.mode = 'down';
  await scheduler.advance(4000);
  assert.equal(monitor.state().degraded, true, 'the banner shows');
  assert.equal(monitor.refusalFor(['sidecar']), undefined, 'a few seconds of silence: the request waits instead');
  await scheduler.advance(8000);
  assert.match(monitor.refusalFor(['sidecar']) ?? '', /^J\.O\.B\.S unavailable \(sidecar silent \d+ s\)\. Nothing started; retries on its own\.$/);
  sidecar.mode = 'up';
  await scheduler.advance(2000);
  assert.equal(monitor.refusalFor(['sidecar']), undefined);
});
