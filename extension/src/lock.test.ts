import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { SidecarLock } from './lock.js';

function tempLockPath(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-lock-test-'));
  return path.join(dir, 'sidecar.lock.json');
}

test('acquire on a fresh path succeeds and records this process', () => {
  const lock = new SidecarLock(tempLockPath());
  const result = lock.acquire();
  assert.equal(result.status, 'acquired');
  assert.equal(lock.readLock()?.pid, process.pid);
});

test('acquire reports held-by-other when a live process owns the lock', async () => {
  const lockPath = tempLockPath();
  // A real, briefly-running process so `isProcessAlive` sees a genuine PID.
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)']);
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: child.pid, startedAt: new Date().toISOString() }));

    const lock = new SidecarLock(lockPath);
    const result = lock.acquire();
    assert.equal(result.status, 'held-by-other');
    if (result.status === 'held-by-other') {
      assert.equal(result.owner.pid, child.pid);
    }
  } finally {
    child.kill();
  }
});

test('acquire reclaims a lock whose owning process has already exited', async () => {
  const lockPath = tempLockPath();
  const child = spawn(process.execPath, ['-e', '']);
  const exitedPid = await new Promise<number>((resolve) => {
    child.on('exit', () => resolve(child.pid as number));
  });

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  fs.writeFileSync(lockPath, JSON.stringify({ pid: exitedPid, startedAt: new Date().toISOString() }));

  const lock = new SidecarLock(lockPath);
  const result = lock.acquire();
  assert.equal(result.status, 'acquired');
  assert.equal(lock.readLock()?.pid, process.pid);
});

test('release only removes the lock if this process still owns it', () => {
  const lockPath = tempLockPath();
  const lock = new SidecarLock(lockPath);
  lock.acquire();
  assert.ok(fs.existsSync(lockPath));
  lock.release();
  assert.ok(!fs.existsSync(lockPath));
});

test('release is a no-op when another process now owns the lock', () => {
  const lockPath = tempLockPath();
  const lock = new SidecarLock(lockPath);
  lock.acquire();
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() }));
  lock.release();
  assert.ok(fs.existsSync(lockPath), 'release must not remove a lock owned by another pid');
});
