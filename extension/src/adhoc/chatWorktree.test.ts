// The push URL is disabled in a chat job's worktree, at the git level, in THAT worktree's own config only. REAL git, a bare origin, a main
// checkout that plays the person's own folder, and a linked worktree that plays the job's. What is proved: a plain `git push` from the worktree fails and
// leaves the remote alone (with a control: the same push works before the guard), the person's own checkout is never changed (no config line, its push still
// works), the main checkout is refused, the guard is idempotent, and J.O.B.S can still read the REAL push target.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { DISABLED_PUSH_URL, guardWorktreePush, isPushDisabled, realPushTarget } from './chatWorktree.js';

const git = (cwd: string, ...args: string[]): { code: number; out: string; err: string } => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return { code: r.status ?? -1, out: r.stdout.trim(), err: r.stderr.trim() };
};
const ok = (cwd: string, ...args: string[]): string => {
  const r = git(cwd, ...args);
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.err}`);
  return r.out;
};
const fwd = (p: string): string => p.replace(/\\/g, '/');

interface World {
  root: string;
  main: string;
  wt: string;
  origin: string;
  done: () => void;
}

function world(): World {
  const root = mkdtempSync(join(tmpdir(), 'jobs-b7a-'));
  const origin = join(root, 'origin.git');
  const main = join(root, 'app');
  const wt = join(root, 'app-wt');
  mkdirSync(main);
  ok(root, 'init', '-q', '--bare', '-b', 'main', origin);
  ok(main, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']] as const) ok(main, 'config', k, v);
  writeFileSync(join(main, 'a.txt'), 'a\n');
  ok(main, 'add', '-A');
  ok(main, 'commit', '-q', '-m', 'init');
  ok(main, 'remote', 'add', 'origin', fwd(origin));
  ok(main, 'push', '-q', 'origin', 'main');
  ok(main, 'worktree', 'add', '-q', '-b', 'feature/x', wt);
  writeFileSync(join(wt, 'b.txt'), 'b\n');
  ok(wt, 'add', '-A');
  ok(wt, 'commit', '-q', '-m', 'work');
  return { root, main, wt, origin, done: () => rmSync(root, { recursive: true, force: true }) };
}

const runner = new NodeCommandRunner();
const remoteHas = (w: World, branch: string): boolean => git(w.origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`).code === 0;

test('control: before the guard a plain git push from the worktree works', { timeout: 60_000 }, () => {
  const w = world();
  try {
    assert.equal(git(w.wt, 'push', 'origin', 'HEAD:refs/heads/control').code, 0);
    assert.ok(remoteHas(w, 'control'));
  } finally {
    w.done();
  }
});

test('M1: after the guard a plain git push from the worktree fails and the remote is untouched', { timeout: 60_000 }, async () => {
  const w = world();
  try {
    const g = await guardWorktreePush(runner, w.wt);
    assert.equal(g.ok, true);
    const push = git(w.wt, 'push', 'origin', 'HEAD:refs/heads/feature/x');
    assert.notEqual(push.code, 0, 'the plain push must fail');
    assert.ok(!remoteHas(w, 'feature/x'), 'nothing reached the remote');
    const bare = git(w.wt, 'push');
    assert.notEqual(bare.code, 0, 'a bare `git push` fails as well');
    assert.equal(await isPushDisabled(runner, w.wt), true);
    assert.equal(git(w.wt, 'config', '--worktree', '--get', 'remote.origin.pushurl').out, DISABLED_PUSH_URL);
  } finally {
    w.done();
  }
});

test('M1: the person\'s own checkout is never changed, and its push still works', { timeout: 60_000 }, async () => {
  const w = world();
  try {
    const before = ok(w.main, 'config', '--local', '--list');
    await guardWorktreePush(runner, w.wt);
    assert.equal(git(w.main, 'config', '--get', 'remote.origin.pushurl').code, 1, 'no pushurl is visible from the main checkout');
    assert.equal(await isPushDisabled(runner, w.main), false);
    const after = ok(w.main, 'config', '--local', '--list');
    const added = after.split('\n').filter((l) => !before.split('\n').includes(l));
    assert.deepEqual(added, ['extensions.worktreeconfig=true'], 'the one shared line is the switch that gives each worktree its own config');
    assert.equal(git(w.main, 'push', 'origin', 'HEAD:refs/heads/mine').code, 0, 'the main checkout still pushes');
    assert.ok(remoteHas(w, 'mine'));
    assert.ok(!existsSync(join(w.main, '.git', 'config.worktree')), 'the main checkout got no config.worktree file');
  } finally {
    w.done();
  }
});

test('M1: the main checkout itself is refused and nothing is written', { timeout: 60_000 }, async () => {
  const w = world();
  try {
    const before = ok(w.main, 'config', '--local', '--list');
    const g = await guardWorktreePush(runner, w.main);
    assert.equal(g.ok, false);
    assert.match(g.ok ? '' : g.reason, /main checkout|your own/i);
    assert.equal(ok(w.main, 'config', '--local', '--list'), before);
    assert.equal(git(w.main, 'push', 'origin', 'HEAD:refs/heads/still').code, 0);
  } finally {
    w.done();
  }
});

test('M1: a folder that is not a git checkout is refused', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-b7a-none-'));
  try {
    const g = await guardWorktreePush(runner, dir);
    assert.equal(g.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('M1: the guard is idempotent: a second call changes nothing and keeps one pushurl line', { timeout: 60_000 }, async () => {
  const w = world();
  try {
    await guardWorktreePush(runner, w.wt);
    const second = await guardWorktreePush(runner, w.wt);
    assert.equal(second.ok && second.already, true);
    assert.equal(git(w.wt, 'config', '--worktree', '--get-all', 'remote.origin.pushurl').out.split('\n').length, 1);
  } finally {
    w.done();
  }
});

test('M1: the REAL push target is read from the shared config, never the disabled one', { timeout: 60_000 }, async () => {
  const w = world();
  try {
    await guardWorktreePush(runner, w.wt);
    assert.equal(await realPushTarget(runner, w.wt), fwd(w.origin));
    // a person's own shared pushurl (an SSH push address) is the real target when there is one
    ok(w.main, 'config', 'remote.origin.pushurl', fwd(join(w.root, 'elsewhere.git')));
    assert.equal(await realPushTarget(runner, w.wt), fwd(join(w.root, 'elsewhere.git')));
  } finally {
    w.done();
  }
});

test('M1: fetching from the guarded worktree still works (only the push is disabled)', { timeout: 60_000 }, async () => {
  const w = world();
  try {
    await guardWorktreePush(runner, w.wt);
    assert.equal(git(w.wt, 'fetch', 'origin').code, 0);
  } finally {
    w.done();
  }
});

test('M1: a remote that does not exist is refused, not invented', { timeout: 60_000 }, async () => {
  const w = world();
  try {
    const g = await guardWorktreePush(runner, w.wt, 'nope');
    assert.equal(g.ok, false);
    const read = git(w.wt, 'config', '--worktree', '--get', 'remote.nope.pushurl');
    assert.ok(read.code !== 0 && read.out === '', 'no pushurl was written for it');
  } finally {
    w.done();
  }
});
