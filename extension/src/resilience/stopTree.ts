// Stops a command J.O.B.S started and everything that command started. A plain kill ends only the first process on Windows: git goes, the hook's
// test run stays and works on unseen. On macOS and Linux its group is ended when it has one
// (a child started `detached`), and otherwise its descendants one by one.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else process.kill(-pid, 'SIGKILL');
  } catch {
    for (const p of [pid, ...descendants(pid)]) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
}

/** Every process under `pid`, from one listing (macOS and Linux). */
function descendants(pid: number): number[] {
  const rows = (spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).stdout ?? '').split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const out: number[] = [];
  for (let from = [pid]; from.length; ) {
    from = rows.filter(([p, parent]) => p && from.includes(parent!) && !out.includes(p)).map(([p]) => p!);
    out.push(...from);
  }
  return out;
}

/** The git commands that write the index, and so can own its lock. A stopped fetch or push never made one. */
const WRITES_INDEX = new Set(['add', 'am', 'apply', 'checkout', 'cherry-pick', 'commit', 'merge', 'mv', 'pull', 'read-tree', 'rebase', 'reset', 'restore', 'revert', 'rm', 'stash', 'switch', 'update-index']);

/** The git folder of the checkout `cwd` is in: `.git`, or the folder a worktree's `.git` file names. */
function gitDirOf(cwd: string): string | undefined {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const dot = path.join(dir, '.git');
    const st = fs.statSync(dot, { throwIfNoEntry: false });
    if (st?.isDirectory()) return dot;
    if (st) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dot, 'utf8'));
      return m ? path.resolve(dir, m[1]!) : undefined;
    }
    if (dir === path.dirname(dir)) return undefined;
  }
}

/**
 * A git command that was stopped leaves `index.lock` behind, and every later git command in that checkout then fails. Removes the lock when it was made
 * after `since` by a command that writes the index (so by the one just stopped). An older lock belongs to someone else and stays.
 */
export function clearOwnIndexLock(args: readonly string[], cwd: string, since: number): boolean {
  if (!args.some((a) => WRITES_INDEX.has(a))) return false;
  const c = args[0] === '-C' ? args[1] : undefined;
  try {
    const dir = gitDirOf(c ? path.resolve(cwd, c) : cwd);
    if (!dir) return false;
    const lock = path.join(dir, 'index.lock');
    const st = fs.statSync(lock, { throwIfNoEntry: false });
    if (!st || st.mtimeMs < since) return false; // the time it was written: Windows gives a file made again under the same name its old creation time
    fs.rmSync(lock);
    return true;
  } catch {
    return false; // the next git command says what is wrong
  }
}
