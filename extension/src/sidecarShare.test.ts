// A2 item 17: two windows share one sidecar. Each "window" is a SidecarManager with the same lock and socket path.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { SidecarManager } from './sidecarManager.js';
import { SidecarLock, sidecarSocketPath } from './lock.js';
import { StubModelProvider } from './modelProvider.js';

const fixturePath = path.join(__dirname, 'testFixtures', 'echoSidecar.mjs');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-share-'));
  const lockPath = path.join(dir, 'sidecar.lock.json');
  const socketPath = sidecarSocketPath(lockPath);
  const counter = { spawns: 0 };
  const window = () =>
    new SidecarManager({
      resolveCommand: () => {
        counter.spawns++;
        return { command: process.execPath, args: [fixturePath], cwd: __dirname };
      },
      modelProvider: new StubModelProvider(),
      lock: new SidecarLock(lockPath),
      socketPath,
      backoff: { initialMs: 20, maxMs: 200, multiplier: 2, stableAfterMs: 5000 },
    });
  return { dir, lockPath, socketPath, counter, window };
}

test('a second window attaches instead of spawning; both can call; 1000 round trips lose none', async () => {
  const s = setup();
  const a = s.window();
  const b = s.window();
  try {
    await a.start();
    await b.start();
    assert.equal(s.counter.spawns, 1);
    assert.equal(b.currentState, 'ready');
    assert.deepEqual(await a.ping(1), { pong: true, nonce: 1 });
    assert.deepEqual(await b.ping(2), { pong: true, nonce: 2 });
    const sent = Array.from({ length: 1000 }, (_, i) => i);
    const replies = await Promise.all(sent.map((n) => b.ping(n)));
    assert.deepEqual(replies.map((r) => r.nonce), sent);
    assert.equal(s.counter.spawns, 1);
  } finally {
    b.dispose();
    a.dispose();
  }
});

test('when the owner closes, the client takes over with exactly one new sidecar', async () => {
  const s = setup();
  const a = s.window();
  const b = s.window();
  const c = s.window();
  try {
    await a.start();
    await b.start();
    await c.start();
    assert.equal(s.counter.spawns, 1);
    const t0 = Date.now();
    a.dispose();
    const deadline = Date.now() + 2000;
    let ok = false;
    while (Date.now() < deadline && !ok) {
      try {
        const [rb, rc] = await Promise.all([b.ping(5), c.ping(6)]);
        ok = rb.nonce === 5 && rc.nonce === 6;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    assert.ok(ok, 'both survivors answer');
    assert.ok(Date.now() - t0 <= 2000);
    assert.equal(s.counter.spawns, 2, 'one original plus exactly one respawn');
    assert.equal(new SidecarLock(s.lockPath).readLock()?.pid, process.pid);
  } finally {
    c.dispose();
    b.dispose();
    a.dispose();
  }
});

test('a stale lock with a dead PID is reclaimed', async () => {
  const s = setup();
  const child = spawn(process.execPath, ['-e', '']);
  const deadPid = await new Promise<number>((resolve) => child.on('exit', () => resolve(child.pid as number)));
  fs.writeFileSync(s.lockPath, JSON.stringify({ pid: deadPid, startedAt: new Date().toISOString() }));
  const a = s.window();
  try {
    await a.start();
    assert.equal(s.counter.spawns, 1);
    assert.deepEqual(await a.ping(3), { pong: true, nonce: 3 });
  } finally {
    a.dispose();
  }
});
