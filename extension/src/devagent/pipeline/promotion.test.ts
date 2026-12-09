// Promotion and the ad-hoc start. REAL git with a bare origin and a teammate clone. Proved: the person's uncommitted work (tracked
// changes staged and not, a binary file, new files) moves into the new worktree and the regular checkout is not touched; a patch that does
// not apply, or a new file that collides, is a stop that names the files and changes nothing anywhere; a secret-named file stays put;
// nothing is cleared from the person's folder without a yes, and then only the moved files; an ad-hoc start fast-forwards its checkout and
// stops on a diverged branch (no merge, no rebase, no stash, no reset).

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { PipelineGit, pipelineGitRefusal } from './gitOps.js';
import { clearTransferred, conflictFiles, freshenCheckout, transferChanges } from './promotion.js';
import { ensureWorktree } from './worktree.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';

const BRANCH = 'feature/ABC-200-promoted';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.replace(/\s+$/, '');
}

const ident = (dir: string): void => {
  for (const [k, v] of [['user.email', 'dev@example.invalid'], ['user.name', 'Dev'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']] as const) git(dir, 'config', k, v);
};

interface World {
  root: string;
  main: string;
  origin: string;
  mate: string;
  git: PipelineGit;
  done: () => void;
}

function makeWorld(): World {
  const p = cloneWorld('jobs-promo-', 'promo', (root) => {
    const main = join(root, 'widget-app');
    const origin = join(root, 'origin.git');
    const mate = join(root, 'mate');
    mkdirSync(main);
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(main, 'init', '-q', '-b', 'main');
    ident(main);
    writeFileSync(join(main, 'README.md'), 'widget-app\n');
    writeFileSync(join(main, 'a.txt'), 'a1\na2\na3\n');
    writeFileSync(join(main, 'b.txt'), 'b1\n');
    writeFileSync(join(main, 'logo.bin'), Buffer.from([0, 1, 2, 3, 255, 254, 0, 9]));
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'ABC-1 initial');
    git(main, 'remote', 'add', 'origin', origin.replace(/\\/g, '/'));
    git(main, 'push', '-q', '-u', 'origin', 'main');
    git(main, 'remote', 'set-head', 'origin', 'main');
    git(root, 'clone', '-q', '-c', 'core.autocrlf=false', origin, mate);
    ident(mate);
    return { root, main, origin, mate };
  });
  return { ...p, git: new PipelineGit(new NodeCommandRunner(), p.main), done: () => rmSync(p.root, { recursive: true, force: true }) };
}

const runner = new NodeCommandRunner();
const gitFor = (p: string): PipelineGit => new PipelineGit(runner, p);

async function newWorktree(w: World): Promise<{ path: string; git: PipelineGit }> {
  const r = await ensureWorktree({ originGit: w.git, gitFor, repoRoot: w.main, branchName: async () => BRANCH, trace: () => undefined });
  assert.equal(r.ok, true, JSON.stringify(r));
  if (!r.ok) throw new Error('no worktree');
  return { path: r.path, git: r.git as PipelineGit };
}

/** The person's ad-hoc work: on their own branch, staged and unstaged edits, a binary change, a new file, a new secret-named file. */
function adhocWork(w: World): void {
  git(w.main, 'switch', '-q', '-c', 'my-own-work');
  writeFileSync(join(w.main, 'a.txt'), 'a1\nCHANGED\na3\n');
  git(w.main, 'add', 'a.txt'); // staged
  writeFileSync(join(w.main, 'b.txt'), 'b1\nb2\n'); // unstaged
  writeFileSync(join(w.main, 'logo.bin'), Buffer.from([9, 9, 9, 0, 1, 255]));
  mkdirSync(join(w.main, 'src'), { recursive: true });
  writeFileSync(join(w.main, 'src', 'new.ts'), 'export const n = 1;\n');
  writeFileSync(join(w.main, '.env.local'), 'TOKEN=abc\n');
}

const status = (dir: string): string[] => git(dir, 'status', '--porcelain', '-uall').split(/\r?\n/).filter(Boolean).sort();

test('the allow-list for clearing: exactly `restore --source=HEAD --staged --worktree -- <literal paths>`; no globs, no pathspec magic, no other restore, no checkout, no reset', () => {
  assert.equal(pipelineGitRefusal(['restore', '--source=HEAD', '--staged', '--worktree', '--', 'a.txt', 'src/b.ts']), undefined);
  for (const args of [
    ['restore', 'a.txt'],
    ['restore', '--source=HEAD', '--staged', '--worktree', '--'],
    ['restore', '--source=HEAD', '--staged', '--worktree', '--', '*.ts'],
    ['restore', '--source=HEAD', '--staged', '--worktree', '--', ':(top)a.txt'],
    ['restore', '--source=HEAD', '--staged', '--worktree', '--', '--force'],
    ['restore', '--source=HEAD', '--staged', '--worktree', '.'],
    ['restore', '--source=origin/main', '--staged', '--worktree', '--', 'a.txt'],
    ['restore', '--staged', '--worktree', '--source=HEAD', '--', 'a.txt'],
    ['checkout', '--', 'a.txt'],
    ['reset', '--hard'],
    ['stash'],
    ['clean', '-fd'],
  ]) assert.match(pipelineGitRefusal(args) ?? '', /allow-list/, `must be refused: git ${args.join(' ')}`);
});

test('conflictFiles reads the paths git names when an apply is refused', () => {
  assert.deepEqual(conflictFiles('error: patch failed: a.txt:2\nerror: a.txt: patch does not apply\nerror: src/x.ts: patch does not apply\n'), ['a.txt', 'src/x.ts']);
  assert.deepEqual(conflictFiles('nothing recognisable'), []);
});

test('the person\'s uncommitted work moves into the new worktree (staged, unstaged, binary, new files); their folder is not touched; a secret-named file stays put', async () => {
  const w = makeWorld();
  try {
    adhocWork(w);
    const before = status(w.main);
    // The default branch moved meanwhile: the worktree is cut from the fresh origin/main.
    writeFileSync(join(w.mate, 'upstream.txt'), 'u\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-2 upstream');
    git(w.mate, 'push', '-q', 'origin', 'main');
    const wt = await newWorktree(w);
    const traces: string[] = [];
    const r = await transferChanges({ from: w.git, fromRoot: w.main, to: wt.git, toRoot: wt.path, trace: (l) => traces.push(l) });
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.deepEqual(r.moved.tracked.sort(), ['a.txt', 'b.txt', 'logo.bin']);
    assert.deepEqual(r.moved.untracked, ['src/new.ts']);
    assert.deepEqual(r.moved.leftBehind, ['.env.local']);
    assert.equal(readFileSync(join(wt.path, 'a.txt'), 'utf8'), 'a1\nCHANGED\na3\n');
    assert.equal(readFileSync(join(wt.path, 'b.txt'), 'utf8'), 'b1\nb2\n');
    assert.deepEqual([...readFileSync(join(wt.path, 'logo.bin'))], [9, 9, 9, 0, 1, 255], 'a binary change moves byte for byte');
    assert.equal(readFileSync(join(wt.path, 'src', 'new.ts'), 'utf8'), 'export const n = 1;\n');
    assert.ok(existsSync(join(wt.path, 'upstream.txt')), 'on top of the fresh default branch');
    assert.ok(!existsSync(join(wt.path, '.env.local')), 'a secret-named file is not copied');
    assert.deepEqual(status(w.main), before, 'the regular checkout is exactly as it was');
    assert.equal(git(w.main, 'branch', '--show-current'), 'my-own-work');
    assert.ok(traces.some((l) => /moved 3 changed and 1 new file\(s\).*left 1 secret-named file/.test(l)));
  } finally {
    w.done();
  }
});

test('a patch that does not apply on the fresh default branch is a stop that names the files and changes nothing in either folder', async () => {
  const w = makeWorld();
  try {
    adhocWork(w);
    // The teammate changes the same line of a.txt on main.
    writeFileSync(join(w.mate, 'a.txt'), 'a1\nTHEIRS\na3\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-2 theirs');
    git(w.mate, 'push', '-q', 'origin', 'main');
    const wt = await newWorktree(w);
    const before = status(w.main);
    const r = await transferChanges({ from: w.git, fromRoot: w.main, to: wt.git, toRoot: wt.path, trace: () => undefined });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.deepEqual(r.files, ['a.txt']);
    assert.match(r.reason, /does not apply cleanly \(a\.txt\).*Nothing was changed in your folder or in the worktree, and nothing was stashed, merged or discarded/);
    assert.deepEqual(status(w.main), before);
    assert.deepEqual(status(wt.path), [], 'the worktree stays clean: nothing half-applied');
    assert.ok(!existsSync(join(wt.path, 'src', 'new.ts')), 'no new file was copied either');
  } finally {
    w.done();
  }
});

test('a new file that already exists in the fresh default branch stops the move before anything is copied', async () => {
  const w = makeWorld();
  try {
    adhocWork(w);
    mkdirSync(join(w.mate, 'src'), { recursive: true });
    writeFileSync(join(w.mate, 'src', 'new.ts'), 'export const theirs = 1;\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-2 same name');
    git(w.mate, 'push', '-q', 'origin', 'main');
    const wt = await newWorktree(w);
    const r = await transferChanges({ from: w.git, fromRoot: w.main, to: wt.git, toRoot: wt.path, trace: () => undefined });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.deepEqual(r.files, ['src/new.ts']);
    assert.deepEqual(status(wt.path), []);
    assert.equal(readFileSync(join(wt.path, 'a.txt'), 'utf8'), 'a1\na2\na3\n', 'the tracked patch was not applied either');
  } finally {
    w.done();
  }
});

test('nothing uncommitted is a move of nothing: ok, flagged, and no question to ask', async () => {
  const w = makeWorld();
  try {
    const wt = await newWorktree(w);
    const r = await transferChanges({ from: w.git, fromRoot: w.main, to: wt.git, toRoot: wt.path, trace: () => undefined });
    assert.equal(r.ok && r.nothing, true);
    const asked: string[] = [];
    const c = await clearTransferred({ from: w.git, fromRoot: w.main, moved: { tracked: [], untracked: [], leftBehind: [] }, ask: async (t) => (asked.push(t), true), trace: () => undefined });
    assert.equal(c.kind, 'nothing');
    assert.deepEqual(asked, []);
  } finally {
    w.done();
  }
});

test('clearing asks first; without a yes nothing is discarded; with a yes ONLY the moved files are restored or deleted, and other work in the folder survives', async () => {
  const w = makeWorld();
  try {
    adhocWork(w);
    const wt = await newWorktree(w);
    const r = await transferChanges({ from: w.git, fromRoot: w.main, to: wt.git, toRoot: wt.path, trace: () => undefined });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    // Something the move did not cover appears afterwards.
    writeFileSync(join(w.main, 'later.txt'), 'written after the move\n');
    const before = status(w.main);
    const asked: { title: string; detail: string }[] = [];
    const no = await clearTransferred({ from: w.git, fromRoot: w.main, moved: r.moved, ask: async (title, detail) => (asked.push({ title, detail }), false), trace: () => undefined });
    assert.equal(no.kind, 'kept');
    assert.deepEqual(status(w.main), before, 'a no discards nothing');
    assert.match(asked[0]!.title, /clear 4 files from your folder\?/);
    assert.match(asked[0]!.detail, /a\.txt[\s\S]*src\/new\.ts/);
    const traces: string[] = [];
    const yes = await clearTransferred({ from: w.git, fromRoot: w.main, moved: r.moved, ask: async () => true, trace: (l) => traces.push(l) });
    assert.equal(yes.kind, 'cleared');
    assert.equal(readFileSync(join(w.main, 'a.txt'), 'utf8'), 'a1\na2\na3\n', 'staged edit restored to HEAD');
    assert.equal(readFileSync(join(w.main, 'b.txt'), 'utf8'), 'b1\n');
    assert.deepEqual([...readFileSync(join(w.main, 'logo.bin'))], [0, 1, 2, 3, 255, 254, 0, 9]);
    assert.ok(!existsSync(join(w.main, 'src', 'new.ts')));
    assert.deepEqual(status(w.main), ['?? .env.local', '?? later.txt'], 'the secret-named file and the later work are untouched');
    assert.ok(traces.some((l) => /cleared 4 file\(s\) from your folder \(you said yes\)/.test(l)));
  } finally {
    w.done();
  }
});

// ---- W4: an ad-hoc start

test('W4: an ad-hoc start fast-forwards the regular checkout when its branch has an upstream', async () => {
  const w = makeWorld();
  try {
    writeFileSync(join(w.mate, 'new.txt'), 'n\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-2 more');
    git(w.mate, 'push', '-q', 'origin', 'main');
    const traces: string[] = [];
    const r = await freshenCheckout(w.git, (l) => traces.push(l));
    assert.deepEqual(r, { ok: true, how: 'pulled' });
    assert.ok(existsSync(join(w.main, 'new.txt')));
    assert.ok(traces.some((l) => /main is up to date \(git pull --ff-only\)/.test(l)));
  } finally {
    w.done();
  }
});

test('W4: a branch with no upstream, or a detached HEAD, is left alone', async () => {
  const w = makeWorld();
  try {
    git(w.main, 'switch', '-q', '-c', 'local-only');
    assert.deepEqual(await freshenCheckout(w.git, () => undefined), { ok: true, how: 'no-upstream' });
    git(w.main, 'checkout', '-q', '--detach');
    assert.deepEqual(await freshenCheckout(w.git, () => undefined), { ok: true, how: 'detached' });
  } finally {
    w.done();
  }
});

test('W4: no network is a warning and the start goes on from local', async () => {
  const w = makeWorld();
  try {
    git(w.main, 'remote', 'set-url', 'origin', join(w.root, 'gone.git').replace(/\\/g, '/'));
    const traces: string[] = [];
    const r = await freshenCheckout(w.git, (l) => traces.push(l));
    assert.deepEqual(r, { ok: true, how: 'offline' });
    assert.ok(traces.some((l) => /warning: could not reach origin/.test(l)));
  } finally {
    w.done();
  }
});

test('W4: a branch that cannot fast-forward is a stop that names the files; nothing is merged, rebased, stashed or reset', async () => {
  const w = makeWorld();
  try {
    writeFileSync(join(w.main, 'local.txt'), 'l\n');
    git(w.main, 'add', '-A');
    git(w.main, 'commit', '-q', '-m', 'ABC-3 local');
    writeFileSync(join(w.mate, 'remote.txt'), 'r\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-2 remote');
    git(w.mate, 'push', '-q', 'origin', 'main');
    const head = git(w.main, 'rev-parse', 'HEAD');
    const r = await freshenCheckout(w.git, () => undefined);
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.deepEqual(r.files.sort(), ['local.txt', 'remote.txt']);
    assert.match(r.reason, /have diverged.*local\.txt, remote\.txt.*never merges, rebases, stashes, resets or forces/);
    assert.equal(git(w.main, 'rev-parse', 'HEAD'), head);
    assert.deepEqual(status(w.main), []);
  } finally {
    w.done();
  }
});
