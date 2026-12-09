// F1a (REVIEW B2): the typecheck counts the errors the change ADDS against the base branch, not the errors in the touched files.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { runConfiguredChecks, sortTypeErrors, type CheckRunner } from './checks.js';

const git = (cwd: string, ...args: string[]): string => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};

async function repo(sub?: string): Promise<{ top: string; root: string }> {
  const top = await fsp.mkdtemp(join(tmpdir(), 'jobs-cb-'));
  git(top, 'init', '-q', '-b', 'main');
  git(top, 'config', 'user.email', 't@example.test');
  git(top, 'config', 'user.name', 't');
  git(top, 'config', 'commit.gpgsign', 'false');
  const root = sub ? join(top, sub) : top;
  await fsp.mkdir(root, { recursive: true });
  await fsp.writeFile(join(root, 'package.json'), '{"scripts":{"typecheck":"tsc --noEmit"}}');
  git(top, 'add', '-A');
  git(top, 'commit', '-q', '-m', 'base');
  git(top, 'switch', '-q', '-c', 'feature');
  return { top, root };
}

/** A runner whose output depends on where it runs: the head checkout, or the base worktree. */
function runnerOf(headCwd: string, head: string, base: string | undefined, calls: string[] = []): CheckRunner {
  return {
    run: async (_c, cwd) => {
      const isHead = resolve(cwd) === resolve(headCwd);
      calls.push(isHead ? 'head' : 'base');
      const output = isHead ? head : (base ?? '');
      return { code: output.includes('error TS') ? 2 : 0, output, timedOut: false, ms: 1 };
    },
  };
}
const TC = { typecheck: 'npm run typecheck', source: 'x' } as const;

test('B2: a changed export with a broken caller in an UNTOUCHED file fails the typecheck', async () => {
  const { top, root } = await repo();
  try {
    const runner = runnerOf(root, 'src/caller.ts(10,5): error TS2345: Argument of type string is not assignable to number.', '');
    const res = await runConfiguredChecks(TC, root, runner, 1000, { changed: ['src/lib.ts'] });
    assert.equal(res.ok, false, res.text);
    assert.match(res.failure!.detail, /src\/caller\.ts\(10,5\): error TS2345/);
    assert.match(res.failure!.detail, /new error/);
  } finally {
    await fsp.rm(top, { recursive: true, force: true });
  }
});

test('B2: an error that is already on the base (any line) is ignored, and the base is typechecked once per run and repo, then removed', async () => {
  const { top, root } = await repo();
  try {
    const calls: string[] = [];
    const cache = new Map();
    const runner = runnerOf(root, 'src/old.ts(40,2): error TS7006: Parameter x implicitly has an any type.', 'src/old.ts(3,9): error TS7006: Parameter x implicitly has an any type.', calls);
    const a = await runConfiguredChecks(TC, root, runner, 1000, { changed: ['src/lib.ts'], baseCache: cache });
    assert.ok(a.ok, a.text);
    assert.doesNotMatch(a.text, /not verified/);
    assert.match(a.text, /no new error/);
    await runConfiguredChecks(TC, root, runner, 1000, { changed: ['src/lib.ts'], baseCache: cache });
    assert.equal(calls.filter((c) => c === 'base').length, 1, 'the base is run once');
    assert.equal(git(top, 'worktree', 'list').split('\n').length, 1, 'the throwaway worktree is removed');
  } finally {
    await fsp.rm(top, { recursive: true, force: true });
  }
});

test('B2: run from a sub-folder, paths still match the base and the changed list (git rev-parse --show-prefix)', async () => {
  const { top, root } = await repo('app');
  try {
    const ok = await runConfiguredChecks(TC, root, runnerOf(root, 'src/a.ts(9,1): error TS2322: bad.', 'src/a.ts(2,1): error TS2322: bad.'), 1000, { changed: ['app/src/b.ts'] });
    assert.ok(ok.ok, ok.text);
    const bad = await runConfiguredChecks(TC, root, runnerOf(root, 'src/a.ts(9,1): error TS2322: bad.\nsrc/c.ts(1,1): error TS2304: Cannot find name y.', 'src/a.ts(2,1): error TS2322: bad.'), 1000, { changed: ['app/src/b.ts'] });
    assert.equal(bad.ok, false);
    assert.match(bad.failure!.detail, /src\/c\.ts/);
    assert.deepEqual(sortTypeErrors('src/x.ts(1,1): error TS2322: bad', ['app/src/x.ts'], 'app/'), { mine: ['src/x.ts(1,1): error TS2322: bad'], others: 0 });
  } finally {
    await fsp.rm(top, { recursive: true, force: true });
  }
});

test('B2: a file-less `error TSnnnn` line is the change\'s unless the base has it too', async () => {
  const { top, root } = await repo();
  try {
    const line = "error TS5083: Cannot read file '/x/tsconfig.json'.";
    const bad = await runConfiguredChecks(TC, root, runnerOf(root, line, ''), 1000, { changed: ['src/lib.ts'] });
    assert.equal(bad.ok, false, bad.text);
    assert.match(bad.failure!.detail, /TS5083/);
    const same = await runConfiguredChecks(TC, root, runnerOf(root, line, line), 1000, { changed: ['src/lib.ts'] });
    assert.ok(same.ok, same.text);
  } finally {
    await fsp.rm(top, { recursive: true, force: true });
  }
});

test('B2: when the base cannot be typechecked the touched-files rule applies and the result says "not verified", never passed', async () => {
  const dir = await fsp.mkdtemp(join(tmpdir(), 'jobs-cb-nogit-'));
  try {
    await fsp.writeFile(join(dir, 'package.json'), '{"scripts":{"typecheck":"tsc --noEmit"}}');
    const out = 'src/old.ts(3,1): error TS2304: Cannot find name x.';
    const res = await runConfiguredChecks(TC, dir, runnerOf(dir, out, undefined), 1000, { changed: ['src/lib.ts'] });
    assert.ok(res.ok, res.text);
    assert.match(res.unverified ?? '', /not verified/);
    assert.match(res.summary.join(';'), /not verified/);
    assert.doesNotMatch(res.summary.join(';'), /: passed/);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('Serving for the Testing agent: a port already answering is a wall, never a success; otherwise it waits for the port, and stop ends it', async () => {
  const { serveAndWait } = await import('./checks.js');
  const busy = await serveAndWait('node -e "0"', process.cwd(), 3999, 2_000, process.env, async () => true);
  assert.deepEqual([busy.ready, busy.detail], [false, 'port 3999 is already in use']);
  let calls = 0;
  const up = await serveAndWait('node -e "setTimeout(() => {}, 20000)"', process.cwd(), 3999, 5_000, process.env, async () => ++calls > 2);
  assert.deepEqual([up.ready, up.detail], [true, 'answering']);
  up.stop();
  const never = await serveAndWait('node -e "0"', process.cwd(), 3999, 1_500, process.env, async () => false);
  assert.match(never.detail, /^nothing answered on port 3999 within 2s$/);
  never.stop();
});
