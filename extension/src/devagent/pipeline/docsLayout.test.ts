//

import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { describeLayout, detectLayout, docPathIn, isDocumentable, layoutOf } from './docsLayout.js';

const SRC = ['src/cart/Cart.tsx', 'src/cart/price.ts', 'src/user/login.ts', 'src/user/login.test.ts', 'package.json', 'README.md'];
const never = async (): Promise<boolean> => false;

test('J.O.B.S\'s own structure: docs/generated with its header', async () => {
  const layout = await detectLayout([...SRC, 'docs/generated/src/cart/price.ts.md'], async (p) => p === 'docs/generated/src/cart/price.ts.md');
  assert.deepEqual(layout, { kind: 'jobs', dir: 'docs/generated' });
  assert.equal(docPathIn(layout!, 'src/user/login.ts'), 'docs/generated/src/user/login.ts.md');
});

test('a docs folder mirroring the sources is adopted as it is: its folder, the source folder it leaves out, its file names', async () => {
  const strip = await detectLayout([...SRC, 'docs/cart/Cart.md', 'docs/cart/price.md', 'docs/user/login.md', 'docs/intro.md'], never);
  assert.deepEqual(strip, { kind: 'mirror', dir: 'docs', strip: 'src/', keepExt: false, matched: 3 });
  assert.equal(docPathIn(strip!, 'src/cart/basket.ts'), 'docs/cart/basket.md');
  assert.equal(docPathIn(strip!, 'scripts/build.ts'), undefined, 'outside the mirrored folder: not covered');
  const keep = await detectLayout([...SRC, 'documentation/src/cart/Cart.tsx.md', 'documentation/src/cart/price.ts.md', 'documentation/src/user/login.ts.md'], never);
  assert.deepEqual(keep, { kind: 'mirror', dir: 'documentation', strip: '', keepExt: true, matched: 3 });
  assert.equal(docPathIn(keep!, 'src/a.ts'), 'documentation/src/a.ts.md');
  assert.match(describeLayout(strip!), /docs\/ \(one document per source file of src\/\)/);
});

test('no structure: a few loose documents, guides that mirror nothing, or a docs/generated with no header and nothing it mirrors', async () => {
  assert.equal(await detectLayout([...SRC, 'docs/guide.md', 'docs/setup.md', 'docs/faq.md'], never), undefined);
  assert.equal(await detectLayout([...SRC, 'docs/cart/Cart.md', 'docs/user/login.md'], never), undefined, 'two matches can be chance');
  assert.equal(await detectLayout(SRC, never), undefined);
});

test('what a document describes: source code, not tests, type declarations or documents', () => {
  assert.ok(isDocumentable('src/cart/price.ts'));
  assert.ok(isDocumentable('ios/App/Login.swift'));
  for (const p of ['src/user/login.test.ts', 'src/__tests__/a.ts', 'tests/a.py', 'src/types.d.ts', 'README.md', 'docs/a.ts', 'package.json']) assert.ok(!isDocumentable(p), p);
});

test('from disk: hidden and build folders are not walked; the header is read from the first line', async () => {
  const root = await fsp.mkdtemp(join(os.tmpdir(), 'jobs-layout-'));
  try {
    for (const [p, t] of [
      ['src/a.ts', 'x'],
      ['node_modules/x/docs/generated/y.md', '<!-- jobs-docs source=y hash=' + 'a'.repeat(64) + ' -->'],
      ['docs/generated/src/a.ts.md', '<!-- jobs-docs source=src/a.ts hash=' + 'b'.repeat(64) + ' -->\n\n# A'],
    ] as const) {
      await fsp.mkdir(join(root, ...p.split('/').slice(0, -1)), { recursive: true });
      await fsp.writeFile(join(root, ...p.split('/')), t);
    }
    assert.deepEqual(await layoutOf(root), { kind: 'jobs', dir: 'docs/generated' });
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

import { changedInDiff, docsGap } from './docsLayout.js';

test('The gate: a changed source whose document the same pull request leaves untouched is a document out of date', () => {
  const diff = [
    'diff --git a/src/cart/price.ts b/src/cart/price.ts\nindex 1..2 100644\n--- a/src/cart/price.ts\n+++ b/src/cart/price.ts\n@@ -1 +1 @@\n-a\n+b',
    'diff --git a/src/cart/basket.ts b/src/cart/basket.ts\nindex 1..2 100644\n--- a/src/cart/basket.ts\n+++ b/src/cart/basket.ts\n@@ -1 +1 @@\n-a\n+b',
    'diff --git a/docs/generated/src/cart/basket.ts.md b/docs/generated/src/cart/basket.ts.md\nindex 1..2 100644',
    'diff --git a/src/old.ts b/src/old.ts\ndeleted file mode 100644\n--- a/src/old.ts\n+++ /dev/null',
    'diff --git a/src/cart/price.test.ts b/src/cart/price.test.ts\nindex 1..2 100644',
  ].join('\n');
  const changes = changedInDiff(diff);
  assert.deepEqual(changes.map((c) => [c.path, c.deleted]), [['src/cart/price.ts', false], ['src/cart/basket.ts', false], ['docs/generated/src/cart/basket.ts.md', false], ['src/old.ts', true], ['src/cart/price.test.ts', false]]);
  assert.deepEqual(docsGap({ kind: 'jobs', dir: 'docs/generated' }, changes), ['src/cart/price.ts'], 'basket has its document in the change; a deleted source and a test need none');
  assert.deepEqual(docsGap({ kind: 'mirror', dir: 'docs', strip: 'src/', keepExt: false, matched: 3 }, [...changes, { path: 'docs/cart/price.md', deleted: false }]), ['src/cart/basket.ts']);
  assert.deepEqual(docsGap({ kind: 'mirror', dir: 'docs', strip: 'src/', keepExt: false, matched: 3 }, [{ path: 'scripts/x.ts', deleted: false }]), [], 'outside the structure: not covered');
});

test('Any language J.O.B.S knows is documentable, and a mirror can live in website/docs as MDX', async () => {
  for (const f of ['app/src/main/kotlin/Offer.kt', 'lib/offer.dart', 'lib/my_app/offer.ex', 'contracts/Token.sol']) assert.ok(isDocumentable(f), f);
  for (const f of ['app/src/test/kotlin/OfferTest.kt', 'lib/offer.g.dart', 'src/Button.stories.tsx', 'website/docs/a.mdx']) assert.ok(!isDocumentable(f), f);
  const files = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'website/docs/a.mdx', 'website/docs/b.mdx', 'website/docs/c.mdx'];
  const layout = await detectLayout(files, async () => false);
  assert.deepEqual(layout, { kind: 'mirror', dir: 'website/docs', strip: 'src/', keepExt: false, matched: 3, ext: 'mdx' });
  assert.equal(docPathIn(layout!, 'src/d.ts'), 'website/docs/d.mdx');
});
