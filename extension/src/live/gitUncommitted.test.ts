// The git check behind "only committed docs are facts", against real git.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitUncommitted } from './gitUncommitted.js';

test('gitUncommitted reads git itself: a modified or untracked file is uncommitted, a committed one or a non-repo folder is not', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jobs-uncommitted-')));
  const g = (...a: string[]) => spawnSync('git', a, { cwd: root, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
  try {
    g('init', '-q');
    writeFileSync(join(root, 'kept.md'), 'committed');
    g('add', '.');
    g('commit', '-q', '-m', 'init');
    assert.equal(await gitUncommitted(join(root, 'kept.md')), false);
    writeFileSync(join(root, 'kept.md'), 'changed by a run');
    assert.equal(await gitUncommitted(join(root, 'kept.md')), true);
    writeFileSync(join(root, 'new.md'), 'untracked');
    assert.equal(await gitUncommitted(join(root, 'new.md')), true);
    assert.equal(await gitUncommitted(join(root, 'missing', 'x.md')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
