// Single-sidecar-per-machine lock (the design notes, "Kinks ironed out" #17:
// "Two VS Code windows share one sidecar. The first window starts it and
// holds a lock; later windows attach as clients."). The attach-as-client
// transport is future work — there is no channel yet beyond one sidecar's
// own stdio pair, which only its spawning window holds — so for A2 this
// lock's job is narrower but still load-bearing: a second window must never
// spawn a *second* competing sidecar process. A window that finds a live
// lock stays without a sidecar connection rather than doubling up on the
// ledger and record store the lock ultimately protects.
//
// Kept free of `vscode` so it can be unit-tested against a plain temp
// directory.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

export interface LockInfo {
  pid: number;
  startedAt: string;
}

export type LockResult = { status: 'acquired' } | { status: 'held-by-other'; owner: LockInfo };

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // ESRCH: no such process — the previous owner is gone and the lock is
    // stale. Any other error (e.g. EPERM) means the process exists but we
    // cannot signal it, which we treat as "alive" out of caution.
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export class SidecarLock {
  constructor(private readonly lockPath: string) {}

  /**
   * Attempt to become the sidecar's owner. Returns `held-by-other` (naming
   * the owning PID) when a live process already holds it, and reclaims the
   * file automatically when the previous owner is no longer running.
   */
  acquire(): LockResult {
    fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
    for (;;) {
      try {
        const fd = fs.openSync(this.lockPath, 'wx');
        const info: LockInfo = { pid: process.pid, startedAt: new Date().toISOString() };
        fs.writeFileSync(fd, JSON.stringify(info));
        fs.closeSync(fd);
        return { status: 'acquired' };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw err;
        }
        const existing = this.readLock();
        if (existing && isProcessAlive(existing.pid)) {
          return { status: 'held-by-other', owner: existing };
        }
        // Stale lock: the owner is gone. Reclaim and loop to retry the
        // atomic create (another window could win the race in between).
        try {
          fs.unlinkSync(this.lockPath);
        } catch {
          // Someone else cleaned it up first; loop and try again regardless.
        }
      }
    }
  }

  readLock(): LockInfo | undefined {
    try {
      const raw = fs.readFileSync(this.lockPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LockInfo>;
      if (typeof parsed.pid === 'number' && typeof parsed.startedAt === 'string') {
        return { pid: parsed.pid, startedAt: parsed.startedAt };
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** Release the lock — but only if this process is still the one holding it. */
  release(): void {
    const existing = this.readLock();
    if (existing?.pid !== process.pid) {
      return;
    }
    try {
      fs.unlinkSync(this.lockPath);
    } catch {
      // Already gone; nothing left to do.
    }
  }
}

/** Pipe (Windows) or Unix-socket (macOS/Linux) path for sharing one sidecar between windows. Derived from the lock
 * path so every window of one install agrees on it. Unix socket paths are capped near 104 bytes, so the socket
 * lives in the OS temp dir under a short hashed name rather than in the (long) global-storage path. */
export function sidecarSocketPath(lockPath: string): string {
  const id = createHash('sha1').update(path.resolve(lockPath)).digest('hex').slice(0, 10);
  return process.platform === 'win32' ? '\\\\.\\pipe\\jobs-sidecar-' + id : path.join(os.tmpdir(), 'jobs-' + id + '.sock');
}
