// A typecheck fails a change for the errors the CHANGE adds, not for the errors in the files it touched. A changed export
// with a broken caller in an untouched file is the commonest breaking change; the touched-files rule let it through. So the full error set of the run
// is compared with the error set of the base (the merge-base with the default branch), typechecked once per run and repository in a throwaway worktree
// (never the person's checkout, removed afterwards). An error is the same one when its file, TS code and normalised message agree; line and column
// are ignored. Paths are made repo-root relative (tsc prints them relative to where it ran). When the base cannot be typechecked the caller falls back
// to the touched-files rule and says "not verified". No `vscode` import.

import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

export interface TypeError {
  /** Repo-root relative, forward slashes; undefined for a line with no file (`error TS5083: ...`). */
  file: string | undefined;
  code: string;
  message: string;
  /** The line as printed. */
  raw: string;
  /** file + code + normalised message: what two runs are compared by. */
  key: string;
}

const ANSI = /\x1b\[[0-9;]*m/g;
const normMessage = (m: string): string => m.replace(/\s+/g, ' ').trim();

/** Every TypeScript compiler error in `output`, paths resolved against the repo root with `prefix` (what `git rev-parse --show-prefix` printed at the run's folder). */
export function parseTypeErrors(output: string, prefix = ''): TypeError[] {
  const out: TypeError[] = [];
  const pre = prefix.replace(/\\/g, '/').replace(/^\.?\/+/, '');
  for (const line of output.split(/\r?\n/)) {
    const text = line.replace(ANSI, '').trim();
    const withFile = /^(.+?)(?:\(\d+,\d+\)|:\d+:\d+)\s*[:-]\s*error\s+(TS\d+):?\s*(.*)$/.exec(text);
    const noFile = withFile ? undefined : /^error\s+(TS\d+):?\s*(.*)$/.exec(text);
    if (!withFile && !noFile) continue;
    let file: string | undefined;
    if (withFile) {
      const p = withFile[1]!.replace(/\\/g, '/').replace(/^\.\//, '');
      file = /^([A-Za-z]:)?\//.test(p) ? p : posix.normalize(pre + p);
    }
    const code = (withFile ? withFile[2] : noFile![1])!;
    const message = normMessage((withFile ? withFile[3] : noFile![2]) ?? '');
    out.push({ file, code, message, raw: text, key: `${file ?? '<no file>'}|${code}|${message}` });
  }
  return out;
}

export type TypeSortResult = { mine: string[]; others: number };

/** The old touched-files rule, kept for when the base cannot be typechecked. File-less errors count as the change's (nothing says otherwise). */
export function touchedErrors(errors: readonly TypeError[], changed: readonly string[]): TypeSortResult | undefined {
  if (errors.length === 0) return undefined;
  const norm = (p: string): string => posix.normalize(p.replace(/\\/g, '/').replace(/^\.\//, ''));
  const touched = new Set(changed.map(norm));
  const mine: string[] = [];
  let others = 0;
  for (const e of errors) {
    if (e.file === undefined || touched.has(e.file)) mine.push(e.raw);
    else others++;
  }
  return { mine, others };
}

/** The errors `head` has that `base` does not (a key present in both is the same error, counted by occurrence). */
export function newErrors(head: readonly TypeError[], base: readonly TypeError[]): { added: TypeError[]; existing: number } {
  const have = new Map<string, number>();
  for (const b of base) have.set(b.key, (have.get(b.key) ?? 0) + 1);
  const added: TypeError[] = [];
  let existing = 0;
  for (const h of head) {
    const n = have.get(h.key) ?? 0;
    if (n > 0) {
      have.set(h.key, n - 1);
      existing++;
    } else added.push(h);
  }
  return { added, existing };
}

export type BaseTypecheck = { errors: TypeError[] } | { unavailable: string };
export type RunInDir = (command: string, cwd: string) => Promise<{ code: number | null; output: string; timedOut: boolean }>;

/** Runs one git command (synchronously, with a timeout) and says how it went. Supplied by checks.ts, the file that owns starting processes. */
export type GitFn = (cwd: string, args: string[]) => { ok: boolean; out: string; err: string };

/** `git rev-parse --show-prefix` at `root` ('' at the top level), and the toplevel; undefined when `root` is not in a git repository. */
export function repoPrefix(git: GitFn, root: string): { prefix: string; top: string } | undefined {
  const p = git(root, ['rev-parse', '--show-prefix']);
  const t = git(root, ['rev-parse', '--show-toplevel']);
  if (!p.ok || !t.ok || !t.out) return undefined;
  return { prefix: p.out, top: t.out };
}

function mergeBase(git: GitFn, top: string): { sha: string } | { why: string } {
  const candidates: string[] = [];
  const head = git(top, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  if (head.ok && head.out) candidates.push(head.out);
  candidates.push('refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master');
  for (const ref of candidates) {
    if (!git(top, ['rev-parse', '--verify', '-q', `${ref}^{commit}`]).ok) continue;
    const mb = git(top, ['merge-base', 'HEAD', ref]);
    if (mb.ok && /^[0-9a-f]{7,64}$/.test(mb.out)) return { sha: mb.out };
  }
  return { why: 'no default branch to compare with (origin/HEAD, main or master)' };
}

/**
 * Typechecks the merge-base of HEAD and the default branch in a throwaway worktree (outside the person's checkout, removed afterwards) with the
 * SAME command, and returns its error set. `node_modules` is linked in read-only so the base resolves the same packages. Never throws.
 */
/** Test seam: the file-system calls of the clean-up, replaceable to prove the junction guard. */
export interface BasePorts {
  fs?: Partial<Pick<typeof fsp, 'unlink' | 'rmdir' | 'lstat' | 'rm'>>;
}

export async function typecheckBase(git: GitFn, root: string, command: string, run: RunInDir, ports: BasePorts = {}): Promise<BaseTypecheck> {
  const out = await runAtBase(git, root, command, run, ports, 'typecheck');
  if ('unavailable' in out) return out;
  if (out.timedOut) return { unavailable: 'the typecheck at the base did not finish in time' };
  const errors = parseTypeErrors(out.output, out.prefix);
  if (out.code !== 0 && errors.length === 0) return { unavailable: 'the typecheck at the base failed without a TypeScript error to read' };
  return { errors };
}

/** The merge-base of HEAD and the default branch (its SHA), for a result cached per base. */
export function baseShaOf(git: GitFn, root: string): string | undefined {
  const at = repoPrefix(git, root);
  const mb = at ? mergeBase(git, at.top) : undefined;
  return mb && 'sha' in mb ? mb.sha : undefined;
}

/**
 * Runs `command` at the merge-base of HEAD and the default branch in a throwaway worktree (outside the person's checkout, removed afterwards), in the same
 * sub-folder. `node_modules` is linked in read-only so the base resolves the same packages. Shared by the typecheck and the test-suite baselines.
 * Never throws.
 */
export async function runAtBase(git: GitFn, root: string, command: string, run: RunInDir, ports: BasePorts = {}, what = 'command'): Promise<{ code: number | null; output: string; timedOut: boolean; prefix: string; sha: string } | { unavailable: string }> {
  const rmfs = { unlink: fsp.unlink, rmdir: fsp.rmdir, lstat: fsp.lstat, rm: fsp.rm, ...ports.fs };
  const at = repoPrefix(git, root);
  if (!at) return { unavailable: 'the folder is not in a git repository' };
  const mb = mergeBase(git, at.top);
  if ('why' in mb) return { unavailable: mb.why };
  let tmp: string | undefined;
  const wt = () => join(tmp!, 'wt');
  const links: string[] = [];
  let added = false;
  try {
    tmp = await fsp.mkdtemp(join(tmpdir(), 'jobs-base-'));
    const add = git(at.top, ['worktree', 'add', '--detach', wt(), mb.sha]);
    if (!add.ok) return { unavailable: `a worktree at the base could not be made (${add.err.split('\n')[0] ?? 'git failed'})` };
    added = true;
    for (const rel of new Set(['node_modules', at.prefix ? `${at.prefix}node_modules` : ''])) {
      if (!rel) continue;
      const from = join(at.top, rel);
      const to = join(wt(), rel);
      if (await fsp.access(from).then(() => true, () => false)) {
        await fsp.mkdir(join(to, '..'), { recursive: true }).catch(() => undefined);
        if (await fsp.symlink(from, to, 'junction').then(() => true, () => false)) links.push(to);
      }
    }
    const r = await run(command, join(wt(), at.prefix));
    return { code: r.code, output: r.output, timedOut: r.timedOut, prefix: at.prefix, sha: mb.sha };
  } catch (e) {
    return { unavailable: `the ${what} could not be run at the base (${e instanceof Error ? e.message : String(e)})` };
  } finally {
    // Links first: a recursive delete must never follow one into the person's node_modules.
    let linksGone = true;
    for (const l of links) {
      await rmfs.unlink(l).catch(() => rmfs.rmdir(l).catch(() => undefined));
      if (await rmfs.lstat(l).then(() => true, () => false)) linksGone = false;
    }
    if (tmp && linksGone && tmp.startsWith(tmpdir()) && /jobs-base-/.test(tmp)) await rmfs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    // The folder is gone, so git's record of it is pruned (no forced removal: the folder was ours and is already deleted).
    if (added) git(at.top, ['worktree', 'prune']);
  }
}
