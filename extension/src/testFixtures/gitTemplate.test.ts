// cloneWorld (gitTemplate.ts): a git fixture built once per process, copied per test. Isolation is the whole point: a copy must never see, change or
// push into another copy or the template, and its absolute paths (remote URL) must point inside the copy.
import '../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { cloneWorld } from './gitTemplate.js';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

let builds = 0;
const world = () =>
  cloneWorld('jobs-gtpl-', 'gtpl-test', (root) => {
    builds++;
    const dir = join(root, 'work');
    const origin = join(root, 'origin.git');
    mkdirSync(dir);
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(dir, 'init', '-q', '-b', 'main');
    for (const [k, v] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false']] as const) git(dir, 'config', k, v);
    writeFileSync(join(dir, 'README.md'), 'hello\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'initial');
    git(dir, 'remote', 'add', 'origin', origin.replace(/\\/g, '/'));
    git(dir, 'push', '-q', 'origin', 'main');
    return { root, dir, origin, nested: { list: [join(root, 'work', 'README.md')] }, tag: 'not a path' };
  });

test('the fixture is built once and every copy has its own folder, with its paths moved into the copy', () => {
  const a = world();
  const b = world();
  try {
    assert.equal(builds, 1, 'built once per process');
    assert.notEqual(a.root, b.root);
    assert.ok(a.dir.startsWith(a.root) && a.origin.startsWith(a.root) && a.nested.list[0]!.startsWith(a.root), 'paths moved into the copy');
    assert.equal(a.tag, 'not a path');
    const url = git(a.dir, 'remote', 'get-url', 'origin').replace(/\//g, '\\').toLowerCase();
    assert.ok(url.includes(a.root.replace(/\//g, '\\').toLowerCase()) || git(a.dir, 'remote', 'get-url', 'origin').includes(a.root.replace(/\\/g, '/')), `remote ${url} points into its own copy ${a.root}`);
  } finally {
    rmSync(a.root, { recursive: true, force: true });
    rmSync(b.root, { recursive: true, force: true });
  }
});

test('a push or commit in one copy changes nothing in another copy or in the next one', () => {
  const a = world();
  const b = world();
  try {
    writeFileSync(join(a.dir, 'new.txt'), 'only in a\n');
    git(a.dir, 'add', '-A');
    git(a.dir, 'commit', '-q', '-m', 'in a');
    git(a.dir, 'push', '-q', 'origin', 'main');
    assert.equal(git(a.origin, 'log', '-1', '--format=%s', 'main'), 'in a', 'a pushed into its own origin');
    assert.equal(git(b.origin, 'log', '-1', '--format=%s', 'main'), 'initial', "b's origin is untouched");
    assert.equal(git(b.dir, 'log', '-1', '--format=%s'), 'initial');
    assert.equal(existsSync(join(b.dir, 'new.txt')), false);
    const c = world();
    try {
      assert.equal(git(c.origin, 'log', '-1', '--format=%s', 'main'), 'initial', 'a later copy starts from the template, not from a');
      assert.equal(git(c.dir, 'status', '--porcelain'), '');
      git(c.dir, 'fetch', '-q', 'origin');
      assert.equal(git(c.dir, 'rev-parse', 'origin/main'), git(c.dir, 'rev-parse', 'HEAD'));
    } finally {
      rmSync(c.root, { recursive: true, force: true });
    }
  } finally {
    rmSync(a.root, { recursive: true, force: true });
    rmSync(b.root, { recursive: true, force: true });
  }
});

test('a description that holds a function or a class instance is refused (it would still point at the template)', () => {
  assert.throws(() => cloneWorld('jobs-gtpl-', 'gtpl-fn', (root) => ({ root, done: () => undefined })), /holds a function/);
  assert.throws(() => cloneWorld('jobs-gtpl-', 'gtpl-cls', (root) => ({ root, when: new Date(0) })), /class instance/);
});

test('a clone made from a backslash path (git stores it with doubled backslashes) pushes into its own copy, not the template', () => {
  const w = () =>
    cloneWorld('jobs-gtpl-', 'gtpl-mate', (root) => {
      const origin = join(root, 'origin.git');
      const mate = join(root, 'mate');
      git(root, 'init', '-q', '--bare', '-b', 'main', origin);
      git(root, 'clone', '-q', origin, mate);
      return { root, origin, mate };
    });
  const a = w();
  const b = w();
  try {
    for (const c of [a, b]) for (const [k, v] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false']] as const) git(c.mate, 'config', k, v);
    writeFileSync(join(a.mate, 'x.txt'), 'x\n');
    git(a.mate, 'add', '-A');
    git(a.mate, 'commit', '-q', '-m', 'in a');
    git(a.mate, 'push', '-q', 'origin', 'HEAD:main');
    assert.equal(git(a.origin, 'log', '-1', '--format=%s', 'main'), 'in a', 'the push landed in a own origin');
    assert.equal(git(b.origin, 'branch', '--list', 'main'), '', "b's origin has no main: nothing leaked into it");
  } finally {
    rmSync(a.root, { recursive: true, force: true });
    rmSync(b.root, { recursive: true, force: true });
  }
});
