// The merged-worktree cleanup (cleanup.ts) against a fake git: what goes after a merge, what stays and why, the verified squash path, review and
// chat-job worktrees, the run state forgetting, and a second pass that does nothing.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { DISABLED_PUSH_URL } from '../../adhoc/chatWorktree.js';
import { cleanupGitRefusal, cleanupMerged, planBranch, planReview, reviewInUseElsewhere, reviewOwnerFile, usedInWindow, type CleanupPorts, type PrFact } from './cleanup.js';
import { withRepoLock } from './worktree.js';
import { SetupState } from './setup.js';

const H = 'a'.repeat(40);
const H2 = 'b'.repeat(40);
const H3 = 'c'.repeat(40);
const MAIN = '/fake/app';
const WT = '/fake/app-worktrees/feature-ABC-1-x';
const BR = 'feature/ABC-1-x';

/** One repository: its working trees, refs and state, driven only by the shapes the cleanup runs. */
class FakeGit {
  worktrees: { path: string; branch?: string }[] = [{ path: MAIN, branch: 'main' }];
  heads = new Map<string, string>([['main', H3]]);
  remotes = new Map<string, string>([['main', H3]]);
  ancestors = new Set<string>();
  dirty = new Map<string, string[]>();
  guarded = new Set<string>();
  /** Branches `git branch -d` accepts (merged into their upstream or HEAD). */
  merged = new Set<string>();
  existing = new Set<string>([MAIN]);
  calls: string[] = [];
  /** F1 (B-03): for each git write, was the repository lock held by the caller? */
  lockHeld: boolean[] = [];

  addWorktree(path: string, branch: string | undefined, sha = H): void {
    this.worktrees.push({ path, ...(branch ? { branch } : {}) });
    this.existing.add(path);
    if (branch) this.heads.set(branch, sha);
  }

  writes(): string[] {
    return this.calls.filter((c) => / (worktree remove|branch -d|branch -D)\b/.test(c));
  }

  run = async (_cmd: string, args: string[], opts?: { cwd?: string }): Promise<{ code: number; stdout: string; stderr: string }> => {
    const cwd = opts?.cwd ?? '';
    this.calls.push(`${cwd}: ${args.join(' ')}`);
    const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
    const no = (stderr = '') => ({ code: 1, stdout: '', stderr });
    const [a, b, c, d] = args;
    if ((a === 'worktree' && (b === 'remove' || b === 'prune')) || (a === 'branch' && (b === '-d' || b === '-D'))) {
      let ran = false;
      void withRepoLock(cwd, async () => void (ran = true));
      await new Promise((r) => setTimeout(r, 5));
      this.lockHeld.push(!ran);
    }
    const checkedOut = (br: string) => this.worktrees.some((w) => w.branch === br);
    if (a === 'rev-parse' && b === '--git-common-dir') return ok(`${MAIN}/.git\n`);
    if (a === 'worktree' && b === 'list') return ok(this.worktrees.map((w) => `worktree ${w.path}\nHEAD ${H}\n${w.branch ? `branch refs/heads/${w.branch}` : 'detached'}\n`).join('\n'));
    if (a === 'status') return ok((this.dirty.get(cwd) ?? []).map((f) => `?? ${f}`).join('\n'));
    if (a === 'rev-parse' && b === '--verify') {
      const m = /^refs\/(heads|remotes\/origin)\/(.+)$/.exec(d ?? '');
      const sha = m ? (m[1] === 'heads' ? this.heads : this.remotes).get(m[2]!) : undefined;
      return sha ? ok(`${sha}\n`) : no();
    }
    if (a === 'merge-base') return this.ancestors.has(`${c}>${d}`) ? ok() : no();
    if (a === 'remote') return ok('git@github.com:o/app.git\n');
    if (a === 'symbolic-ref') return ok('refs/remotes/origin/main\n');
    if (a === 'config') return this.guarded.has(cwd) ? ok(`${DISABLED_PUSH_URL}\n`) : no();
    if (a === 'worktree' && b === 'remove') {
      if (c === '--force') {
        this.worktrees = this.worktrees.filter((w) => w.path !== d);
        this.existing.delete(d!);
        return ok();
      }
      if ((this.dirty.get(c!) ?? []).length) return no(`fatal: '${c}' contains modified or untracked files, use --force to delete it`);
      this.worktrees = this.worktrees.filter((w) => w.path !== c);
      this.existing.delete(c!);
      return ok();
    }
    if (a === 'worktree' && b === 'prune') {
      this.worktrees = this.worktrees.filter((w) => this.existing.has(w.path));
      return ok();
    }
    if (a === 'branch') {
      if (checkedOut(c!)) return no(`error: cannot delete branch '${c}' used by worktree`);
      if (b === '-d' && !this.merged.has(c!)) return no(`error: the branch '${c}' is not fully merged`);
      this.heads.delete(c!);
      return ok();
    }
    return { code: 2, stdout: '', stderr: `fake git: unknown ${args.join(' ')}` };
  };
}

interface World {
  git: FakeGit;
  storage: string;
  prs: Map<string, PrFact[] | undefined>;
  reviewPrs: Map<number, PrFact>;
  notes: string[];
  forgotten: string[];
  running: Set<string>;
  reviewRunning: boolean;
  elsewhere: Set<string>;
  ports: CleanupPorts;
  done: () => void;
}

function world(): World {
  const git = new FakeGit();
  const storage = mkdtempSync(join(tmpdir(), 'jobs-cleanup-'));
  const w: World = {
    git,
    storage,
    prs: new Map(),
    reviewPrs: new Map(),
    notes: [],
    forgotten: [],
    running: new Set(),
    reviewRunning: false,
    elsewhere: new Set(),
    done: () => rmSync(storage, { recursive: true, force: true }),
    ports: undefined as unknown as CleanupPorts,
  };
  w.ports = {
    runner: { run: git.run },
    storagePath: storage,
    checkouts: async () => [{ path: MAIN, name: 'o/app', key: 'o/app' }],
    prsOfBranch: async (_url, branch) => w.prs.get(branch) ?? [],
    pr: async (_url, n) => w.reviewPrs.get(n),
    running: (k) => w.running.has(k),
    reviewRunning: () => w.reviewRunning,
    protectedBranches: ['release/*'],
    note: (k, line) => w.notes.push(`${k}: ${line}`),
    forgetRunWorktree: (k, p) => w.forgotten.push(`${k} ${p}`),
    exists: async (p) => git.existing.has(p),
    inUseElsewhere: async (p) => w.elsewhere.has(p),
    trace: () => undefined,
  };
  return w;
}

/** The pipeline's record of ABC-1 in `o/app`, with its worktree. */
async function recordRun(w: World, branch = BR, path = WT, key = 'ABC-1'): Promise<SetupState> {
  const s = new SetupState(w.storage, key);
  await s.record('o/app', branch, path);
  return s;
}

test('after the merge the worktree and the local branch go, the run state and the run record forget them, and a second pass does nothing', async () => {
  const w = world();
  try {
    w.git.addWorktree(WT, BR);
    w.git.remotes.set(BR, H);
    w.git.merged.add(BR);
    w.prs.set(BR, [{ number: 5, state: 'merged', headSha: H }]);
    const state = await recordRun(w);
    const said = new Set<string>();

    const first = await cleanupMerged(w.ports, { said });
    assert.deepEqual(w.git.writes(), [`${MAIN}: worktree remove ${WT}`, `${MAIN}: branch -d ${BR}`]);
    assert.ok(w.git.calls.some((c) => c === `${MAIN}: worktree prune`));
    assert.deepEqual(first.removed, [`Removed the worktree ${WT} and the local branch ${BR} (merged in #5)`]);
    assert.deepEqual(w.notes, [`ABC-1: Removed the worktree ${WT} and the local branch ${BR} (merged in #5)`]);
    assert.deepEqual(w.forgotten, [`ABC-1 ${WT}`]);
    const after = await state.readAll();
    assert.deepEqual([after.branches, after.worktrees], [{}, {}], 'nothing in the run state points at the removed path');

    w.git.calls = [];
    const second = await cleanupMerged(w.ports, { said });
    assert.deepEqual([second.removed, second.kept, second.waiting, w.git.writes()], [[], [], 0, []]);
    assert.equal(w.notes.length, 1);
  } finally {
    w.done();
  }
});

test('an open pull request (or none yet, or GitHub unread) waits, silently', async () => {
  const w = world();
  try {
    w.git.addWorktree(WT, BR);
    w.git.remotes.set(BR, H);
    w.prs.set(BR, [{ number: 5, state: 'merged', headSha: H }, { number: 6, state: 'open', headSha: H }]);
    await recordRun(w);
    const s = await cleanupMerged(w.ports);
    assert.deepEqual([s.removed, s.kept, s.waiting, w.git.writes(), w.notes], [[], [], 1, [], []]);
    w.prs.set(BR, undefined);
    assert.equal((await cleanupMerged(w.ports)).waiting, 1);
  } finally {
    w.done();
  }
});

test('uncommitted changes, unpushed commits, an active run, a protected branch and the person\'s own checkout are kept, each said once', async () => {
  const w = world();
  try {
    const merged = (n: number, sha = H): PrFact[] => [{ number: n, state: 'merged', headSha: sha }];
    // ABC-1: uncommitted changes in its worktree
    w.git.addWorktree(WT, BR);
    w.git.remotes.set(BR, H);
    w.git.dirty.set(WT, ['src/a.ts']);
    w.prs.set(BR, merged(1));
    await recordRun(w);
    // ABC-2: a local commit that is not on the remote (nor the head GitHub merged)
    const wt2 = '/fake/app-worktrees/feature-ABC-2-y';
    w.git.addWorktree(wt2, 'feature/ABC-2-y', H2);
    w.git.remotes.set('feature/ABC-2-y', H);
    w.prs.set('feature/ABC-2-y', merged(2));
    await recordRun(w, 'feature/ABC-2-y', wt2, 'ABC-2');
    // ABC-3: its run is active
    const wt3 = '/fake/app-worktrees/feature-ABC-3-z';
    w.git.addWorktree(wt3, 'feature/ABC-3-z');
    w.git.remotes.set('feature/ABC-3-z', H);
    w.prs.set('feature/ABC-3-z', merged(3));
    w.running.add('ABC-3');
    await recordRun(w, 'feature/ABC-3-z', wt3, 'ABC-3');
    // ABC-4: a protected branch (jobs.git.protectedBranches: release/*)
    const wt4 = '/fake/app-worktrees/release-ABC-4';
    w.git.addWorktree(wt4, 'release/ABC-4');
    w.git.remotes.set('release/ABC-4', H);
    w.prs.set('release/ABC-4', merged(4));
    await recordRun(w, 'release/ABC-4', wt4, 'ABC-4');
    // ABC-5: recorded in the person's own checkout (an older run that switched the folder)
    w.git.worktrees[0]!.branch = 'feature/ABC-5-own';
    w.git.heads.set('feature/ABC-5-own', H);
    w.git.remotes.set('feature/ABC-5-own', H);
    w.prs.set('feature/ABC-5-own', merged(5));
    await recordRun(w, 'feature/ABC-5-own', MAIN, 'ABC-5');

    const said = new Set<string>();
    const s = await cleanupMerged(w.ports, { said });
    assert.deepEqual(w.git.writes(), [], 'nothing is removed');
    assert.equal(s.kept.length, 5);
    const notes = w.notes.join('\n');
    assert.match(notes, /ABC-1: Kept the worktree .*feature-ABC-1-x and the local branch feature\/ABC-1-x: the worktree .* has uncommitted changes \(src\/a\.ts\)/);
    assert.match(notes, /ABC-2: Kept .*: feature\/ABC-2-y has commits that are not on the remote/);
    assert.match(notes, /ABC-3: Kept .*: a run of the ticket is active/);
    assert.match(notes, /ABC-4: Kept .*: release\/ABC-4 is a protected branch \(release\/\*\)/);
    assert.match(notes, /ABC-5: Kept .*: \/fake\/app is your own checkout, which J\.O\.B\.S never removes/);

    const again = await cleanupMerged(w.ports, { said });
    assert.equal(again.kept.length, 5, 'the summary still lists them');
    assert.equal(w.notes.length, 5, 'but the Activity says each only once');
    assert.equal((await new SetupState(w.storage, 'ABC-1').readAll()).worktrees['o/app'], WT, 'a kept worktree stays recorded');
  } finally {
    w.done();
  }
});

test('a squash merge: -d refuses, and -D runs only when GitHub merged exactly the local head', async () => {
  const w = world();
  try {
    // ABC-1: origin deleted the branch on merge; the local head is the merged head -> verified -D
    w.git.addWorktree(WT, BR);
    w.prs.set(BR, [{ number: 5, state: 'merged', headSha: H }]);
    await recordRun(w);
    // ABC-2: on origin and pushed, but GitHub merged a later head (someone pushed after): -d refuses, no -D
    const wt2 = '/fake/app-worktrees/feature-ABC-2-y';
    w.git.addWorktree(wt2, 'feature/ABC-2-y', H);
    w.git.remotes.set('feature/ABC-2-y', H);
    w.prs.set('feature/ABC-2-y', [{ number: 6, state: 'merged', headSha: H2 }]);
    await recordRun(w, 'feature/ABC-2-y', wt2, 'ABC-2');

    const s = await cleanupMerged(w.ports);
    assert.deepEqual(w.git.writes(), [`${MAIN}: worktree remove ${WT}`, `${MAIN}: branch -d ${BR}`, `${MAIN}: branch -D ${BR}`, `${MAIN}: worktree remove ${wt2}`, `${MAIN}: branch -d feature/ABC-2-y`]);
    assert.ok(!w.git.heads.has(BR));
    assert.ok(w.git.heads.has('feature/ABC-2-y'), 'an unverified branch is never force-deleted');
    assert.ok(s.removed.includes(`Removed the worktree ${WT} and the local branch ${BR} (merged in #5)`));
    assert.ok(s.removed.includes(`Removed the worktree ${wt2} (merged in #6)`));
    assert.match(s.kept.join('\n'), /Kept the local branch feature\/ABC-2-y: git would not delete it \(error: the branch 'feature\/ABC-2-y' is not fully merged\)/);
    const two = await new SetupState(w.storage, 'ABC-2').readAll();
    assert.deepEqual([two.branches, two.worktrees], [{ 'o/app': 'feature/ABC-2-y' }, {}], 'the removed worktree is forgotten, the kept branch is not');
  } finally {
    w.done();
  }
});

test('closed without a merge: removed only while origin has the branch and the local one is not ahead of it', async () => {
  const w = world();
  try {
    w.git.addWorktree(WT, BR);
    w.git.remotes.set(BR, H);
    w.git.merged.add(BR); // merged into its upstream, so -d takes it
    w.prs.set(BR, [{ number: 5, state: 'closed', headSha: H }]);
    await recordRun(w);
    const wt2 = '/fake/app-worktrees/feature-ABC-2-y';
    w.git.addWorktree(wt2, 'feature/ABC-2-y', H);
    w.prs.set('feature/ABC-2-y', [{ number: 6, state: 'closed', headSha: H }]);
    await recordRun(w, 'feature/ABC-2-y', wt2, 'ABC-2');

    const s = await cleanupMerged(w.ports);
    assert.deepEqual(s.removed, [`Removed the worktree ${WT} and the local branch ${BR} (closed without merge: #5)`]);
    assert.match(s.kept.join('\n'), /feature\/ABC-2-y has commits that are not on the remote/);
  } finally {
    w.done();
  }
});

test('closed without a merge, and commits pushed after it closed: this clone still lists the branch on origin, no pull request holds them, so they stay', async () => {
  const w = world();
  try {
    w.git.addWorktree(WT, BR);
    w.git.remotes.set(BR, H);
    w.git.merged.add(BR); // git itself would take -d
    w.prs.set(BR, [{ number: 5, state: 'closed', headSha: 'c'.repeat(40) }]);
    await recordRun(w);
    const s = await cleanupMerged(w.ports);
    assert.deepEqual(s.removed, []);
    assert.match(s.kept.join('\n'), /has commits that are not on the remote/);
  } finally {
    w.done();
  }
});

test('a worktree is in use when it, or a folder in it, is open, or a file in it is unsaved; the folder above it is not', () => {
  const wt = resolve('/work/app-worktrees/ABC-1');
  assert.equal(usedInWindow(wt, [wt], []), true);
  assert.equal(usedInWindow(wt, [join(wt, 'packages', 'web')], []), true);
  assert.equal(usedInWindow(wt, [], [join(wt, 'src', 'a.ts')]), true);
  assert.equal(usedInWindow(wt, [dirname(wt), `${wt}-other`], [resolve('/work/app/src/a.ts')]), false);
});

test('a worktree removed earlier (after delivery): the merged branch goes and the record is forgotten; already all gone: only forgotten', async () => {
  const w = world();
  try {
    w.git.heads.set(BR, H);
    w.git.remotes.set(BR, H);
    w.git.merged.add(BR);
    w.prs.set(BR, [{ number: 5, state: 'merged', headSha: H }]);
    await recordRun(w);
    await recordRun(w, 'feature/ABC-2-y', '/fake/app-worktrees/feature-ABC-2-y', 'ABC-2');
    w.prs.set('feature/ABC-2-y', [{ number: 6, state: 'merged' }]);

    const s = await cleanupMerged(w.ports);
    assert.deepEqual(w.git.writes(), [`${MAIN}: branch -d ${BR}`]);
    assert.deepEqual(s.removed, [`Removed the local branch ${BR} (merged in #5)`]);
    for (const k of ['ABC-1', 'ABC-2']) assert.deepEqual((await new SetupState(w.storage, k).readAll()).branches, {});
  } finally {
    w.done();
  }
});

test('a review worktree left behind goes once its pull request is merged, never while a review runs; a chat job\'s guarded worktree goes like a run\'s', async () => {
  const w = world();
  try {
    const review = '/fake/T/jobs-review-o-app-7-abcdef1-xyz12';
    w.git.addWorktree(review, undefined);
    w.git.dirty.set(review, ['coverage/lcov.info', 'dist/index.js']); // the review's checks left untracked output
    w.reviewPrs.set(7, { number: 7, state: 'merged', headSha: H, key: 'ABC-9' });
    const chat = '/fake/app-worktrees/bugfix-ABC-8-chat';
    w.git.addWorktree(chat, 'bugfix/ABC-8-chat');
    w.git.guarded.add(chat);
    w.git.remotes.set('bugfix/ABC-8-chat', H);
    w.git.merged.add('bugfix/ABC-8-chat');
    w.prs.set('bugfix/ABC-8-chat', [{ number: 8, state: 'merged', headSha: H }]);
    const mine = '/fake/app-worktrees/by-hand';
    w.git.addWorktree(mine, 'feature/ABC-10-hand');
    w.prs.set('feature/ABC-10-hand', [{ number: 10, state: 'merged', headSha: H }]);

    w.reviewRunning = true;
    const busy = await cleanupMerged(w.ports);
    assert.match(busy.kept.join('\n'), /Kept the review worktree .*: an in-depth review is running/);
    assert.ok(w.git.worktrees.some((x) => x.path === review));
    assert.ok(busy.removed.includes(`Removed the worktree ${chat} and the local branch bugfix/ABC-8-chat (merged in #8)`));
    assert.ok(w.notes.includes(`ABC-8: Removed the worktree ${chat} and the local branch bugfix/ABC-8-chat (merged in #8)`));

    w.reviewRunning = false;
    const s = await cleanupMerged(w.ports);
    assert.deepEqual(s.removed, [`Removed the review worktree ${review} (#7 merged)`]);
    assert.ok(w.git.writes().includes(`${MAIN}: worktree remove --force ${review}`), 'a review copy is removed forced, its check output with it');
    assert.ok(!w.git.writes().some((c) => c.includes('--force') && !c.includes('jobs-review-')), 'nothing else is ever forced');
    assert.ok(w.notes.includes(`ABC-9: Removed the review worktree ${review} (#7 merged)`));
    assert.ok(w.git.worktrees.some((x) => x.path === mine), 'a worktree J.O.B.S neither recorded nor guarded is not touched');
    assert.ok(!w.git.writes().some((c) => c.includes('ABC-10')));
  } finally {
    w.done();
  }
});

test('a Merge click cleans only that ticket', async () => {
  const w = world();
  try {
    w.git.addWorktree(WT, BR);
    w.git.remotes.set(BR, H);
    w.git.merged.add(BR);
    w.prs.set(BR, [{ number: 5, state: 'merged', headSha: H }]);
    await recordRun(w);
    assert.deepEqual((await cleanupMerged(w.ports, { key: 'ABC-2' })).removed, []);
    assert.equal((await cleanupMerged(w.ports, { key: 'abc-1' })).removed.length, 1);
  } finally {
    w.done();
  }
});

test('the cleanup\'s git shapes: --force only for a review\'s jobs-review-* copy, no other command', () => {
  assert.equal(cleanupGitRefusal(['worktree', 'remove', '/x']), undefined);
  assert.equal(cleanupGitRefusal(['worktree', 'remove', '--force', '/T/jobs-review-o-app-7-abcdef1-xyz12']), undefined);
  assert.ok(cleanupGitRefusal(['worktree', 'remove', '--force', '/x']));
  assert.ok(cleanupGitRefusal(['worktree', 'remove', '--force', '/T/jobs-review-x/../app']));
  assert.ok(cleanupGitRefusal(['worktree', 'remove', '--force']));
  assert.ok(cleanupGitRefusal(['branch', '-D', '--force']));
  assert.ok(cleanupGitRefusal(['reset', '--hard']));
  assert.ok(cleanupGitRefusal(['push', 'origin', ':feature/x']));
});

test('the planner: a branch checked out in another working tree stays; a worktree on another branch stays', () => {
  const base = { branch: BR, localHead: H, remoteHead: H, onRemote: true, prs: [{ number: 1, state: 'merged' as const, headSha: H }], running: false };
  assert.deepEqual(planBranch({ ...base, checkedOutAt: '/elsewhere' }), { act: 'skip', why: `${BR} is checked out in /elsewhere` });
  const wt = { path: WT, exists: true, registered: true, main: false, onBranch: 'other', dirty: [] };
  assert.match((planBranch({ ...base, worktree: wt }) as { why: string }).why, /is on other, not on feature\/ABC-1-x/);
  assert.equal(planBranch({ ...base, worktree: { ...wt, onBranch: BR } }).act, 'remove');
});

test('Every git write of the cleanup (worktree remove, prune, branch -d/-D) runs under the repository lock', async () => {
  const w = world();
  try {
    const review = '/fake/T/jobs-review-o-app-7-abcdef1-xyz12';
    w.git.addWorktree(review, undefined);
    w.reviewPrs.set(7, { number: 7, state: 'merged', headSha: H, key: 'ABC-9' });
    w.git.addWorktree(WT, BR);
    w.git.remotes.set(BR, H);
    w.git.merged.add(BR);
    w.prs.set(BR, [{ number: 1, state: 'merged', headSha: H }]);
    await recordRun(w);
    await cleanupMerged(w.ports);
    assert.ok(w.git.lockHeld.length >= 4, `git writes seen: ${w.git.lockHeld.length}`);
    assert.ok(w.git.lockHeld.every(Boolean), 'the lock was held during every git write');
  } finally {
    w.done();
  }
});

test('A review copy another window may still use is kept; an owner marker decides, no marker falls back to age, anything unknown is kept', async () => {
  const w = world();
  try {
    const review = '/fake/T/jobs-review-o-app-7-abcdef1-xyz12';
    w.git.addWorktree(review, undefined);
    w.reviewPrs.set(7, { number: 7, state: 'merged', headSha: H, key: 'ABC-9' });
    w.elsewhere.add(review);
    const kept = await cleanupMerged(w.ports);
    assert.match(kept.kept.join('\n'), /Kept the review worktree .*: another window's review may still be using it/);
    assert.ok(w.git.worktrees.some((x) => x.path === review));
    assert.ok(!w.git.writes().some((c) => c.includes(review)), 'nothing forced');
    w.elsewhere.clear();
    const gone = await cleanupMerged(w.ports);
    assert.equal(gone.removed.length, 1);
  } finally {
    w.done();
  }
  assert.deepEqual(planReview({ path: 'p', exists: true, pr: { number: 1, state: 'merged' }, reviewRunning: false, inUseElsewhere: true }).act, 'skip');
  // the default check, on real files
  const dir = mkdtempSync(join(tmpdir(), 'jobs-owner-'));
  try {
    const wt = join(dir, 'jobs-review-x');
    const { mkdirSync, writeFileSync, utimesSync } = await import('node:fs');
    mkdirSync(wt);
    const now = Date.now();
    assert.equal(await reviewInUseElsewhere(wt, now), true, 'no marker, young folder: unknown, kept');
    assert.equal(await reviewInUseElsewhere(wt, now + 3 * 3_600_000), false, 'no marker, older than the floor: free');
    writeFileSync(reviewOwnerFile(wt), '424242');
    assert.equal(await reviewInUseElsewhere(wt, now, () => true), true, 'owner alive');
    assert.equal(await reviewInUseElsewhere(wt, now, () => false), false, 'owner dead');
    writeFileSync(reviewOwnerFile(wt), String(process.pid));
    assert.equal(await reviewInUseElsewhere(wt, now, () => true), false, "this window's own marker is the reviewRunning port's business");
    writeFileSync(reviewOwnerFile(wt), 'garbage');
    assert.equal(await reviewInUseElsewhere(wt, now), true, 'unreadable owner: kept');
    assert.equal(await reviewInUseElsewhere(join(dir, 'missing')), true, 'folder unreadable: kept');
    void utimesSync;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a commit made on the branch after its pull request was checked keeps the branch', async () => {
  const w = world();
  try {
    w.git.addWorktree(WT, BR);
    w.prs.set(BR, [{ number: 5, state: 'merged', headSha: H }]);
    await recordRun(w);
    const run = w.ports.runner.run;
    w.ports.runner.run = async (cmd, args, opts) => {
      const r = await run(cmd, args, opts);
      if (args[0] === 'branch' && args[1] === '-d') w.git.heads.set(BR, H2); // someone commits right then
      return r;
    };
    const s = await cleanupMerged(w.ports);
    assert.ok(w.git.heads.has(BR));
    assert.match(s.kept.join('\n'), /it has a new commit since its pull request was checked/);
  } finally {
    w.done();
  }
});
