// The junction guard of the base typecheck. The throwaway worktree links the person's `node_modules` in; if that link
// cannot be removed, the recursive delete of the throwaway folder must NOT run (it could follow the link into the person's packages).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { typecheckBase, type GitFn } from './typecheckBase.js';

const gitFn: GitFn = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  return { ok: r.status === 0, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
};
const must = (cwd: string, ...args: string[]): void => assert.ok(gitFn(cwd, args).ok, `git ${args.join(' ')}`);

const exists = (p: string): Promise<boolean> => fsp.lstat(p).then(() => true, () => false);

test('F1a N3: when the node_modules link cannot be unlinked, the person\'s node_modules survives and the throwaway folder is NOT recursively deleted', async () => {
  const top = await fsp.mkdtemp(join(tmpdir(), 'jobs-tb-'));
  let tmp: string | undefined;
  try {
    must(top, 'init', '-q', '-b', 'main');
    must(top, 'config', 'user.email', 't@example.test');
    must(top, 'config', 'user.name', 't');
    must(top, 'config', 'commit.gpgsign', 'false');
    await fsp.writeFile(join(top, 'package.json'), '{"scripts":{"typecheck":"tsc --noEmit"}}');
    must(top, 'add', '-A');
    must(top, 'commit', '-q', '-m', 'base');
    must(top, 'switch', '-q', '-c', 'feature');
    // The person's packages (a temp target, never a real repo), untracked.
    await fsp.mkdir(join(top, 'node_modules', 'left-pad'), { recursive: true });
    await fsp.writeFile(join(top, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;');

    let wtCwd = '';
    const failing = {
      unlink: () => Promise.reject(new Error('EPERM: simulated unlink failure')),
      rmdir: () => Promise.reject(new Error('EPERM: simulated rmdir failure')),
    };
    const res = await typecheckBase(gitFn, top, 'npm run typecheck', async (_c, cwd) => ((wtCwd = cwd), { code: 0, output: '', timedOut: false }), { fs: failing });
    assert.deepEqual(res, { errors: [] });

    tmp = dirname(wtCwd);
    assert.match(tmp, /jobs-base-/);
    assert.ok(await exists(join(top, 'node_modules', 'left-pad', 'index.js')), 'the person\'s node_modules target survives');
    assert.ok(await exists(join(tmp, 'wt', 'node_modules')), 'the link is still there (its unlink failed)');
    assert.ok(await exists(join(tmp, 'wt')), 'the throwaway folder was NOT recursively deleted while a link remained');
  } finally {
    // Test cleanup with the real fs: the link first, then the folders.
    if (tmp) await fsp.unlink(join(tmp, 'wt', 'node_modules')).catch(() => fsp.rmdir(join(tmp!, 'wt', 'node_modules')).catch(() => undefined));
    if (tmp) await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    gitFn(top, ['worktree', 'prune']);
    await fsp.rm(top, { recursive: true, force: true }).catch(() => undefined);
  }
});
