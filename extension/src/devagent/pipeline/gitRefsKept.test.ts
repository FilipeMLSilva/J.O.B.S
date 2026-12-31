// The default branch and the merge base are asked of git once and kept while the repository's ref files are the same (one run asked for them over twenty
// times). What is kept must never outlive the commit, fetch, merge, rebase or switch that changes the answer: in the folder and in a worktree of it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import '../../testEnv.js';
import type { CommandRunner } from '../../wizard/ports.js';
import { PipelineGit } from './gitOps.js';

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', ['-c', 'user.email=d@example.invalid', '-c', 'user.name=D', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const commit = (cwd: string, file: string): void => {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', `ABC-1 ${file}`);
};

test('merge base and default branch: asked once while nothing moved, asked again after every move that can change them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'jobs-refs-'));
  try {
    const bare = join(root, 'origin.git');
    const seed = join(root, 'seed');
    const dir = join(root, 'work');
    git(root, 'init', '-q', '--bare', '-b', 'main', bare);
    git(root, 'clone', '-q', bare, seed);
    commit(seed, 'one');
    git(seed, 'push', '-q', 'origin', 'HEAD:main');
    git(root, 'clone', '-q', bare, dir);
    const tree = join(root, 'tree');
    git(dir, 'worktree', 'add', '-q', '-b', 'feature/ABC-1-x', tree, 'origin/main');
    let asked: string[] = [];
    const runner: CommandRunner = {
      run: async (command, args, opts) => {
        asked.push(args[0]!);
        const r = spawnSync(command, [...args], { cwd: opts?.cwd, encoding: 'utf8', windowsHide: true });
        return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
      },
    };
    const g = new PipelineGit(runner, tree);
    /** The files the branch changed (they hang on the merge base), checked against a git that keeps nothing; and how often the base was asked. */
    const look = async (): Promise<{ files: string[]; base: number; head: number }> => {
      asked = [];
      const files = (await g.filesChanged()).sort();
      const n = { base: asked.filter((a) => a === 'merge-base').length, head: asked.filter((a) => a === 'symbolic-ref').length };
      const fresh = git(tree, 'diff', '--name-only', git(tree, 'merge-base', 'origin/main', 'HEAD'), 'HEAD').split('\n').filter(Boolean).sort();
      assert.deepEqual(files, fresh, 'the kept answer is the one git gives now');
      return { files, ...n };
    };
    assert.deepEqual(await look(), { files: [], base: 1, head: 1 });
    assert.deepEqual(await look(), { files: [], base: 0, head: 0 }, 'nothing moved: git is not asked again');
    commit(tree, 'two');
    assert.deepEqual((await look()).files, ['two']);
    commit(seed, 'three');
    git(seed, 'push', '-q', 'origin', 'HEAD:main');
    git(dir, 'fetch', '-q', 'origin');
    assert.equal((await look()).base, 1, 'a fetch made in the other folder is noticed');
    git(tree, 'merge', '-q', '--no-edit', 'origin/main');
    assert.deepEqual((await look()).files, ['two'], 'after merging the base, its commits are not the branch\'s own work');
    git(tree, 'switch', '-q', '-c', 'feature/ABC-2-y', 'origin/main');
    assert.deepEqual((await look()).files, []);
    git(tree, 'pack-refs', '--all');
    commit(tree, 'four');
    assert.deepEqual((await look()).files, ['four']);
    git(tree, 'reset', '-q', '--hard', 'origin/main');
    assert.deepEqual((await look()).files, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
