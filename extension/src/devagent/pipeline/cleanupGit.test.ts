// The cleanup deletes folders and branches, and until now it was only ever run against a fake git. Here it runs against the real one: a bare origin,
// a checkout and a worktree per ticket, with what GitHub would answer. What has to go goes; whatever holds work nobody merged is still there, byte for byte.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { cleanupMerged, type PrFact } from './cleanup.js';
import { SetupState } from './setup.js';

test('the merged-branch cleanup on a real repository: a squash merge goes, and nothing that holds unmerged work does', { timeout: 120_000 }, async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jobs-cleanup-git-')));
  try {
    const main = join(root, 'app');
    const git = (cwd: string, ...args: string[]): string =>
      execFileSync('git', ['-c', 'user.name=Ana Exemplo', '-c', 'user.email=ana@example.test', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
    const commit = (cwd: string, file: string, text: string): string => (writeFileSync(join(cwd, file), text), git(cwd, 'add', '-A'), git(cwd, 'commit', '-qm', file), git(cwd, 'rev-parse', 'HEAD'));
    git(root, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
    git(root, 'init', '-q', '-b', 'main', 'app');
    commit(main, 'readme.md', 'hello\n');
    git(main, 'remote', 'add', 'origin', join(root, 'origin.git'));
    git(main, 'push', '-q', '-u', 'origin', 'main');
    git(main, 'remote', 'set-head', 'origin', 'main');

    const state = async (key: string): Promise<SetupState> => new SetupState(join(root, 'storage'), key);
    const prs = new Map<string, PrFact[]>();
    /** A ticket's worktree with one pushed commit, and its pull request as GitHub has it. */
    const ticket = async (n: number, pr: PrFact['state']): Promise<{ key: string; branch: string; wt: string; head: string }> => {
      const t = { key: `ABC-${n}`, branch: `feature/ABC-${n}-x`, wt: join(root, `app-ABC-${n}`) };
      git(main, 'worktree', 'add', '-q', '-b', t.branch, t.wt, 'main');
      const head = commit(t.wt, `t${n}.txt`, `work of ${n}\n`);
      git(t.wt, 'push', '-q', '-u', 'origin', t.branch);
      prs.set(t.branch, [{ number: n, state: pr, headSha: head }]);
      await (await state(t.key)).record('o/app', t.branch, t.wt);
      return { ...t, head };
    };
    /** GitHub's squash merge with "delete branch on merge": one new commit on main, and the branch is gone there. */
    const squash = (t: { branch: string; key: string }): void => {
      git(main, 'merge', '-q', '--squash', t.branch);
      git(main, 'commit', '-qm', `${t.key} squashed`);
      git(main, 'push', '-q', 'origin', 'main');
      git(main, 'push', '-q', 'origin', '--delete', t.branch);
    };

    const squashed = await ticket(1, 'merged');
    squash(squashed);
    const later = await ticket(2, 'merged');
    squash(later);
    const extra = commit(later.wt, 'later.txt', 'written after the merge\n');
    const open = await ticket(3, 'open');
    const dirty = await ticket(4, 'merged');
    squash(dirty);
    writeFileSync(join(dirty.wt, 'note.txt'), 'not committed\n');
    const plain = await ticket(5, 'merged');
    git(main, 'merge', '-q', '--no-ff', '-m', 'merge 5', plain.branch);
    git(main, 'push', '-q', 'origin', 'main');
    const closed = await ticket(6, 'closed');
    git(main, 'push', '-q', 'origin', '--delete', closed.branch); // closed without a merge, and the branch deleted on GitHub: only this clone has the work
    git(main, 'fetch', '-q', '--prune');

    const notes: string[] = [];
    const pass = () =>
      cleanupMerged({
        runner: new NodeCommandRunner(),
        storagePath: join(root, 'storage'),
        checkouts: async () => [{ path: main, name: 'o/app', key: 'o/app' }],
        prsOfBranch: async (_url, branch) => prs.get(branch),
        pr: async () => undefined,
        running: () => false,
        reviewRunning: () => false,
        protectedBranches: [],
        note: (k, line) => notes.push(`${k}: ${line}`),
        trace: () => undefined,
      });
    const first = await pass();

    const has = (b: string): boolean => git(main, 'branch', '--list', b) !== '';
    for (const t of [squashed, plain]) assert.deepEqual([existsSync(t.wt), has(t.branch)], [false, false], `${t.key} was merged: its folder and branch go`);
    for (const t of [later, open, dirty, closed]) assert.deepEqual([existsSync(t.wt), has(t.branch)], [true, true], `${t.key} stays: ${notes.join(' | ')}`);
    assert.equal(git(later.wt, 'rev-parse', 'HEAD'), extra);
    assert.equal(readFileSync(join(dirty.wt, 'note.txt'), 'utf8'), 'not committed\n');
    assert.deepEqual([first.removed.length, first.kept.length, first.waiting], [2, 3, 1]);
    assert.match(notes.find((n) => n.startsWith('ABC-2'))!, /commits that are not on the remote/);
    assert.match(notes.find((n) => n.startsWith('ABC-4'))!, /uncommitted changes \(note\.txt\)/);
    assert.equal(git(main, 'status', '--porcelain'), '', 'the person\'s own checkout is as it was');
    assert.equal(git(main, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');

    const again = await pass();
    assert.deepEqual([again.removed, existsSync(later.wt), existsSync(dirty.wt)], [[], true, true], 'a second pass changes nothing');
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
