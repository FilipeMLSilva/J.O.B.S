//

import { normalizeRepo } from '../repoRef.js';

const LOGIN_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,38})(?:\[bot\])?$/;

/** `gh pr edit <n> --repo [host/]o/r --add-reviewer a,b`: asks reviewers to review again. */
export function reRequestArgs(repo: string, number: number, logins: readonly string[]): string[] {
  if (!Number.isInteger(number) || number <= 0) throw new Error(`refused: '${number}' is not a pull request number`);
  if (logins.length === 0 || logins.some((l) => !LOGIN_RE.test(l))) throw new Error(`refused: '${logins.join(',')}' is not a list of GitHub logins`);
  return ['pr', 'edit', String(number), '--repo', normalizeRepo(repo), '--add-reviewer', logins.join(',')];
}
