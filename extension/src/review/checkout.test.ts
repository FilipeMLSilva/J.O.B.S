// J6 (Stage F, F4): the checkers read the ticket's checkout, read-only. A verifier given only repo-relative paths
// reported "source files were not accessible"; the review draft is now handed the checkout path(s) and the
// current text of the files its diff touches, through a reader that cannot write and cannot leave its roots.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ScriptedSidecar } from '../inbox/fakePorts.js';
import { FakeTicketSource } from '../live/fakePorts.js';
import { CheckoutReader, checkoutContext, diffPaths, globToRegExp, MAX_VIEW_CHARS } from './checkout.js';
import { ReviewEngine, type ReviewUi } from './engine.js';

function checkout(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-f4-checkout-'));
  mkdirSync(join(dir, 'src', 'deep'), { recursive: true });
  mkdirSync(join(dir, '.git'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(dir, 'src', 'limit.ts'), 'export const limit = 100;\r\nexport function over(n: number) { return n > limit; }\r\n');
  writeFileSync(join(dir, 'src', 'deep', 'health.ts'), 'export const ok = true;\n');
  writeFileSync(join(dir, 'README.md'), '# widget-app\n');
  writeFileSync(join(dir, '.git', 'config'), '[core]\n');
  writeFileSync(join(dir, 'node_modules', 'x', 'index.js'), 'limit\n');
  writeFileSync(join(dir, 'blob.bin'), Buffer.from([0, 1, 2, 3]));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test('view reads a file by repo-relative path (either slash) and by absolute path inside the checkout', async () => {
  const { dir, done } = checkout();
  try {
    const r = new CheckoutReader([dir]);
    const rel = await r.view('src/limit.ts');
    assert.ok(rel.ok && rel.content.includes('export const limit = 100;') && rel.path === 'src/limit.ts');
    assert.ok((await r.view('src\\deep\\health.ts')).ok, 'a Windows-style path reads the same file');
    const abs = await r.view(join(dir, 'src', 'limit.ts'));
    assert.ok(abs.ok && abs.path === 'src/limit.ts');
    assert.equal((await r.view('src/nope.ts')).ok, false);
  } finally {
    done();
  }
});

test('view and grep stay inside the checkout: no .., no .git, no absolute path elsewhere, no binary files', async () => {
  const { dir, done } = checkout();
  const outside = mkdtempSync(join(tmpdir(), 'jobs-f4-outside-'));
  try {
    writeFileSync(join(outside, 'secret.txt'), 'not yours\n');
    const r = new CheckoutReader([dir]);
    const reasons = await Promise.all(['../x', 'src/../../x', '.git/config', 'src/.GIT/x', join(outside, 'secret.txt'), 'blob.bin', ''].map((p) => r.view(p)));
    for (const v of reasons) assert.equal(v.ok, false);
    assert.match((reasons[0] as { reason: string }).reason, /climbs out/);
    assert.match((reasons[2] as { reason: string }).reason, /\.git/);
    assert.match((reasons[5] as { reason: string }).reason, /binary/);
    assert.deepEqual(await r.grep('core'), [], '.git is never searched');
    assert.deepEqual(await r.glob('**/index.js'), [], 'build output and node_modules are skipped');
    let linked = true;
    try {
      symlinkSync(outside, join(dir, 'link'), 'junction');
    } catch {
      linked = false; // no permission to link on this machine: the confinement above still holds
    }
    if (linked) {
      const via = await r.view('link/secret.txt');
      assert.equal(via.ok, false);
      assert.match((via as { reason: string }).reason, /outside the checkout/);
    }
  } finally {
    rmSync(outside, { recursive: true, force: true });
    done();
  }
});

test('glob and grep find files and lines; a long file is cut at the view cap', async () => {
  const { dir, done } = checkout();
  try {
    writeFileSync(join(dir, 'big.txt'), 'x'.repeat(MAX_VIEW_CHARS + 50));
    const r = new CheckoutReader([dir]);
    assert.deepEqual(await r.glob('src/**/*.ts'), ['src/deep/health.ts', 'src/limit.ts']);
    assert.deepEqual(await r.glob('*.md'), ['README.md']);
    assert.deepEqual(await r.grep('limit', { glob: 'src/**' }), ['src/limit.ts:1: export const limit = 100;', 'src/limit.ts:2: export function over(n: number) { return n > limit; }']);
    assert.deepEqual(await r.grep('limit(', { glob: '**/limit.ts' }), [], 'an invalid pattern is searched as plain text');
    const big = await r.view('big.txt');
    assert.ok(big.ok && big.truncated && big.content.length === MAX_VIEW_CHARS);
    const deep = globToRegExp('a/**/b.ts');
    assert.ok(deep.test('a/b.ts') && deep.test('a/x/y/b.ts') && !deep.test('a/b.tsx') && !deep.test('ab.ts'));
  } finally {
    done();
  }
});

test('several checkouts are searched together, and each file reads from the root that holds it', async () => {
  const a = checkout();
  const b = checkout();
  try {
    writeFileSync(join(b.dir, 'only-in-b.ts'), 'b\n');
    const r = new CheckoutReader([a.dir, b.dir]);
    assert.equal(r.paths.length, 2);
    assert.ok((await r.view('only-in-b.ts')).ok);
    assert.ok((await r.view('src/limit.ts')).ok);
  } finally {
    a.done();
    b.done();
  }
});

test('the reader has no way to write: no write, delete, rename, process or network API anywhere in it', () => {
  const code = readFileSync(join(__dirname, 'checkout.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const re of [/writeFile|appendFile|createWriteStream|unlink|rmSync|\brm\(|\brename\(|mkdir|copyFile|chmod|\btruncate\(|symlink\(/, /child_process|execSync|execFile|spawn|fetch\(|https?:/]) assert.ok(!re.test(code), `checkout.ts matches ${re}`);
});

test('diffPaths lists the touched files; checkoutContext hands over the paths and the current text of those files', async () => {
  const { dir, done } = checkout();
  try {
    const diff = ['diff --git a/src/limit.ts b/src/limit.ts', '--- a/src/limit.ts', '+++ b/src/limit.ts', '@@', '+x', '--- /dev/null', '+++ b/src/deep/health.ts', '+++ b/gone.ts', ''].join('\n');
    assert.deepEqual(diffPaths(diff), ['src/limit.ts', 'src/deep/health.ts', 'gone.ts']);
    const ctx = await checkoutContext(new CheckoutReader([dir]), diff);
    assert.deepEqual(ctx.checkoutRoots, [dir]);
    assert.deepEqual(ctx.checkoutFiles.map((f) => f.path), ['src/limit.ts', 'src/deep/health.ts'], 'a file that is not in the checkout is left out, not an error');
    assert.match(ctx.checkoutFiles[0]!.content, /export const limit = 100;/);
  } finally {
    done();
  }
});

test('the review draft carries the checkout path and files to the sidecar, and still posts nothing', async () => {
  const { dir, done } = checkout();
  try {
    const ui: ReviewUi = { info() {}, warn() {}, error() {}, approvalWaiting() {} };
    const sidecar = new ScriptedSidecar({ 'review/draft': { status: 'awaiting_approval', decisionId: 'd1' } });
    const posts: unknown[] = [];
    const engine = new ReviewEngine({
      sidecar,
      degraded: () => undefined,
      ui,
      storagePath: '/tmp/x',
      tickets: new FakeTicketSource({ id: 'ABC-1', title: 'Limiter', description: '## Acceptance Criteria\n- a', repo: 'o/r', labels: [] }),
      diffs: { diff: async () => '--- a/src/limit.ts\n+++ b/src/limit.ts\n+x\n' },
      poster: { post: async (r) => void posts.push(r) },
      checkout: new CheckoutReader([dir]),
    });
    const r = await engine.review({ repo: 'o/r', number: 4, key: 'ABC-1' });
    assert.equal(r.kind, 'awaiting_approval');
    const sent = sidecar.calls[0]!.params as { checkoutRoots: string[]; checkoutFiles: { path: string }[] };
    assert.deepEqual(sent.checkoutRoots, [dir]);
    assert.deepEqual(sent.checkoutFiles.map((f) => f.path), ['src/limit.ts']);
    assert.equal(posts.length, 0);
  } finally {
    done();
  }
});
