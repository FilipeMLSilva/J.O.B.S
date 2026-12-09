//

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { discoverCheckouts, nodeDiscoverFs } from './repoDiscover.js';

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
}

test('a linked worktree (J.O.B.S\'s own <repo>-worktrees/<branch>, or one the person made) stands for its main checkout, once', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'jobs-disc-')));
  try {
    const main = join(root, 'widget-app');
    mkdirSync(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'config', 'user.email', ['dev', 'example.invalid'].join('@'));
    git(main, 'config', 'user.name', 'Dev');
    git(main, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(main, 'README.md'), 'x\n');
    git(main, 'add', '-A');
    git(main, 'commit', '-q', '-m', 'ABC-1 initial');
    git(main, 'remote', 'add', 'origin', 'https://example.invalid/acme/widget-app.git');
    mkdirSync(join(root, 'widget-app-worktrees'));
    git(main, 'worktree', 'add', '-q', join(root, 'widget-app-worktrees', 'feature-ABC-2-x'), '-b', 'feature/ABC-2-x');

    assert.equal(await nodeDiscoverFs.mainCheckoutOf!(join(root, 'widget-app-worktrees', 'feature-ABC-2-x')), main);
    assert.equal(await nodeDiscoverFs.mainCheckoutOf!(main), undefined, 'a main checkout has a .git directory');

    const found = await discoverCheckouts({ folders: [root], routing: [] }, new NodeCommandRunner());
    assert.deepEqual(
      found.map((c) => [c.path, c.name]),
      [[main, 'acme/widget-app']],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a fake file system without mainCheckoutOf keeps the old behaviour', async () => {
  const found = await discoverCheckouts(
    { folders: ['/w'], routing: [] },
    { run: async () => ({ code: 1, stdout: '', stderr: 'no remote' }) } as unknown as NodeCommandRunner,
    { subdirs: async (d) => (d === '/w' ? ['a', 'b'] : []), isCheckout: async (d) => d !== '/w' },
  );
  assert.deepEqual(found.map((c) => c.name).sort(), ['a', 'b']);
});
