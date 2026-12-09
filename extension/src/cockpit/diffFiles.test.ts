//

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseDiffFiles, parseNumstat } from './diffFiles.js';

const DIFF = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1..2 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1,3 +1,4 @@',
  ' keep',
  '-old',
  '+new',
  '+added',
  '--- not a header inside a hunk: a removed line that starts with dashes',
  'diff --git a/docs/b.md b/docs/b.md',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/docs/b.md',
  '@@ -0,0 +1,2 @@',
  '+# B',
  '+text',
  'diff --git a/old.txt b/old.txt',
  'deleted file mode 100644',
  '--- a/old.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-gone',
  'diff --git a/img.png b/img.png',
  'Binary files a/img.png and b/img.png differ',
].join('\r\n');

test('each file of a unified diff with its +added and -removed lines, in order; a binary file is 0 / 0', () => {
  const files = parseDiffFiles(DIFF);
  assert.deepEqual(
    files.map((f) => [f.path, f.added, f.removed]),
    [
      ['src/a.ts', 2, 2],
      ['docs/b.md', 2, 0],
      ['old.txt', 0, 1],
      ['img.png', 0, 0],
    ],
  );
  assert.ok(files[0]!.patch.startsWith('diff --git a/src/a.ts b/src/a.ts\n'));
  assert.ok(!files[0]!.patch.includes('docs/b.md'), 'a file\'s patch is its own part only');
  assert.deepEqual(parseDiffFiles(''), []);
});

test('A run worktree\'s `git diff --numstat` as the Diff tab\'s files (renames by their new path, binaries 0/0)', () => {
  assert.deepEqual(parseNumstat('12\t3\tsrc/a.ts\n-\t-\timg/logo.png\n4\t4\tsrc/{old.ts => new.ts}\n1\t0\tdocs/a.md => docs/b.md\n\n'), [
    { path: 'src/a.ts', added: 12, removed: 3 },
    { path: 'img/logo.png', added: 0, removed: 0 },
    { path: 'src/new.ts', added: 4, removed: 4 },
    { path: 'docs/b.md', added: 1, removed: 0 },
  ]);
});

