// Paths and line endings: spaces, Unicode, quoted and renamed entries in `git status --porcelain`, nested untracked
// directories with `-uall`, CRLF versus LF in diffs and hook output, 8.3 short names and Windows spellings of `.git`.
// The git output here is captured from real git in a throwaway repo, never typed by hand.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, test } from 'node:test';
import { diffText, lineCounts } from '../../src/devagent/diff';
import { parsePorcelain, parsePorcelainEntries, unquoteGitPath } from '../../src/devagent/gitStatus';
import { PipelineGit, hookMessage } from '../../src/devagent/pipeline/gitOps';
import { checkEditPath } from '../../src/devagent/paths';
import { NodeCommandRunner } from '../../src/wizard/nodePorts';
import { git, rmDir, seedRepo, write } from './support';

const repos: string[] = [];
after(() => repos.forEach(rmDir));
const repo = (files?: Record<string, string>): string => {
  const d = seedRepo(files);
  repos.push(d);
  return d;
};

test('unquoteGitPath: plain paths pass through, C escapes and UTF-8 octal are undone', () => {
  assert.equal(unquoteGitPath('src/a.ts'), 'src/a.ts');
  assert.equal(unquoteGitPath('"a b.txt"'), 'a b.txt');
  assert.equal(unquoteGitPath('"docs/r\\303\\251sum\\303\\251.md"'), 'docs/r\u00E9sum\u00E9.md');
  assert.equal(unquoteGitPath('"emoji-\\360\\237\\232\\200.txt"'), 'emoji-\u{1F680}.txt');
  assert.equal(unquoteGitPath('"say \\"hi\\".txt"'), 'say "hi".txt');
  assert.equal(unquoteGitPath('"back\\\\slash"'), 'back\\slash');
  assert.equal(unquoteGitPath('"tab\\there\\nnew"'), 'tab\there\nnew');
  assert.equal(unquoteGitPath('"\\1"'), '\u0001');
  assert.equal(unquoteGitPath('"'), '"', 'a lone quote is not a quoted path');
});

test('parsePorcelain: quoted, renamed and CRLF-terminated lines', () => {
  const out = [' M src/a.ts', '?? "dir with space/b c.txt"', 'R  old.txt -> new.txt', 'R  "old name.txt" -> "new name.txt"', 'A  "caf\\303\\251.txt"', ''].join('\r\n');
  assert.deepEqual(parsePorcelain(out), ['src/a.ts', 'dir with space/b c.txt', 'new.txt', 'new name.txt', 'caf\u00E9.txt']);
  assert.deepEqual(parsePorcelain(out.replace(/\r\n/g, '\n')), parsePorcelain(out), 'LF and CRLF read the same');
  assert.deepEqual(parsePorcelainEntries(out).map((e) => e.code), [' M', '??', 'R ', 'R ', 'A ']);
  assert.equal(parsePorcelainEntries(out)[3]!.path, 'new name.txt');
});

test('parsePorcelain: a quoted name that ends in an escaped backslash, and a name that holds " -> "', () => {
  assert.deepEqual(parsePorcelain('?? "ends\\\\"\n'), ['ends\\']);
  assert.deepEqual(parsePorcelain('?? "a -> b.txt"\n'), ['a -> b.txt']);
  assert.deepEqual(parsePorcelain('R  "a -> b.txt" -> "c -> d.txt"\n'), ['c -> d.txt']);
});

test('real git: spaces, Unicode and nested untracked directories come back as the real paths', async () => {
  const dir = repo();
  const names = ['dir with space/a b.txt', 'docs/r\u00E9sum\u00E9.md', 'emoji-\u{1F680}.txt', 'x/y/z/deep.txt', 'x/y/other.txt', '\u4E2D\u6587/\u6587\u4EF6.txt', "it's #1.txt", 'plain.txt'];
  for (const n of names) write(dir, n, 'new\n');
  const raw = git(dir, ['status', '--porcelain', '-uall']);
  assert.deepEqual(parsePorcelain(raw).sort(), [...names].sort());
  // The same through the pipeline's own git port (the real runner, the real argument allow-list).
  const port = new PipelineGit(new NodeCommandRunner(), dir);
  assert.deepEqual((await port.statusPaths()).sort(), [...names].sort());
  // Plain `-u` would list `x/` and `dir with space/` as one entry each; the pipeline asks for every file.
  assert.ok(!(await port.statusPaths()).some((p) => p.endsWith('/')), 'no directory-only entries with -uall');
});

test('real git: a rename (staged) gives the new path, with spaces and Unicode', () => {
  const dir = repo({ 'old name.txt': 'content\n', 'caf\u00E9.txt': 'c\n' });
  git(dir, ['mv', 'old name.txt', 'new name.txt']);
  git(dir, ['mv', 'caf\u00E9.txt', 'caff\u00E9 2.txt']);
  const raw = git(dir, ['status', '--porcelain', '-uall']);
  assert.match(raw, / -> /, 'git printed a rename');
  assert.deepEqual(parsePorcelain(raw).sort(), ['caff\u00E9 2.txt', 'new name.txt']);
});

test('real git: filesChanged lists a committed non-ASCII file by its real name (git diff --name-only quotes it)', async () => {
  const dir = repo();
  git(dir, ['switch', '-q', '-c', 'feature/ABC-2-unicode']);
  write(dir, 'docs/r\u00E9sum\u00E9 final.md', 'x\n');
  write(dir, 'plain.txt', 'y\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'ABC-2 add docs']);
  const raw = git(dir, ['diff', '--name-only', 'main', 'HEAD']);
  assert.ok(raw.includes('"docs/r\\303\\251sum\\303\\251 final.md"'), `git quoted the name: ${raw}`);
  const port = new PipelineGit(new NodeCommandRunner(), dir);
  assert.deepEqual(await port.filesChanged(), ['docs/r\u00E9sum\u00E9 final.md', 'plain.txt']);
});

test('real git: the pending diff reads untracked files whose names are quoted', async () => {
  const dir = repo();
  write(dir, 'caf\u00E9 menu.txt', 'one\ntwo\n');
  const port = new PipelineGit(new NodeCommandRunner(), dir);
  const diff = await port.pendingDiff();
  assert.match(diff, /diff --git a\/caf\u00E9 menu\.txt b\/caf\u00E9 menu\.txt/);
  assert.match(diff, /\+one\n\+two/);
});

test('8.3 short and long spellings of the same root give the same relative path', () => {
  const root = os.tmpdir();
  for (const r of [root, path.join(root, '.'), root + path.sep]) {
    const ok = checkEditPath(r, 'src/a b/\u00E9.ts');
    assert.ok(ok.ok, JSON.stringify(ok));
    if (ok.ok) assert.equal(ok.rel, 'src/a b/\u00E9.ts');
  }
});

test('edit paths: every Windows spelling of .git is refused, and look-alikes are not', () => {
  for (const bad of ['.git', '.GIT/config', 'sub/.git/hooks/pre-commit', '.git./config', '.git /config', '.git::$INDEX_ALLOCATION/x', 'GIT~1/config', 'sub/git~2/x', '.git\\config', '.Git...']) {
    const r = checkEditPath('/ws', bad);
    assert.equal(r.ok, false, bad);
  }
  for (const ok of ['.gitignore', '.gitattributes', '.github/workflows/ci.yml', 'docs/git-notes.md', 'src/git~.ts', 'a/.gitmodules', 'GITHUB~1.txt']) {
    assert.equal(checkEditPath('/ws', ok).ok, true, ok);
  }
});

test('edit paths: absolute, UNC, drive-relative and parent-climbing paths are all refused', () => {
  for (const bad of ['/etc/passwd', '\\\\server\\share\\x', '//server/share/x', 'C:\\Windows\\x', 'C:x', 'a/../../b', '..\\b', '', '   ', 'a\0b', '\\\\?\\C:\\x']) {
    assert.equal(checkEditPath('/ws', bad).ok, false, JSON.stringify(bad));
  }
});

test('CRLF and LF: line counts ignore the line-ending style, text diffs do not invent changes', () => {
  assert.deepEqual(lineCounts('a\r\nb\r\n', 'a\nb\n'), { added: 0, removed: 0 });
  assert.deepEqual(lineCounts('a\nb\n', 'a\nb\nc\n'), { added: 1, removed: 0 });
  assert.deepEqual(lineCounts('a\r\nb\r\n', 'a\r\nB\r\n'), { added: 1, removed: 1 });
  assert.deepEqual(lineCounts('', 'x\r\ny'), { added: 2, removed: 0 });
  assert.equal(diffText('a.txt', 'a\r\nb\r\n', 'a\nb\n'), '--- a/a.txt\n+++ b/a.txt');
  assert.ok(!diffText('a.txt', undefined, 'x\r\n').includes('\r'), 'no stray carriage return in a diff line');
});

test('CRLF in hook output: the message is the hook\'s own words with plain newlines', () => {
  const msg = hookMessage('', 'pre-commit: branch name\r\nmust be feature/ABC-n\r\n');
  assert.equal(msg, 'pre-commit: branch name\nmust be feature/ABC-n');
  assert.equal(hookMessage('', ''), 'git commit failed with no output');
  assert.ok(hookMessage('x'.repeat(5000), '').length <= 2004);
});

test('hooks that write CRLF into a real commit are reported with their words', async () => {
  const dir = repo();
  const hook = path.join(dir, '.git', 'hooks', 'commit-msg');
  fs.writeFileSync(hook, '#!/bin/sh\nprintf "subject rejected\\r\\nuse ABC-n\\r\\n" >&2\nexit 1\n', { mode: 0o755 });
  write(dir, 'a.txt', 'a\n');
  git(dir, ['add', '-A']);
  git(dir, ['config', 'user.email', 'dev@example.test']);
  git(dir, ['config', 'user.name', 'Dev']);
  const port = new PipelineGit(new NodeCommandRunner(), dir);
  const step = await port.commit('nonsense subject');
  assert.equal(step.ok, false);
  assert.match(String((step as { message?: string }).message), /subject rejected\nuse ABC-n/);
});
