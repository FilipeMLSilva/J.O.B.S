import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { TIMED_OUT_CODE } from './commandPolicy.js';
import { clearOwnIndexLock } from './stopTree.js';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const until = async (ok: () => boolean, ms = 15_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (ok()) return true;
  return ok();
};
class OneTry extends NodeCommandRunner {
  once(command: string, args: string[], cwd: string, ms: number) {
    return this.runOnce(command, args, { cwd }, ms);
  }
}

test('a git command over its limit is stopped with everything its hook started, and its index lock goes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-stoptree-'));
  const git = (...a: string[]) => assert.equal(spawnSync('git', a, { cwd: dir, encoding: 'utf8', windowsHide: true }).status, 0, a.join(' '));
  git('init', '-q');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'user.name', 'Dev');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
  git('add', '-A');
  // The hook is a suite that never ends: it notes its own process and waits.
  const pidFile = path.join(dir, 'suite.pid').replace(/\\/g, '/');
  fs.writeFileSync(path.join(dir, 'suite.cjs'), `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\n"${process.execPath.replace(/\\/g, '/')}" suite.cjs\n`, { mode: 0o755 });

  const running = new OneTry().once('git', ['commit', '-a', '-m', 'x'], dir, 6000);
  assert.ok(await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8') !== '', 5500), 'the hook started');
  const suite = Number(fs.readFileSync(pidFile, 'utf8'));
  const r = await running;
  assert.equal(r.code, TIMED_OUT_CODE);
  assert.match(r.stderr, /did not finish within 6 s and was stopped/);
  assert.ok(await until(() => !alive(suite)), 'the suite the hook started is gone too');
  assert.equal(fs.existsSync(path.join(dir, '.git', 'index.lock')), false);
  fs.rmSync(path.join(dir, '.git', 'hooks', 'pre-commit'));
  git('commit', '-q', '-a', '-m', 'the next git command works');
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

test('only a lock the stopped command can have made is removed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-lock-'));
  const tree = path.join(dir, 'tree');
  const gitDir = path.join(dir, 'main', '.git', 'worktrees', 'tree');
  fs.mkdirSync(path.join(tree, 'src'), { recursive: true });
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(tree, '.git'), `gitdir: ${gitDir}\n`);
  const lock = path.join(gitDir, 'index.lock');
  const since = Date.now() - 5000;

  fs.writeFileSync(lock, '');
  assert.equal(clearOwnIndexLock(['push', 'origin', 'x'], tree, since), false, 'a push makes no index lock');
  fs.utimesSync(lock, new Date(since - 1000), new Date(since - 1000));
  assert.equal(clearOwnIndexLock(['commit', '-m', 'x'], tree, since), false, 'an older lock is someone else\'s');
  assert.ok(fs.existsSync(lock));
  fs.utimesSync(lock, new Date(), new Date());
  assert.equal(clearOwnIndexLock(['commit', '-m', 'x'], path.join(tree, 'src'), since), true, 'found through the worktree\'s .git file, from a folder inside it');
  assert.equal(fs.existsSync(lock), false);
  assert.equal(clearOwnIndexLock(['commit'], tree, since), false, 'nothing to remove');
  fs.rmSync(dir, { recursive: true, force: true });
});
