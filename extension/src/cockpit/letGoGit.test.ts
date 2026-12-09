//

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { discardTicketGit, resetWorktree, tidyTicketGit, type GitRunner } from './letGoGit.js';

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const runner: GitRunner = { run: async (cmd, args, o) => { const r = spawnSync(cmd, args, { cwd: o.cwd, encoding: 'utf8', ...(o.env ? { env: { ...process.env, ...o.env } } : {}) }); return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }; } };

test('only branches and worktrees with no work of their own go; commits, a push, uncommitted changes, the folder\'s own branch and other tickets stay', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jobs-letgo-'))); // git reports macOS's /private paths
  try {
    const origin = join(root, 'origin.git');
    const app = join(root, 'app');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, app);
    git(app, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(app, 'push', '-q', 'origin', 'main');
    git(app, 'remote', 'set-head', 'origin', 'main');
    git(app, 'branch', 'feature/ABC-1-empty'); // 1926's case: made, nothing in it
    git(app, 'worktree', 'add', '-q', '-b', 'feature/ABC-1-wt', join(root, 'wt-clean'));
    git(app, 'worktree', 'add', '-q', '-b', 'bugfix/ABC-1-dirty', join(root, 'wt-dirty'));
    writeFileSync(join(root, 'wt-dirty', 'notes.txt'), 'work in progress');
    git(app, 'branch', 'feature/ABC-1-work');
    git(app, 'switch', '-q', 'feature/ABC-1-work');
    git(app, 'commit', '-q', '--allow-empty', '-m', 'ABC-1 real work');
    git(app, 'switch', '-q', 'main');
    git(app, 'branch', 'feature/ABC-1-pushed');
    git(app, 'push', '-q', 'origin', 'feature/ABC-1-pushed');
    git(app, 'branch', 'feature/ABC-12-other');
    git(app, 'branch', 'feature/ABC-1-here');
    git(app, 'switch', '-q', 'feature/ABC-1-here');

    const out = await tidyTicketGit(runner, 'ABC-1', [app]);
    const heads = git(app, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean).sort();
    assert.deepEqual(heads, ['bugfix/ABC-1-dirty', 'feature/ABC-1-here', 'feature/ABC-1-pushed', 'feature/ABC-1-work', 'feature/ABC-12-other', 'main']);
    assert.ok(!existsSync(join(root, 'wt-clean')), 'the clean, empty worktree is removed');
    assert.ok(existsSync(join(root, 'wt-dirty', 'notes.txt')), 'uncommitted work is never touched');
    assert.deepEqual(out.removed.sort(), ['the branch feature/ABC-1-empty in app (no commits of its own)', 'the branch feature/ABC-1-wt in app (no commits of its own)', `the worktree ${join(root, 'wt-clean').replace(/\\/g, '/')}`].sort()); // git reports the worktree with '/' on every platform (Windows lab)
    const kept = out.kept.join('\n');
    assert.match(kept, /feature\/ABC-1-work in app \(1 commit of its own\)/);
    assert.match(kept, /feature\/ABC-1-pushed in app \(it is on origin\)/);
    assert.match(kept, /bugfix\/ABC-1-dirty in app and its worktree .*wt-dirty \(uncommitted changes\)/);
    assert.match(kept, /feature\/ABC-1-here in app \(your folder is on it/);
    assert.ok(!kept.includes('ABC-12'), 'another ticket\'s branch is not even looked at');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Revert discards the ticket\'s local work (dirty worktrees, local commits); the folder\'s own branch, a pushed branch and other tickets stay', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jobs-revert-')));
  try {
    const origin = join(root, 'origin.git');
    const app = join(root, 'app');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, app);
    git(app, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(app, 'push', '-q', 'origin', 'main');
    git(app, 'remote', 'set-head', 'origin', 'main');
    git(app, 'worktree', 'add', '-q', '-b', 'bugfix/ABC-1-dirty', join(root, 'wt-dirty'));
    writeFileSync(join(root, 'wt-dirty', 'notes.txt'), 'work in progress');
    git(join(root, 'wt-dirty'), 'commit', '-q', '--allow-empty', '-m', 'ABC-1 local');
    git(app, 'branch', 'feature/ABC-1-pushed');
    git(app, 'push', '-q', 'origin', 'feature/ABC-1-pushed');
    git(app, 'branch', 'feature/ABC-12-other');
    git(app, 'branch', 'feature/ABC-1-here');
    git(app, 'switch', '-q', 'feature/ABC-1-here');

    const plan = await discardTicketGit(runner, 'ABC-1', [app]);
    assert.equal(plan.discard.length, 1);
    assert.match(plan.discard[0]!, /wt-dirty with 1 uncommitted file and the branch bugfix\/ABC-1-dirty in app with 1 local commit$/);
    assert.match(plan.kept.join('\n'), /feature\/ABC-1-here in app \(your folder is on it[\s\S]*feature\/ABC-1-pushed in app \(it is on origin/);
    assert.ok(existsSync(join(root, 'wt-dirty')), 'planning alone changes nothing');
    const out = await plan.apply();
    assert.ok(!existsSync(join(root, 'wt-dirty')), 'the dirty worktree is gone');
    const heads = git(app, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').filter(Boolean).sort();
    assert.deepEqual(heads, ['feature/ABC-1-here', 'feature/ABC-1-pushed', 'feature/ABC-12-other', 'main']);
    assert.equal(out.removed.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Going back resets the run\'s worktree to where its branch started: local commits and uncommitted files go; a pushed branch goes back to origin', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jobs-rewind-')));
  try {
    const origin = join(root, 'origin.git');
    const app = join(root, 'app');
    git(root, 'init', '-q', '--bare', '-b', 'main', origin);
    git(root, 'clone', '-q', origin, app);
    git(app, 'commit', '-q', '--allow-empty', '-m', 'init');
    git(app, 'push', '-q', 'origin', 'main');
    git(app, 'remote', 'set-head', 'origin', 'main');
    const wt = join(root, 'wt');
    git(app, 'worktree', 'add', '-q', '-b', 'feature/ABC-1', wt);
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'local work');
    writeFileSync(join(wt, 'new.txt'), 'untracked');
    const out = await resetWorktree(runner, wt);
    assert.ok(out.ok, out.said);
    assert.equal(git(wt, 'rev-list', '--count', 'origin/main..HEAD').trim(), '0', 'the local commit is gone');
    assert.ok(!existsSync(join(wt, 'new.txt')), 'the untracked file is gone');
    // ... but nothing is lost: both are backed up first, off the shared stash list, and the sentence says how to restore them.
    const files = /git stash apply (refs\/jobs-backup\/[^)\s]+-files)/.exec(out.said)?.[1];
    const commits = /git reset --hard (refs\/jobs-backup\/[^)\s]+-commits)/.exec(out.said)?.[1];
    assert.ok(files && commits, out.said);
    assert.equal(git(wt, 'stash', 'list').trim(), '', 'not on the stash list every worktree shares');
    git(wt, 'stash', 'apply', '-q', files!);
    assert.equal(readFileSync(join(wt, 'new.txt'), 'utf8'), 'untracked', 'the untracked file comes back');
    assert.equal(git(wt, 'log', '-1', '--format=%s', commits!).trim(), 'local work', 'the local commit is kept');
    rmSync(join(wt, 'new.txt'));
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'pushed work');
    git(wt, 'push', '-q', 'origin', 'feature/ABC-1');
    git(wt, 'commit', '-q', '--allow-empty', '-m', 'more local work');
    assert.match((await resetWorktree(runner, wt)).said, /back to origin\/feature\/ABC-1/);
    assert.equal(git(wt, 'rev-list', '--count', 'origin/feature/ABC-1..HEAD').trim(), '0');
    assert.equal(git(wt, 'rev-list', '--count', 'origin/main..HEAD').trim(), '1', 'what is on origin stays');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- 2.5.0 F1a (REVIEW S4): the backup before a reset fails closed, never touches the shared stash, has unique names and is pruned ----

/** A repo with a bare origin and one ticket worktree holding one local commit and one untracked file. */
function world(): { root: string; app: string; wt: string; done: () => void } {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jobs-backup-')));
  const origin = join(root, 'origin.git');
  const app = join(root, 'app');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, app);
  git(app, 'commit', '-q', '--allow-empty', '-m', 'init');
  git(app, 'push', '-q', 'origin', 'main');
  git(app, 'remote', 'set-head', 'origin', 'main');
  const wt = join(root, 'wt');
  git(app, 'worktree', 'add', '-q', '-b', 'feature/ABC-1', wt);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'local work');
  writeFileSync(join(wt, 'new.txt'), 'untracked');
  return { root, app, wt, done: () => rmSync(root, { recursive: true, force: true }) };
}
const recording = (fail: (args: string[]) => boolean = () => false): { runner: GitRunner; seen: string[][] } => {
  const seen: string[][] = [];
  return { seen, runner: { run: async (cmd, args, o) => { seen.push(args); return fail(args) ? { code: 1, stdout: '', stderr: 'simulated failure' } : runner.run(cmd, args, o); } } };
};

test('S4: when a detection command fails (git status, rev-list), NO reset runs: it fails closed, with a message', async () => {
  for (const broken of [['status'], ['rev-list']]) {
    const w = world();
    try {
      const rec = recording((args) => args[0] === broken[0]);
      const out = await resetWorktree(rec.runner, w.wt);
      assert.equal(out.ok, false, out.said);
      assert.match(out.said, /nothing was reset/);
      assert.ok(!rec.seen.some((a) => a[0] === 'reset' || a[0] === 'clean'), 'no reset or clean ran');
      assert.equal(git(w.wt, 'rev-list', '--count', 'origin/main..HEAD').trim(), '1', 'the local commit is still there');
      assert.ok(existsSync(join(w.wt, 'new.txt')), 'the untracked file is still there');
    } finally {
      w.done();
    }
  }
});

test('S4: the backup never touches the shared refs/stash: another worktree\'s stash entry stays, no `git stash` runs, and the backup restores with `git stash apply`', async () => {
  const w = world();
  try {
    writeFileSync(join(w.app, 'other.txt'), 'someone else\'s work');
    git(w.app, 'add', 'other.txt');
    git(w.app, 'stash', 'push', '-q', '-m', 'another worktree');
    const before = git(w.app, 'rev-parse', 'refs/stash').trim();
    const rec = recording();
    const out = await resetWorktree(rec.runner, w.wt);
    assert.ok(out.ok, out.said);
    assert.equal(git(w.app, 'rev-parse', 'refs/stash').trim(), before, 'the shared stash is untouched');
    assert.equal(git(w.app, 'stash', 'list').trim().split('\n').length, 1);
    assert.ok(!rec.seen.some((a) => a[0] === 'stash' && a[1] !== 'create'), 'no stash push, drop or pop');
    const files = /git stash apply (refs\/jobs-backup\/[^)\s]+-files)/.exec(out.said)?.[1];
    assert.ok(files, out.said);
    git(w.wt, 'stash', 'apply', '-q', files!);
    assert.equal(readFileSync(join(w.wt, 'new.txt'), 'utf8'), 'untracked', 'the untracked file comes back from the backup');
  } finally {
    w.done();
  }
});

test('S4: backup ref names are unique even within the same second (and the same millisecond)', async () => {
  const w = world();
  try {
    const a = await resetWorktree(runner, w.wt);
    writeFileSync(join(w.wt, 'second.txt'), 'second');
    const b = await resetWorktree(runner, w.wt);
    const ref = (s: string): string => /git stash apply (refs\/jobs-backup\/[^)\s]+-files)/.exec(s)?.[1] ?? '';
    assert.ok(ref(a.said) && ref(b.said) && ref(a.said) !== ref(b.said), `${a.said} | ${b.said}`);
    assert.equal(git(w.wt, 'show', `${ref(a.said)}^3:new.txt`), 'untracked', 'the first backup was not overwritten');
    const frozen = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      writeFileSync(join(w.wt, 'third.txt'), 'third');
      const c = await resetWorktree(runner, w.wt);
      writeFileSync(join(w.wt, 'fourth.txt'), 'fourth');
      const d = await resetWorktree(runner, w.wt);
      assert.ok(ref(c.said) && ref(d.said) && ref(c.said) !== ref(d.said), 'same instant, still two refs');
    } finally {
      Date.now = frozen;
    }
  } finally {
    w.done();
  }
});

test('S4: only the newest 20 backups of a branch are kept; older ones are pruned and the one just made never is', async () => {
  const w = world();
  try {
    const refs: string[] = [];
    for (let i = 0; i < 22; i++) {
      writeFileSync(join(w.wt, `f${i}.txt`), String(i));
      const out = await resetWorktree(runner, w.wt);
      const ref = /git stash apply (refs\/jobs-backup\/[^)\s]+-files)/.exec(out.said)?.[1];
      assert.ok(ref, out.said);
      refs.push(ref!);
    }
    const left = git(w.wt, 'for-each-ref', '--format=%(refname)', 'refs/jobs-backup/feature/ABC-1/').trim().split('\n').filter(Boolean);
    assert.equal(left.length, 20);
    assert.ok(left.includes(refs[21]!), 'the newest is kept');
    assert.ok(!left.includes(refs[0]!) && !left.includes(refs[1]!), 'the two oldest are pruned');
  } finally {
    w.done();
  }
});
