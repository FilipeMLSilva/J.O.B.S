// Every run in its own git worktree. REAL git in temp repositories with a bare origin and a second clone that plays a teammate.
// What is proved: the strict allow-list shapes (both ways), a new worktree is cut from the FRESH origin/<default> while the person's own
// checkout stays on its branch and stays dirty, a resume reuses the recorded worktree and fast-forwards it, a diverged branch is a
// "Needs you" stop that names the files and changes nothing, no network is a warning, the install runs in a NEW worktree only (and a
// failure takes the empty worktree away), and cleanup refuses every unsafe case.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { PipelineGit, pipelineGitRefusal, type WtGit } from './gitOps.js';
import { branchSlug, cleanupWorktree, ensureWorktree, worktreePathFor } from './worktree.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';

const BRANCH = 'feature/ABC-123-add-a-check';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function identity(dir: string): void {
  git(dir, 'config', 'user.email', 'dev@example.invalid');
  git(dir, 'config', 'user.name', 'Dev');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
}

interface World {
  root: string;
  /** The person's regular checkout (`widget-app`), on main. */
  main: string;
  origin: string;
  /** A teammate's clone. */
  mate: string;
  git: PipelineGit;
  done: () => void;
}

function makeWorld(opts: { origin?: boolean } = {}): World {
  const p = cloneWorld('jobs-wt-', `wt:${JSON.stringify(opts)}`, (root) => {
    const main = join(root, 'widget-app');
    const origin = join(root, 'origin.git');
    const mate = join(root, 'mate');
    mkdirSync(main);
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(main, 'init', '-q', '-b', 'main');
    identity(main);
    writeFileSync(join(main, 'README.md'), 'widget-app\n');
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'ABC-1 initial');
    if (opts.origin !== false) {
      git(main, 'remote', 'add', 'origin', origin.replace(/\\/g, '/'));
      git(main, 'push', '-q', 'origin', 'main');
      git(main, 'remote', 'set-head', 'origin', 'main');
      git(root, 'clone', '-q', '-c', 'core.autocrlf=false', origin, mate);
      identity(mate);
    }
    return { root, main, origin, mate };
  });
  return { ...p, git: new PipelineGit(new NodeCommandRunner(), p.main), done: () => rmSync(p.root, { recursive: true, force: true }) };
}

const runner = new NodeCommandRunner();
const gitFor = (path: string): PipelineGit => new PipelineGit(runner, path);

function ensure(w: World, extra: Partial<Parameters<typeof ensureWorktree>[0]> = {}) {
  const traces: string[] = [];
  const run = () =>
    ensureWorktree({ originGit: w.git, gitFor, repoRoot: w.main, branchName: async () => BRANCH, trace: (l) => traces.push(l), ...extra });
  return { run, traces };
}

// ---- the allow-list

test('the allow-list: exactly the worktree, fetch, upstream and patch shapes; never a force, a reset, a merge or a stray option', () => {
  for (const args of [
    ['fetch', 'origin'],
    ['fetch', 'origin', 'feature/ABC-1-x'],
    ['worktree', 'add', '/tmp/wt/feature-ABC-1-x', '-b', 'feature/ABC-1-x', 'origin/main'],
    ['worktree', 'add', 'C:/work/widget-app-worktrees/x', 'feature/ABC-1-x'],
    ['worktree', 'list', '--porcelain'],
    ['worktree', 'remove', '/tmp/wt/feature-ABC-1-x'],
    ['worktree', 'prune'],
    ['rev-parse', '--abbrev-ref', '@{upstream}'],
    ['diff', '--name-only', 'HEAD', '@{upstream}'],
    ['rev-parse', '--verify', '--quiet', 'HEAD'],
    ['diff', '--binary', 'HEAD'],
    ['apply', '--check', '--binary', '/tmp/p.patch'],
    ['apply', '--binary', '/tmp/p.patch'],
  ]) {
    assert.equal(pipelineGitRefusal(args), undefined, `must be allowed: git ${args.join(' ')}`);
  }
  for (const args of [
    ['fetch'],
    ['fetch', '--all'],
    ['fetch', 'upstream'],
    ['fetch', 'origin', '--prune'],
    ['worktree', 'add', '--force', '/tmp/wt', 'feature/x'],
    ['worktree', 'add', '-f', '/tmp/wt', '-b', 'feature/x', 'origin/main'],
    ['worktree', 'add', '/tmp/wt', '-b', 'feature/x', 'origin/main', '--force'],
    ['worktree', 'add', '--detach', '/tmp/wt', 'main'],
    ['worktree', 'add', '/tmp/wt'],
    ['worktree', 'add', '/tmp/wt', '-b', '--orphan', 'origin/main'],
    ['worktree', 'add', '/tmp/wt', '-B', 'feature/x', 'origin/main'],
    ['worktree', 'remove', '--force', '/tmp/wt'],
    ['worktree', 'remove', '/tmp/wt', '--force'],
    ['worktree', 'remove', '-f', '/tmp/wt'],
    ['worktree', 'remove'],
    ['worktree', 'prune', '--expire=now'],
    ['worktree', 'move', '/a', '/b'],
    ['worktree', 'lock', '/a'],
    ['worktree', 'list'],
    ['apply', '--3way', '/tmp/p.patch'],
    ['apply', '--reject', '/tmp/p.patch'],
    ['apply', '/tmp/p.patch'],
    ['apply', '--binary', '--force', '/tmp/p.patch'],
    ['apply', '--binary', '-p0'],
    ['diff', '--binary', 'HEAD', '--', 'x'],
    ['diff', '--binary'],
    ['merge', 'origin/main'],
    ['rebase', 'origin/main'],
    ['stash'],
    ['reset', '--hard', 'origin/main'],
    ['checkout', 'main'],
    ['pull', '--rebase'],
  ]) {
    assert.match(pipelineGitRefusal(args) ?? '', /allow-list/, `must be refused: git ${args.join(' ')}`);
  }
});

test('where a worktree goes: next to the repo by default, under jobs.pipeline.worktreeRoot when set; one folder name per branch', () => {
  assert.equal(branchSlug('feature/ABC-123-add-a-check'), 'feature-ABC-123-add-a-check');
  assert.equal(branchSlug('../../x y'), 'x-y');
  const def = worktreePathFor('/work/widget-app', 'feature/ABC-1-x').replace(/\\/g, '/');
  assert.ok(def.endsWith('/work/widget-app-worktrees/feature-ABC-1-x'), def);
  const set = worktreePathFor('/work/widget-app', 'feature/ABC-1-x', '/fast/wt').replace(/\\/g, '/');
  assert.ok(set.endsWith('/fast/wt/widget-app/feature-ABC-1-x'), set);
});

// ---- create

test('a new run: fetch, then a worktree cut from the FRESH origin/main; the person\'s checkout keeps its branch and its uncommitted work', async () => {
  const w = makeWorld();
  try {
    // The person is on their own branch with uncommitted work; a teammate lands a commit on main.
    const mainBefore = git(w.main, 'rev-parse', 'main');
    git(w.main, 'switch', '-q', '-c', 'my-own-work');
    writeFileSync(join(w.main, 'wip.txt'), 'half done\n');
    writeFileSync(join(w.main, 'README.md'), 'edited\n');
    writeFileSync(join(w.mate, 'upstream.txt'), 'new\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-2 upstream change');
    git(w.mate, 'push', '-q', 'origin', 'main');

    const t = ensure(w);
    const r = await t.run();
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.how, 'created');
    assert.equal(r.path.replace(/\\/g, '/'), `${w.root.replace(/\\/g, '/')}/widget-app-worktrees/feature-ABC-123-add-a-check`);
    assert.equal(git(r.path, 'branch', '--show-current'), BRANCH);
    assert.ok(existsSync(join(r.path, 'upstream.txt')), 'cut from the fresh origin/main, which the teammate just moved');
    assert.ok(!existsSync(join(r.path, 'wip.txt')), 'the person\'s uncommitted work is not in the worktree');
    // The person's folder is exactly as they left it.
    assert.equal(git(w.main, 'branch', '--show-current'), 'my-own-work');
    assert.deepEqual(git(w.main, 'status', '--porcelain').split(/\r?\n/).sort(), ['?? wip.txt', 'M README.md']);
    assert.equal(git(w.main, 'rev-parse', 'main'), mainBefore, 'local main is not moved');
    assert.ok(t.traces.some((l) => /fetched origin/.test(l)));
  } finally {
    w.done();
  }
});

test('the branch exists only on the remote (a teammate pushed it): the worktree is cut from that branch', async () => {
  const w = makeWorld();
  try {
    git(w.mate, 'switch', '-q', '-c', BRANCH);
    writeFileSync(join(w.mate, 'theirs.txt'), 'x\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-123 their start');
    git(w.mate, 'push', '-q', 'origin', BRANCH);
    const r = await ensure(w).run();
    assert.equal(r.ok, true, JSON.stringify(r));
    if (r.ok) assert.ok(existsSync(join(r.path, 'theirs.txt')));
  } finally {
    w.done();
  }
});

test('the branch is checked out in the person\'s own folder: a clear refusal, and the folder is not switched', async () => {
  const w = makeWorld();
  try {
    git(w.main, 'switch', '-q', '-c', BRANCH);
    const r = await ensure(w).run();
    assert.equal(r.ok, false);
    assert.match(r.ok ? '' : r.reason, /checked out in your own folder.*does not switch your folder/);
    assert.equal(git(w.main, 'branch', '--show-current'), BRANCH);
  } finally {
    w.done();
  }
});

test('a default or protected branch name from the pattern is refused before anything is made', async () => {
  const w = makeWorld();
  try {
    for (const name of ['main', 'release/1.0']) {
      const r = await ensure(w, { branchName: async () => name }).run();
      assert.equal(r.ok, false, name);
      assert.match(r.ok ? '' : r.reason, /default or a protected branch/);
    }
    assert.ok(!existsSync(join(w.root, 'widget-app-worktrees')));
  } finally {
    w.done();
  }
});

// ---- resume

test('a resume reuses the recorded worktree and fast-forwards it when the branch has its own upstream', async () => {
  const w = makeWorld();
  try {
    const first = await ensure(w).run();
    assert.equal(first.ok, true);
    if (!first.ok) return;
    writeFileSync(join(first.path, 'a.txt'), 'a\n');
    git(first.path, 'add', '-A');
    git(first.path, 'commit', '-q', '-m', 'ABC-123 a');
    git(first.path, 'push', '-q', '-u', 'origin', BRANCH);
    // A teammate adds a commit to the pushed branch.
    git(w.mate, 'fetch', '-q', 'origin');
    git(w.mate, 'switch', '-q', BRANCH);
    writeFileSync(join(w.mate, 'b.txt'), 'b\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-123 b');
    git(w.mate, 'push', '-q', 'origin', BRANCH);

    const t = ensure(w, { recorded: { branch: BRANCH, path: first.path } });
    const again = await t.run();
    assert.equal(again.ok, true, JSON.stringify(again));
    if (!again.ok) return;
    assert.equal(again.how, 'reused');
    assert.equal(again.path, first.path);
    assert.ok(existsSync(join(first.path, 'b.txt')), 'pull --ff-only brought the teammate\'s commit in');
    assert.ok(t.traces.some((l) => /is up to date.*pull --ff-only/.test(l)));
  } finally {
    w.done();
  }
});

test('a diverged branch is a "Needs you" stop that names the files and changes nothing: no merge, rebase, reset or force', async () => {
  const w = makeWorld();
  try {
    const first = await ensure(w).run();
    assert.equal(first.ok, true);
    if (!first.ok) return;
    writeFileSync(join(first.path, 'a.txt'), 'a\n');
    git(first.path, 'add', '-A');
    git(first.path, 'commit', '-q', '-m', 'ABC-123 a');
    git(first.path, 'push', '-q', '-u', 'origin', BRANCH);
    // Local gets one more commit; the remote gets a different one.
    writeFileSync(join(first.path, 'local-only.txt'), 'l\n');
    git(first.path, 'add', '-A');
    git(first.path, 'commit', '-q', '-m', 'ABC-123 local');
    git(w.mate, 'fetch', '-q', 'origin');
    git(w.mate, 'switch', '-q', BRANCH);
    writeFileSync(join(w.mate, 'remote-only.txt'), 'r\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-123 remote');
    git(w.mate, 'push', '-q', 'origin', BRANCH);
    const headBefore = git(first.path, 'rev-parse', 'HEAD');

    const r = await ensure(w, { recorded: { branch: BRANCH, path: first.path } }).run();
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.deepEqual(r.needsYou?.files.sort(), ['local-only.txt', 'remote-only.txt']);
    assert.match(r.reason, /diverged.*local-only\.txt, remote-only\.txt.*never merges, rebases, stashes, resets or forces/);
    assert.equal(git(first.path, 'rev-parse', 'HEAD'), headBefore, 'nothing moved');
    assert.equal(git(first.path, 'status', '--porcelain'), '');
  } finally {
    w.done();
  }
});

test('J5-9: a pull refused for another reason than divergence (an uncommitted edit the incoming commit touches) is a warning, and the edit stays', async () => {
  const w = makeWorld();
  try {
    const first = await ensure(w).run();
    assert.ok(first.ok);
    if (!first.ok) return;
    writeFileSync(join(first.path, 'a.txt'), 'a\n');
    git(first.path, 'add', '-A');
    git(first.path, 'commit', '-q', '-m', 'ABC-123 a');
    git(first.path, 'push', '-q', '-u', 'origin', BRANCH);
    git(w.mate, 'fetch', '-q', 'origin');
    git(w.mate, 'switch', '-q', BRANCH);
    writeFileSync(join(w.mate, 'a.txt'), 'theirs\n');
    git(w.mate, 'commit', '-q', '-am', 'ABC-123 b');
    git(w.mate, 'push', '-q', 'origin', BRANCH);
    writeFileSync(join(first.path, 'a.txt'), 'mine, not committed\n');
    const t = ensure(w, { recorded: { branch: BRANCH, path: first.path } });
    const r = await t.run();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(t.traces.some((l) => /not brought up to date.*continuing from local/s.test(l)), t.traces.join('\n'));
    assert.equal(git(first.path, 'status', '--porcelain'), 'M a.txt');
  } finally {
    w.done();
  }
});

// ---- offline and no origin

test('no network: a warning, and the run carries on from the local default branch', async () => {
  const w = makeWorld();
  try {
    git(w.main, 'remote', 'set-url', 'origin', join(w.root, 'does-not-exist.git').replace(/\\/g, '/'));
    const t = ensure(w);
    const r = await t.run();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(t.traces.some((l) => /setup warning: git fetch origin failed.*continuing from local/.test(l)), t.traces.join('\n'));
    if (r.ok) assert.equal(r.offline, true);
  } finally {
    w.done();
  }
});

test('a repo with no origin at all works from local, with a plain trace line and no warning', async () => {
  const w = makeWorld({ origin: false });
  try {
    const t = ensure(w);
    const r = await t.run();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.ok(t.traces.some((l) => /no origin remote; working from local/.test(l)));
    assert.ok(!t.traces.some((l) => /warning/.test(l)));
  } finally {
    w.done();
  }
});

// ---- install

test('W3: the install runs in a NEW worktree only; a resume does not run it again', async () => {
  const w = makeWorld();
  try {
    const installs: string[] = [];
    const install = async (path: string) => {
      installs.push(path);
      return { ok: true as const, ran: 'npm ci' };
    };
    const first = await ensure(w, { install }).run();
    assert.equal(first.ok, true);
    if (!first.ok) return;
    const again = await ensure(w, { install, recorded: { branch: BRANCH, path: first.path } }).run();
    assert.equal(again.ok && again.how, 'reused');
    assert.deepEqual(installs, [first.path]);
  } finally {
    w.done();
  }
});

test('A reused worktree with a package.json and no node_modules is installed; with node_modules it is not; a failing install stops and keeps the worktree', async () => {
  const w = makeWorld();
  try {
    const installs: string[] = [];
    let ok = true;
    const install = async (path: string) => (installs.push(path), ok ? { ok: true as const, ran: 'yarn install' } : { ok: false as const, reason: 'The install command `yarn install` exited with code 1.' });
    const first = await ensure(w).run();
    assert.ok(first.ok);
    if (!first.ok) return;
    writeFileSync(join(first.path, 'package.json'), '{}\n');
    const again = await ensure(w, { install, recorded: { branch: BRANCH, path: first.path } }).run();
    assert.equal(again.ok && again.how, 'reused');
    assert.equal(installs.length, 1, 'a worktree adopted with no install gets one');
    assert.ok(installs[0]!.endsWith('feature-ABC-123-add-a-check'));
    mkdirSync(join(first.path, 'node_modules'));
    await ensure(w, { install, recorded: { branch: BRANCH, path: first.path } }).run();
    assert.equal(installs.length, 1, 'installed already: not again');
    rmSync(join(first.path, 'node_modules'), { recursive: true });
    ok = false;
    // J5-10: a failing install is a warning and the run goes on
    const failed = await ensure(w, { install, recorded: { branch: BRANCH, path: first.path } }).run();
    assert.equal(failed.ok && failed.how, 'reused');
    assert.equal(installs.length, 2);
    assert.ok(existsSync(join(first.path, 'package.json')), 'the worktree is kept');
    // Yarn Plug'n'Play: installed with no node_modules
    writeFileSync(join(first.path, '.pnp.cjs'), '\n');
    await ensure(w, { install, recorded: { branch: BRANCH, path: first.path } }).run();
    assert.equal(installs.length, 2);
  } finally {
    w.done();
  }
});

test('J5-10: a failing install in a new worktree keeps it and goes on; a half filled node_modules is installed again; a stop still stops', async () => {
  const w = makeWorld();
  try {
    let installs = 0;
    const half = async (path: string) => {
      installs++;
      writeFileSync(join(path, 'package.json'), '{}\n');
      mkdirSync(join(path, 'node_modules'), { recursive: true });
      return { ok: false as const, reason: 'The install command `npm ci` exited with code 1.' };
    };
    const t = ensure(w, { install: half });
    const r = await t.run();
    assert.equal(r.ok && r.how, 'created');
    if (!r.ok) return;
    assert.ok(existsSync(r.path));
    assert.ok(t.traces.some((l) => /setup warning: The install command/.test(l)));
    await ensure(w, { install: half, recorded: { branch: BRANCH, path: r.path } }).run();
    assert.equal(installs, 2, 'installed again');
    const stopped = await ensure(w, { install: async () => ({ ok: false as const, reason: 'stopped', stopped: true }), recorded: { branch: BRANCH, path: r.path } }).run();
    assert.equal(!stopped.ok && stopped.kind, 'install');
  } finally {
    w.done();
  }
});

// ---- cleanup

async function pushedWorktree(w: World) {
  const made = await ensure(w).run();
  assert.equal(made.ok, true);
  if (!made.ok) throw new Error('no worktree');
  writeFileSync(join(made.path, 'a.txt'), 'a\n');
  git(made.path, 'add', '-A');
  git(made.path, 'commit', '-q', '-m', 'ABC-123 a');
  git(made.path, 'push', '-q', '-u', 'origin', BRANCH);
  return made;
}

const cleanup = (w: World, made: { path: string; git: WtGit }, extra: { isOpen?: (p: string) => boolean } = {}) => {
  const traces: string[] = [];
  return { traces, run: () => cleanupWorktree({ originGit: w.git, repoRoot: w.main, worktreeGit: made.git, path: made.path, branch: BRANCH, trace: (l) => traces.push(l), ...extra }) };
};

test('cleanup: a pushed, clean worktree that no window has open is removed (node_modules and other ignored files do not block it), and pruned', async () => {
  const w = makeWorld();
  try {
    const made = await pushedWorktree(w);
    writeFileSync(join(made.path, '.gitignore'), 'node_modules/\n');
    git(made.path, 'add', '-A');
    git(made.path, 'commit', '-q', '-m', 'ABC-123 ignore');
    git(made.path, 'push', '-q', 'origin', BRANCH);
    mkdirSync(join(made.path, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(made.path, 'node_modules', 'x', 'i.js'), '1\n');
    const c = cleanup(w, made);
    const r = await c.run();
    assert.deepEqual(r, { removed: true, path: made.path });
    assert.ok(!existsSync(made.path));
    assert.ok(!git(w.main, 'worktree', 'list', '--porcelain').includes('feature-ABC-123'));
    assert.equal(git(w.main, 'branch', '--list', BRANCH).trim(), BRANCH, 'the branch stays');
  } finally {
    w.done();
  }
});

test('cleanup refuses: uncommitted changes, an unpushed commit, a window that has it open; each leaves the worktree in place', async () => {
  const w = makeWorld();
  try {
    const made = await pushedWorktree(w);
    // 1. open in a window
    let r = await cleanup(w, made, { isOpen: () => true }).run();
    assert.equal(r.removed, false);
    assert.match(r.removed ? '' : r.reason, /open in a VS Code window/);
    // 2. uncommitted
    writeFileSync(join(made.path, 'dirty.txt'), 'x\n');
    r = await cleanup(w, made).run();
    assert.match(r.removed ? '' : r.reason, /uncommitted changes: dirty\.txt/);
    rmSync(join(made.path, 'dirty.txt'));
    // 3. an unpushed commit
    writeFileSync(join(made.path, 'b.txt'), 'b\n');
    git(made.path, 'add', '-A');
    git(made.path, 'commit', '-q', '-m', 'ABC-123 b');
    r = await cleanup(w, made).run();
    assert.match(r.removed ? '' : r.reason, /not pushed/);
    // 4. never pushed at all
    git(w.main, 'update-ref', '-d', `refs/remotes/origin/${BRANCH}`);
    r = await cleanup(w, made).run();
    assert.match(r.removed ? '' : r.reason, /not pushed/);
    assert.ok(existsSync(made.path), 'nothing was removed');
  } finally {
    w.done();
  }
});


test('the run\'s own worktree was detached to free the branch: the next run switches it back and reuses it (it was refused as "git does not know it")', async () => {
  const w = makeWorld();
  try {
    const first = await ensure(w).run();
    assert.equal(first.ok, true);
    if (!first.ok) return;
    git(first.path, 'switch', '-q', '--detach');
    const t = ensure(w, { recorded: { branch: BRANCH, path: first.path } });
    const again = await t.run();
    assert.equal(again.ok, true, JSON.stringify(again));
    if (!again.ok) return;
    assert.equal(again.how, 'reused');
    assert.equal(git(first.path, 'branch', '--show-current'), BRANCH);
    assert.ok(t.traces.some((l) => /detached HEAD; switched it back/.test(l)), t.traces.join('\n'));
  } finally {
    w.done();
  }
});

test('a worktree folder that git knows on ANOTHER branch is named as such, not as unknown to git', async () => {
  const w = makeWorld();
  try {
    const first = await ensure(w).run();
    assert.equal(first.ok, true);
    if (!first.ok) return;
    git(first.path, 'switch', '-q', '-c', 'feature/ABC-9-other');
    const r = await ensure(w, { recorded: { branch: BRANCH, path: first.path } }).run();
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.match(r.reason, /is a worktree on feature\/ABC-9-other, not on feature\/ABC-123-add-a-check/);
  } finally {
    w.done();
  }
});

test('the branch\'s own files are measured against origin/<default>: a local main that is behind does not lend its missing commits to the branch', async () => {
  const w = makeWorld();
  try {
    // A teammate lands two commits on main; the person's local main is not moved.
    writeFileSync(join(w.mate, 'Dockerfile'), 'FROM node\n');
    git(w.mate, 'add', '-A');
    git(w.mate, 'commit', '-q', '-m', 'ABC-2 upstream');
    git(w.mate, 'push', '-q', 'origin', 'main');
    const r = await ensure(w).run();
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.deepEqual(await gitFor(r.path).filesChanged(), [], 'nothing of the branch\'s own yet: Dockerfile came from origin/main');
    writeFileSync(join(r.path, 'mine.txt'), 'x\n');
    assert.deepEqual(await gitFor(r.path).filesChanged(), ['mine.txt']);
  } finally {
    w.done();
  }
});

import { readFileSync as readFileNow } from 'node:fs';
import { copyLocalFiles } from './worktree.js';

test('The listed git-ignored local files are copied into a worktree that lacks them, never over one it has, never from outside the checkout', async () => {
  const from = mkdtempSync(join(tmpdir(), 'jobs-copy-from-'));
  const to = mkdtempSync(join(tmpdir(), 'jobs-copy-to-'));
  try {
    writeFileSync(join(from, 'secrets.js'), 'module.exports = {};\n');
    mkdirSync(join(from, 'config'));
    writeFileSync(join(from, 'config', 'env.config.ts'), 'export default {};\n');
    mkdirSync(join(to, 'config'));
    writeFileSync(join(to, 'config', 'env.config.ts'), 'mine\n');
    const lines: string[] = [];
    const copied = await copyLocalFiles(from, to, ['secrets.js', 'config/env.config.ts', '../outside.txt', '/etc/hosts', 'missing.json'], (l) => lines.push(l));
    assert.deepEqual(copied, ['secrets.js']);
    assert.ok(existsSync(join(to, 'secrets.js')));
    assert.equal(readFileNow(join(to, 'config', 'env.config.ts'), 'utf8'), 'mine\n', 'not overwritten');
    assert.ok(lines.some((l) => /missing\.json .* not in/.test(l)));
  } finally {
    rmSync(from, { recursive: true, force: true });
    rmSync(to, { recursive: true, force: true });
  }
});

test('The pipeline may push a chat-guarded worktree to origin\'s real address and set its upstream; never a force, a delete or another branch', () => {
  assert.equal(pipelineGitRefusal(['config', '--worktree', '--get-all', 'remote.origin.pushurl']), undefined);
  assert.equal(pipelineGitRefusal(['push', 'https://git.example.test/acme/app.git', 'refs/heads/feature/ABC-1:refs/heads/feature/ABC-1']), undefined);
  assert.equal(pipelineGitRefusal(['push', 'git@git.example.test:acme/app.git', 'refs/heads/feature/ABC-1:refs/heads/feature/ABC-1']), undefined);
  assert.notEqual(pipelineGitRefusal(['push', 'https://git.example.test/acme/app.git', '+refs/heads/feature/ABC-1:refs/heads/feature/ABC-1']), undefined, 'a force');
  assert.notEqual(pipelineGitRefusal(['push', 'https://git.example.test/acme/app.git', 'refs/heads/feature/ABC-1:refs/heads/main']), undefined, 'another branch');
  assert.notEqual(pipelineGitRefusal(['push', '--delete', 'refs/heads/feature/ABC-1:refs/heads/feature/ABC-1']), undefined);
  assert.equal(pipelineGitRefusal(['branch', '--set-upstream-to=origin/feature/ABC-1', 'feature/ABC-1']), undefined);
  assert.notEqual(pipelineGitRefusal(['branch', '--set-upstream-to=origin/main', 'feature/ABC-1']), undefined);
  assert.equal(pipelineGitRefusal(['stash', 'push', '--include-untracked', '-m', 'J.O.B.S put back run-1', '--', 'e2e/new.feature']), undefined);
  assert.notEqual(pipelineGitRefusal(['stash', 'drop']), undefined);
});
