// M2 breakpoint: TS-side spawn, handshake and auto-restart, tested fast and
// deterministically against the Node fixture in testFixtures/echoSidecar.mjs
// rather than the real Rust binary. The real binary gets its own test,
// sidecarIntegration.test.ts (M3), which is slower because it builds and
// spawns actual jobs-core.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'node:path';
import { SidecarManager, SidecarSpawnError } from './sidecarManager.js';
import { StubModelProvider } from './modelProvider.js';
import type { SidecarCommand } from './sidecarCommand.js';

const here = __dirname;
const fixturePath = path.join(here, 'testFixtures', 'echoSidecar.mjs');

function fixtureCommand(env?: NodeJS.ProcessEnv): () => SidecarCommand {
  return () => ({ command: process.execPath, args: [fixturePath], cwd: here, env });
}

test('start() spawns the fixture, hands shakes, and reaches ready', async () => {
  const manager = new SidecarManager({
    resolveCommand: fixtureCommand(),
    modelProvider: new StubModelProvider(),
  });
  try {
    await manager.start();
    assert.equal(manager.currentState, 'ready');
    const reply = await manager.ping(7);
    assert.deepEqual(reply, { pong: true, nonce: 7 });
  } finally {
    manager.dispose();
  }
});

test('a protocol version mismatch makes the handshake fail clearly', async () => {
  const manager = new SidecarManager({
    resolveCommand: fixtureCommand({ FIXTURE_PROTOCOL_VERSION: '9.9.9' }),
    modelProvider: new StubModelProvider(),
  });
  try {
    await assert.rejects(manager.start(), /protocol version mismatch/);
  } finally {
    manager.dispose();
  }
});

test('killing the sidecar triggers an automatic restart that becomes ready again', async () => {
  const states: string[] = [];
  const manager = new SidecarManager({
    resolveCommand: fixtureCommand(),
    modelProvider: new StubModelProvider(),
    backoff: { initialMs: 20, maxMs: 200, multiplier: 2, stableAfterMs: 5000 },
    onStateChange: (s) => states.push(s),
  });
  try {
    await manager.start();
    manager.killForTest();

    // Poll ping() until the restarted sidecar answers again.
    const deadline = Date.now() + 5000;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const reply = await manager.ping(1);
        assert.deepEqual(reply, { pong: true, nonce: 1 });
        lastError = undefined;
        break;
      } catch (err) {
        lastError = err;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    }
    assert.equal(lastError, undefined, 'sidecar never came back after being killed');
    assert.ok(states.includes('restarting'), `expected a 'restarting' state, saw: ${states.join(', ')}`);
    assert.equal(manager.currentState, 'ready');
  } finally {
    manager.dispose();
  }
});

test('the model/request callback is answered through the injected ModelProvider', async () => {
  const provider = new StubModelProvider((params) => ({ text: `answered:${params.prompt}` }));
  const manager = new SidecarManager({
    resolveCommand: fixtureCommand(),
    modelProvider: provider,
  });
  try {
    await manager.start();
    // Ask the fixture to place the same outbound model/request call the
    // real jobs-core sidecar makes via Bridge::call_model; the fixture
    // relays whatever the client answers back as this request's own result,
    // so a correct round trip proves the manager wired model/request all
    // the way through to `provider`.
    const result = await manager.request<{ text: string }>('debug/triggerModelRequest', {
      prompt: 'hello',
    });
    assert.equal(result.text, 'answered:hello');
    assert.equal(provider.calls.length, 1);
    assert.equal(provider.calls[0].prompt, 'hello');
  } finally {
    manager.dispose();
  }
});

// F1: a sidecar that cannot be spawned must reject start() promptly, with a classified
// error, a user-facing onSpawnProblem call, and no unhandled rejection.
async function spawnFailureCase(command: SidecarCommand) {
  const unhandled: unknown[] = [];
  const hook = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', hook);
  const problems: { code?: string; message?: string; signal?: string }[] = [];
  const manager = new SidecarManager({
    resolveCommand: () => command,
    modelProvider: new StubModelProvider(),
    onSpawnProblem: (p) => problems.push(p),
  });
  const began = Date.now();
  let error: unknown;
  try {
    await manager.start();
  } catch (err) {
    error = err;
  }
  const elapsed = Date.now() - began;
  await new Promise((r) => setTimeout(r, 400)); // let any stray rejection surface
  manager.dispose();
  process.off('unhandledRejection', hook);
  return { error, elapsed, unhandled, problems };
}

test('start() rejects within 2s for a missing binary, with 0 unhandled rejections', async () => {
  const r = await spawnFailureCase({ command: path.join(here, 'no-such-binary-xyz'), args: [], cwd: here });
  assert.ok(r.error instanceof SidecarSpawnError);
  assert.equal((r.error as SidecarSpawnError).kind, 'missing-binary');
  assert.ok(r.elapsed < 2000, `took ${r.elapsed}ms`);
  assert.equal(r.unhandled.length, 0);
  assert.equal(r.problems[0]?.code, 'ENOENT');
});

test('start() rejects within 2s for a non-executable file (EACCES / EPERM), with 0 unhandled rejections', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-spawn-')), 'not-exec');
  fs.writeFileSync(file, 'x');
  fs.chmodSync(file, 0o644);
  const r = await spawnFailureCase({ command: file, args: [], cwd: here });
  assert.ok(r.error instanceof SidecarSpawnError);
  // On Windows a non-executable file surfaces as a different spawn error; on POSIX it is EACCES.
  if (process.platform !== 'win32') assert.equal((r.error as SidecarSpawnError).kind, 'permission');
  assert.ok(r.elapsed < 2000, `took ${r.elapsed}ms`);
  assert.equal(r.unhandled.length, 0);
  assert.equal(r.problems.length > 0, true);
});

test('start() rejects within 2s when the process is killed at once (SIGKILL), and the spawn problem fires', async () => {
  const script = "process.kill(process.pid, 'SIGKILL')";
  const r = await spawnFailureCase({ command: process.execPath, args: ['-e', script], cwd: here });
  assert.ok(r.error instanceof SidecarSpawnError);
  if (process.platform !== 'win32') {
    assert.equal((r.error as SidecarSpawnError).kind, 'killed');
    assert.equal(r.problems[0]?.signal, 'SIGKILL');
  }
  assert.ok(r.elapsed < 2000, `took ${r.elapsed}ms`);
  assert.equal(r.unhandled.length, 0);
});

test('hotRestart() swaps the process on purpose: re-runs the handshake, is not a crash, and a bad replacement rejects', async () => {
  let env: NodeJS.ProcessEnv | undefined;
  const crashes: number[] = [];
  const states: string[] = [];
  const manager = new SidecarManager({
    resolveCommand: () => ({ command: process.execPath, args: [fixturePath], cwd: here, env }),
    modelProvider: new StubModelProvider(),
    backoff: { initialMs: 20, maxMs: 200, multiplier: 2, stableAfterMs: 5000 },
  });
  manager.onUnexpectedExit(() => crashes.push(1));
  manager.onStateChanged((s) => states.push(s));
  try {
    await manager.start();
    assert.equal(manager.ownsProcess(), true);
    await manager.hotRestart();
    assert.deepEqual(await manager.ping(3), { pong: true, nonce: 3 });
    assert.equal(manager.currentState, 'ready');
    assert.ok(states.filter((s) => s === 'ready').length >= 2, `handshake ran again: ${states.join(', ')}`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(crashes.length, 0, 'stopping the old process on purpose is not a crash');
    // A replacement that fails the handshake rejects, and pointing back at a good command recovers.
    env = { FIXTURE_PROTOCOL_VERSION: '9.9.9' };
    await assert.rejects(manager.hotRestart(), /protocol version mismatch/);
    env = undefined;
    await manager.hotRestart();
    assert.deepEqual(await manager.ping(4), { pong: true, nonce: 4 });
    assert.equal(manager.currentState, 'ready');
  } finally {
    manager.dispose();
  }
});
