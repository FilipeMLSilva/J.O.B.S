// A tiny way to build a throwaway git repository with REAL history (authors, dates, messages) for tests and the research world.
// Test/rig code only: it runs the real `git` directly. Synthetic data only.

import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface Author {
  name: string;
  email: string;
}

export function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: '', GIT_CONFIG_SYSTEM: '', GIT_CONFIG_NOSYSTEM: '1', ...env }, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

export function initRepo(dir: string, branch = 'main'): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q', '-b', branch]);
  git(dir, ['config', 'user.name', 'Init']);
  git(dir, ['config', 'user.email', 'init@example.test']);
  git(dir, ['config', 'core.autocrlf', 'false']);
}

/** Writes `files` (relative path -> text; null deletes nothing, just skipped), then commits as `author` at `date`. Returns the sha. */
export function commitFiles(dir: string, files: Record<string, string>, message: string, author: Author, date: string, allowEmpty = false): string {
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, text, 'utf8');
  }
  git(dir, ['add', '-A']);
  const env = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email, GIT_COMMITTER_DATE: date };
  git(dir, ['commit', '-q', '--no-verify', ...(allowEmpty ? ['--allow-empty'] : []), '-m', message], env);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}
