// C1 M1: "not a git repository" (exit 128) is not "detached HEAD" (`symbolic-ref -q` exit 1), and the branch is read from the FULL ref.
// Field: the workspace folder was a parent of checkouts, `symbolic-ref` exited 128 and every non-zero exit was taken for a detached HEAD;
// a branch and a tag both named `main` gave `heads/main` with `--short`.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { checkTicketBranch } from './branchGuard.js';
import { branchStateFrom, NOT_A_REPO_MESSAGE, PipelineGit, pipelineGitRefusal, untrackedDiff } from './gitOps.js';
import { setupBranch } from './setup.js';

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function repo(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-c1-git-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'dev@example.invalid');
  git(dir, 'config', 'user.name', 'Dev');
  git(dir, 'config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'ABC-1 initial');
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('branchStateFrom: 128 is not a repo, 1 is detached, 0 is a branch with refs/heads/ stripped', () => {
  assert.deepEqual(branchStateFrom({ code: 128, stdout: '', stderr: 'fatal: not a git repository (or any of the parent directories): .git' }), { kind: 'notRepo' });
  assert.deepEqual(branchStateFrom({ code: 1, stdout: '', stderr: '' }), { kind: 'detached' });
  assert.deepEqual(branchStateFrom({ code: 0, stdout: 'refs/heads/feature/ABC-1-x\n', stderr: '' }), { kind: 'branch', name: 'feature/ABC-1-x' });
  assert.deepEqual(branchStateFrom({ code: 0, stdout: 'refs/heads/heads/main\n', stderr: '' }), { kind: 'branch', name: 'heads/main' }, 'only the leading refs/heads/ is stripped');
  assert.throws(() => branchStateFrom({ code: 2, stdout: '', stderr: 'boom' }), /exit 2/);
});

test('a folder that is not a checkout is "not a repo", never "detached"', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-c1-parent-'));
  try {
    const g = new PipelineGit(new NodeCommandRunner(), dir);
    assert.deepEqual(await g.currentBranch(), { kind: 'notRepo' });
    const check = await checkTicketBranch(g);
    assert.equal(check.ok, false);
    assert.equal(check.ok ? '' : check.reason, NOT_A_REPO_MESSAGE);
    assert.doesNotMatch(check.ok ? '' : check.reason, /detached/);
    const setup = await setupBranch({ git: g, trace: () => undefined, branchName: async () => 'feature/ABC-1-x' });
    assert.equal(setup.ok, false);
    assert.match(setup.ok ? '' : setup.reason, /not a git checkout/);
    assert.doesNotMatch(setup.ok ? '' : setup.reason, /detached/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a real detached HEAD is still detached', async () => {
  const { dir, done } = repo();
  try {
    git(dir, 'checkout', '-q', '--detach');
    assert.deepEqual(await new PipelineGit(new NodeCommandRunner(), dir).currentBranch(), { kind: 'detached' });
  } finally {
    done();
  }
});

test('a branch and a tag both named main read as main, not heads/main', async () => {
  const { dir, done } = repo();
  try {
    git(dir, 'tag', 'main');
    assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'heads/main', 'the field trap: --short is ambiguous here');
    assert.deepEqual(await new PipelineGit(new NodeCommandRunner(), dir).currentBranch(), { kind: 'branch', name: 'main' });
  } finally {
    done();
  }
});

test('the symbolic-ref shapes on the allow-list are the full-ref ones', () => {
  assert.equal(pipelineGitRefusal(['symbolic-ref', '-q', 'HEAD']), undefined);
  assert.equal(pipelineGitRefusal(['symbolic-ref', 'refs/remotes/origin/HEAD']), undefined);
  assert.match(pipelineGitRefusal(['symbolic-ref', '--short', '-q', 'HEAD']) ?? '', /not on the pipeline-commit allow-list/);
  assert.match(pipelineGitRefusal(['symbolic-ref', 'HEAD', 'refs/heads/x']) ?? '', /not on the pipeline-commit allow-list/);
});

test('the default branch comes from origin/HEAD with the full ref stripped', async () => {
  const { dir, done } = repo();
  try {
    git(dir, 'branch', '-m', 'main', 'trunk-x');
    git(dir, 'update-ref', 'refs/remotes/origin/trunk-x', 'HEAD');
    git(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk-x');
    assert.equal(await new PipelineGit(new NodeCommandRunner(), dir).defaultBranch(), 'trunk-x');
  } finally {
    done();
  }
});

// The pipeline git files must not form a require cycle (a value import of gitOps.ts into branchGuard.ts did: ERR_REQUIRE_CYCLE_MODULE
// from live/allowList.ts killed the sandbox scenarios at start). Loaded the way the headless CLI loads them (tsx's ESM loader, as
// sandbox/lib/jobs-entry.mjs does), in a fresh process, in each entry order.
test('allowList, gitOps and branchGuard load in a fresh process in any order, with no require cycle', () => {
  const jobs = join(__dirname, '..', '..', '..', '..');
  // the headless CLI's own tsx when its dependencies are installed, else the extension's (the same package): the source copy
  // ships without node_modules, and only the extension's are restored by default.
  const tsxFrom = existsSync(join(jobs, 'headless', 'node_modules', 'tsx')) ? join(jobs, 'headless', 'package.json') : join(jobs, 'extension', 'package.json');
  const mods = [join(__dirname, '..', '..', 'live', 'allowList.ts'), join(__dirname, 'gitOps.ts'), join(__dirname, 'branchGuard.ts')];
  const orders = [mods, [mods[1]!, mods[2]!, mods[0]!], [mods[2]!, mods[1]!, mods[0]!]];
  for (const order of orders) {
    const code = [
      "import { createRequire } from 'node:module';",
      "import { pathToFileURL } from 'node:url';",
      `const req = createRequire(${JSON.stringify(tsxFrom)});`,
      "const tsx = req.resolve('tsx/esm/api').replace(/\\.cjs$/, '.mjs');",
      "const { register } = await import(pathToFileURL(tsx).href);",
      'register();',
      // and the CommonJS hook, as headless/bin/jobs.mjs now does (the sources' own imports are `require` calls).
      "req('tsx/cjs/api').register();",
      ...order.map((m) => `await import(${JSON.stringify(pathToFileURL(m).href)});`),
    ].join('\n');
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', cwd: jobs });
    assert.equal(r.status, 0, `${order.map((m) => m.split(/[\\/]/).pop()).join(' -> ')}: ${r.stderr.slice(0, 500)}`);
    assert.doesNotMatch(r.stderr, /ERR_REQUIRE_CYCLE_MODULE/);
  }
});

test('An untracked file reaches review with the real line count in its hunk header, and git accepts the patch', async () => {
  const r = repo();
  try {
    writeFileSync(join(r.dir, 'notes.md'), 'one\ntwo\nthree\n');
    const diff = await new PipelineGit(new NodeCommandRunner(), r.dir).pendingDiff();
    assert.match(diff, /@@ -0,0 \+1,3 @@\n\+one\n\+two\n\+three\n/);
    assert.doesNotMatch(diff, /@@ -0,0 \+1 @@/);
    rmSync(join(r.dir, 'notes.md'));
    writeFileSync(join(r.dir, 'p.diff'), diff);
    git(r.dir, 'apply', '--check', 'p.diff');
  } finally {
    r.done();
  }
  assert.match(untrackedDiff('a.txt', 'only'), /@@ -0,0 \+1 @@\n\+only\n\\ No newline at end of file\n$/);
  assert.doesNotMatch(untrackedDiff('empty.txt', ''), /@@/, 'an empty file has no hunk');
});
