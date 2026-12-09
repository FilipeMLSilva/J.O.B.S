// The Setup stage against REAL git: a temp checkout with a bare origin. It creates the ticket branch from an up-to-date
// default branch, resumes an existing one without resetting it, refuses a dirty tree without touching it, and never pushes.

import '../../testEnv.js'; // J19: no tracker token from the shell
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { PipelineGit, pipelineGitRefusal } from './gitOps.js';
import { dirtyTreeReason, SetupState, setupBranch } from './setup.js';
import { cloneWorld } from '../../testFixtures/gitTemplate.js';

const NAME = 'feature/ABC-126-add-a-health-check';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

interface World {
  dir: string;
  origin: string;
  /** A second clone, to move origin/main ahead of the checkout. */
  other: string;
  done: () => void;
}

function makeWorld(): World {
  const p = cloneWorld('jobs-setup-', 'setup', (root) => {
    const origin = join(root, 'origin.git');
    const dir = join(root, 'work');
    const other = join(root, 'other');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, dir);
    for (const d of [dir]) {
      git(d, 'config', 'user.email', 'dev@example.invalid');
      git(d, 'config', 'user.name', 'Dev');
      git(d, 'config', 'commit.gpgsign', 'false');
    }
    writeFileSync(join(dir, 'README.md'), 'widget\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'ABC-1 initial');
    git(dir, 'push', '-q', '-u', 'origin', 'main');
    git(root, 'clone', '-q', origin, other);
    git(other, 'config', 'user.email', 'dev@example.invalid');
    git(other, 'config', 'user.name', 'Dev');
    git(other, 'config', 'commit.gpgsign', 'false');
    return { root, dir, origin, other };
  });
  return { ...p, done: () => rmSync(p.root, { recursive: true, force: true }) };
}

function run(dir: string, opts: { name?: string; recorded?: string; protectedBranches?: string[] } = {}) {
  const trace: string[] = [];
  let asked = 0;
  const result = setupBranch({
    git: new PipelineGit(new NodeCommandRunner(), dir),
    branchName: async () => (asked++, opts.name ?? NAME),
    ...(opts.recorded ? { recorded: opts.recorded } : {}),
    protectedBranches: opts.protectedBranches,
    trace: (l) => trace.push(l),
  });
  return { result, trace, asked: () => asked };
}

test('from main: pulls the newest main, then creates the ticket branch from it (nothing pushed)', async () => {
  const w = makeWorld();
  try {
    writeFileSync(join(w.other, 'newer.txt'), 'newer\n');
    git(w.other, 'add', '-A');
    git(w.other, 'commit', '-q', '-m', 'ABC-2 newer');
    git(w.other, 'push', '-q', 'origin', 'main');
    const r = run(w.dir);
    assert.deepEqual(await r.result, { ok: true, branch: NAME, how: 'created' });
    assert.equal(git(w.dir, 'branch', '--show-current'), NAME);
    assert.equal(git(w.dir, 'rev-parse', 'HEAD'), git(w.origin, 'rev-parse', 'main'), 'created from the up-to-date main');
    assert.equal(git(w.origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'), 'main', 'nothing was pushed');
    assert.ok(r.trace.some((l) => /main is up to date/.test(l)));
  } finally {
    w.done();
  }
});

test('a dirty tree is refused naming the files, and nothing is stashed, switched or lost', async () => {
  const w = makeWorld();
  try {
    writeFileSync(join(w.dir, 'draft.txt'), 'mine\n'); // untracked
    writeFileSync(join(w.dir, 'README.md'), 'edited\n'); // tracked, modified
    const out = await run(w.dir).result;
    assert.equal(out.ok, false);
    const reason = out.ok ? '' : out.reason;
    assert.match(reason, /draft\.txt/);
    assert.match(reason, /README\.md/);
    assert.match(reason, /Nothing was stashed or discarded/);
    assert.equal(git(w.dir, 'branch', '--show-current'), 'main');
    assert.equal(readFileSync(join(w.dir, 'draft.txt'), 'utf8'), 'mine\n');
    assert.equal(readFileSync(join(w.dir, 'README.md'), 'utf8'), 'edited\n');
    assert.equal(git(w.dir, 'stash', 'list'), '');
    assert.equal(git(w.dir, 'branch', '--list', NAME), '');
  } finally {
    w.done();
  }
});

test('an ignored file is not a dirty tree', async () => {
  const w = makeWorld();
  try {
    writeFileSync(join(w.dir, '.gitignore'), '*.log\n');
    git(w.dir, 'add', '-A');
    git(w.dir, 'commit', '-q', '-m', 'ABC-3 ignore');
    git(w.dir, 'push', '-q', 'origin', 'main');
    writeFileSync(join(w.dir, 'out.log'), 'x');
    assert.equal(git(w.dir, 'status', '--porcelain'), '');
    assert.equal((await run(w.dir).result).ok, true);
  } finally {
    w.done();
  }
});

test('a branch that already exists with a commit is switched to and keeps that commit (the resume case)', async () => {
  const w = makeWorld();
  try {
    git(w.dir, 'switch', '-q', '-c', NAME);
    writeFileSync(join(w.dir, 'health.txt'), 'ok\n');
    git(w.dir, 'add', '-A');
    git(w.dir, 'commit', '-q', '-m', 'ABC-126 work');
    const sha = git(w.dir, 'rev-parse', 'HEAD');
    git(w.dir, 'switch', '-q', 'main');
    const out = await run(w.dir).result;
    assert.deepEqual(out, { ok: true, branch: NAME, how: 'switched' });
    assert.equal(git(w.dir, 'branch', '--show-current'), NAME);
    assert.equal(git(w.dir, 'rev-parse', 'HEAD'), sha, 'the commit is still there, nothing reset');
  } finally {
    w.done();
  }
});

test('a branch that exists only on the remote is fetched and switched to', async () => {
  const w = makeWorld();
  try {
    git(w.other, 'switch', '-q', '-c', NAME);
    writeFileSync(join(w.other, 'health.txt'), 'ok\n');
    git(w.other, 'add', '-A');
    git(w.other, 'commit', '-q', '-m', 'ABC-126 work');
    git(w.other, 'push', '-q', 'origin', NAME);
    const sha = git(w.other, 'rev-parse', 'HEAD');
    assert.equal(git(w.dir, 'branch', '--list', NAME), '');
    const out = await run(w.dir).result;
    assert.deepEqual(out, { ok: true, branch: NAME, how: 'switched' });
    assert.equal(git(w.dir, 'rev-parse', 'HEAD'), sha);
  } finally {
    w.done();
  }
});

test('no network or no upstream: it warns, says so in the trace, and creates the branch from local main', async () => {
  const w = makeWorld();
  try {
    git(w.dir, 'remote', 'set-url', 'origin', join(w.dir, 'does-not-exist.git'));
    const r = run(w.dir);
    assert.deepEqual(await r.result, { ok: true, branch: NAME, how: 'created' });
    assert.ok(r.trace.some((l) => /warning: git pull --ff-only failed.*continuing from local main/.test(l)), r.trace.join('\n'));
    assert.ok(r.trace.some((l) => /could not ask the remote/.test(l)));
    assert.equal(git(w.dir, 'branch', '--show-current'), NAME);
  } finally {
    w.done();
  }
});

test('a checkout already on a working branch is left alone, uncommitted edits included', async () => {
  const w = makeWorld();
  try {
    git(w.dir, 'switch', '-q', '-c', 'feature/ABC-999-by-hand');
    writeFileSync(join(w.dir, 'wip.txt'), 'x\n');
    const r = run(w.dir);
    assert.deepEqual(await r.result, { ok: true, branch: 'feature/ABC-999-by-hand', how: 'already-on-branch' });
    assert.equal(r.asked(), 0, 'no name was built');
    assert.equal(readFileSync(join(w.dir, 'wip.txt'), 'utf8'), 'x\n');
  } finally {
    w.done();
  }
});

test('a detached HEAD is refused', async () => {
  const w = makeWorld();
  try {
    git(w.dir, 'checkout', '-q', '--detach');
    const out = await run(w.dir).result;
    assert.equal(out.ok, false);
    assert.match(out.ok ? '' : out.reason, /detached HEAD/);
  } finally {
    w.done();
  }
});

test('a protected current branch is left for the ticket branch; a pattern that names a protected branch is refused', async () => {
  const w = makeWorld();
  try {
    git(w.dir, 'switch', '-q', '-c', 'staging');
    assert.deepEqual(await run(w.dir, { protectedBranches: ['staging'] }).result, { ok: true, branch: NAME, how: 'created' });
    git(w.dir, 'switch', '-q', 'main');
    const out = await run(w.dir, { name: 'release/1.0' }).result;
    assert.equal(out.ok, false);
    assert.match(out.ok ? '' : out.reason, /protected/);
    assert.equal(git(w.dir, 'branch', '--show-current'), 'main');
  } finally {
    w.done();
  }
});

test('a recorded name is reused, and the sidecar is not asked again', async () => {
  const w = makeWorld();
  try {
    const r = run(w.dir, { recorded: 'feature/ABC-126-the-old-title', name: 'feature/ABC-126-a-new-title' });
    assert.deepEqual(await r.result, { ok: true, branch: 'feature/ABC-126-the-old-title', how: 'created' });
    assert.equal(r.asked(), 0);
  } finally {
    w.done();
  }
});

test('SetupState records the branch per repo, upper-cases the key, and tolerates a missing or unwritable folder', async () => {
  const storage = mkdtempSync(join(tmpdir(), 'jobs-setup-state-'));
  try {
    const state = new SetupState(storage, 'abc-126');
    assert.deepEqual(await state.read(), {});
    await state.record('acme/widget-api', NAME);
    await state.record('acme/widget-web', 'feature/ABC-126-web');
    assert.deepEqual(await new SetupState(storage, 'ABC-126').read(), { 'acme/widget-api': NAME, 'acme/widget-web': 'feature/ABC-126-web' });
    await new SetupState(join(storage, 'setup', 'ABC-126.json', 'nope'), 'ABC-126').record('x', 'y'); // does not throw
  } finally {
    rmSync(storage, { recursive: true, force: true });
  }
});

test('the allow-list admits only the Setup shapes: no force, no discard, no bare pull, no push', () => {
  const ok: string[][] = [['switch', 'main'], ['switch', '-c', NAME], ['pull', '--ff-only'], ['fetch', 'origin', NAME], ['ls-remote', '--heads', 'origin', NAME]];
  for (const args of ok) assert.equal(pipelineGitRefusal(args), undefined, args.join(' '));
  const refused: string[][] = [['switch', '-f', 'x'], ['switch', '--force', 'x'], ['switch', '--discard-changes', 'x'], ['pull'], ['pull', '--rebase'], ['fetch', '--all'], ['push', '--force', 'origin', 'x'], ['commit', '--no-verify', '-m', 'x']];
  for (const args of refused) assert.match(pipelineGitRefusal(args) ?? '', /allow-list/, args.join(' '));
});

test('the dirty-tree message names the files and caps a long list', () => {
  const files = Array.from({ length: 25 }, (_, i) => `f${i}.txt`);
  const text = dirtyTreeReason(files, 'acme/widget-web');
  assert.match(text, /^acme\/widget-web: /);
  assert.match(text, /f0\.txt/);
  assert.match(text, /and 5 more/);
});

test('Takeover (no worktrees): an existing local branch of the ticket is switched to AND pulled; without a takeover it is only switched to', async () => {
  const calls: string[] = [];
  const fake = (pullExisting: boolean) =>
    setupBranch({
      git: {
        currentBranch: async () => ({ kind: 'branch', name: 'main' }),
        defaultBranch: async () => 'main',
        statusPaths: async () => [],
        localBranchExists: async () => true,
        remoteBranchExists: async () => true,
        fetchBranch: async () => ({ ok: true }),
        switchTo: async (n: string) => (calls.push(`switch ${n}`), { ok: true }),
        pullFastForward: async () => (calls.push('pull'), { ok: true }),
      } as unknown as Parameters<typeof setupBranch>[0]['git'],
      branchName: async () => 'bugfix/ABC-1-old-owner',
      ...(pullExisting ? { pullExisting: true } : {}),
      trace: () => undefined,
    });
  assert.deepEqual(await fake(true), { ok: true, branch: 'bugfix/ABC-1-old-owner', how: 'switched' });
  assert.deepEqual(calls, ['switch bugfix/ABC-1-old-owner', 'pull']);
  calls.length = 0;
  await fake(false);
  assert.deepEqual(calls, ['switch bugfix/ABC-1-old-owner']);
});
