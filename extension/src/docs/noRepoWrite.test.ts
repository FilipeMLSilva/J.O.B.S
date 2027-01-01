// J7 (Stage F, F4): a docs step that regenerates files in the repo and leaves them uncommitted poisons the next
// ticket. J.O.B.S's docs stage writes nothing into the repo, so there is nothing to commit and no stage leaves
// the tree dirty: re-indexing writes its index under the extension's storage folder, and `docs/generate` hands
// the markdown to an untitled editor tab. This test keeps it that way: if the docs stage ever gains a write into
// the workspace, it must commit what it writes under the pipeline's approval rule, and this test is the place
// that fails first.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertWired } from '../testWired.js';

const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
const root = join(__dirname, '..', '..', '..');

// ON PURPOSE (S5 finish): the old pattern matched the bare word 'commit' and so a source LABEL ('code-history', 'commit', 'commits') failed it. A git write is `commit` as the FIRST argument of a git call, or a spelled-out command.
const GIT_WRITE = /\[\s*['"]commit['"]|git\s+(add|commit|push)/;

test('the git-write pattern catches a commit call and lets a label through (both ways)', () => {
  assert.ok(GIT_WRITE.test("run('git', ['commit', '-m', 'x'])"));
  assert.ok(GIT_WRITE.test('git push origin main'));
  assert.ok(!GIT_WRITE.test("['code-history', 'commit', 'commits']"));
});

function sources(dir: string): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .map((f) => join(dir, f));
}

test('the docs and research (docs generate) extension code writes no file and runs no git', () => {
  const files = [...sources(__dirname), ...sources(join(__dirname, '..', 'research'))];
  assert.ok(files.length >= 6);
  for (const f of files) {
    const code = strip(readFileSync(f, 'utf8'));
    for (const re of [/writeFile|appendFile|createWriteStream|workspace\.fs\.write|applyEdit|WorkspaceEdit|createFile\(|\.save\(/, /child_process|execFile|execSync|spawn/, GIT_WRITE])
      assert.ok(!re.test(code), `${f} matches ${re}`);
  }
});

test('generated docs open as an untitled document, never as a file in the repo', () => {
  const code = strip(readFileSync(join(__dirname, '..', 'research', 'index.ts'), 'utf8'));
  assertWired(code, ['openTextDocument', 'markdown']);
});

test('the sidecar half of docs writes only to the storage folder: the workspace root is read, never written', () => {
  const rpc = readFileSync(join(root, 'jobs-core', 'src', 'docs_rpc.rs'), 'utf8').split('#[cfg(test)]')[0]!;
  const research = readFileSync(join(root, 'jobs-core', 'src', 'research_rpc.rs'), 'utf8').split('#[cfg(test)]')[0]!;
  for (const [name, text] of [['docs_rpc.rs', rpc], ['research_rpc.rs', research]] as const) {
    for (const re of [/fs::write|File::create|create_dir|fs::remove|fs::rename|fs::copy|OpenOptions/, /Command::new|std::process/]) assert.ok(!re.test(text), `${name} matches ${re}`);
  }
  // The index is the one thing docs writes, and it goes to the storage folder it was opened with.
  const index = readFileSync(join(root, 'jobs-docs', 'src', 'index.rs'), 'utf8').split('#[cfg(test)]')[0]!;
  assert.match(index, /fs::create_dir_all\(&self\.storage_dir\)/);
  assert.ok(!/self\.root|workspace_root/.test(index.slice(index.indexOf('pub fn save'), index.indexOf('pub fn save') + 900)), 'save() does not touch the source root');
});
