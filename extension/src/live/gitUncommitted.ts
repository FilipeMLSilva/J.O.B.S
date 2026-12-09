// The git side of "only committed docs are facts" (research/uncommitted.ts). Kept out of src/research and src/docs, which
// never run a process (docs/noRepoWrite.test.ts): research is handed this check by its host. Read-only: `git status` only.

import { execFile } from 'node:child_process';
import { basename, dirname } from 'node:path';

/** True when git reports the file modified, added or untracked in the repository that holds it. Not in a repository, or git failing: false. */
export function gitUncommitted(absPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile('git', ['status', '--porcelain', '--', basename(absPath)], { cwd: dirname(absPath), timeout: 5000, windowsHide: true }, (err, stdout) => {
      resolve(!err && String(stdout).trim().length > 0);
    });
  });
}
