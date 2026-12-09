// E2: the only process the developer agent starts: a read-only `git status`.
// It is NOT the live path's allow-list (that gains nothing for this behaviour):
// this runner refuses every argument list except the one below.

import type { CommandRunner } from '../wizard/ports.js';
import type { GitStatusPort } from './engine.js';

export const STATUS_ARGS = ['status', '--porcelain', '-uall'] as const;

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** A path as git prints it. A path with spaces, quotes, control characters or (with the default `core.quotePath`) any
 * non-ASCII character comes in double quotes with C escapes: `\n`, `\"`, `\\` and `\303\251` (octal, one per UTF-8 byte).
 * This undoes that. An unquoted path is returned as it is. */
export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const chars = Array.from(raw.slice(1, -1));
  const bytes: number[] = [];
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i]!;
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const octal = chars.slice(i + 1, i + 4).join('').match(/^[0-7]{1,3}/);
    const next = chars[i + 1] ?? '';
    if (octal) {
      bytes.push(parseInt(octal[0], 8) & 0xff);
      i += octal[0].length;
    } else if (next in ESCAPES) {
      bytes.push(ESCAPES[next]!);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The end (exclusive) of the quoted string that starts at `rest[0]`, honouring backslash escapes. */
function quotedEnd(rest: string): number {
  for (let i = 1; i < rest.length; i++) {
    if (rest[i] === '\\') i++;
    else if (rest[i] === '"') return i + 1;
  }
  return rest.length;
}

/** What follows `XY ` on one status line: `path`, `"quoted path"`, `old -> new` or `"old" -> "new"`. A rename gives its new path. */
function pathOf(rest: string): string {
  if (rest.startsWith('"')) {
    const end = quotedEnd(rest);
    const tail = rest.slice(end);
    return tail.startsWith(' -> ') ? unquoteGitPath(tail.slice(4)) : unquoteGitPath(rest.slice(0, end));
  }
  const arrow = rest.indexOf(' -> ');
  return arrow >= 0 ? unquoteGitPath(rest.slice(arrow + 4)) : rest;
}

/** Paths from `git status --porcelain` output: `XY path`, `XY old -> new`, optional quotes. */
export function parsePorcelain(stdout: string): string[] {
  const out: string[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    out.push(pathOf(line.slice(3)));
  }
  return out;
}

/** `XY path` entries, `XY` being the two status letters (`??` untracked, `A ` new in the index). A rename gives its new path. */
export function parsePorcelainEntries(stdout: string): { code: string; path: string }[] {
  const out: { code: string; path: string }[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length < 4) continue;
    out.push({ code: line.slice(0, 2), path: pathOf(line.slice(3)) });
  }
  return out;
}

export class PorcelainStatus implements GitStatusPort {
  constructor(
    private readonly runner: CommandRunner,
    private readonly cwd: string | undefined,
  ) {}

  async changedPaths(cwd?: string): Promise<string[] | undefined> {
    const r = await this.runner.run('git', [...STATUS_ARGS], { cwd: cwd ?? this.cwd });
    return r.code === 0 ? parsePorcelain(r.stdout) : undefined;
  }
}
