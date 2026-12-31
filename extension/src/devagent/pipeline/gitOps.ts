// J5/J8: the git the Dev pipeline's local writer needs, and nothing more. The standalone developer agent
// (../gitStatus.ts) stays read-only and no-commit; this folder is the one place that commits, and only for a
// pipeline run, only on the ticket branch, only through `commit()` below (which the caller calls after an
// approval popup). Every command goes through `pipelineGitRefusal`: hooks are never bypassed (`--no-verify`,
// `-n`, `--amend` and every other flag are refused), nothing is merged, reset or checked out. The one push is
// `git push -u origin <ticket branch>` through `push()`, called only after its own approval (or the opt-in setting),
// never forced and never for the default or a protected branch. The Setup stage (setup.ts) adds the few commands that
// put a checkout on the ticket branch: `switch`, `switch -c`, `pull --ff-only`, `fetch origin <branch>`, `ls-remote`.
// No `vscode` import.

import type { CommandRunner } from '../../wizard/ports.js';
import { gitGlobalOptionRefusal } from '../../live/gitCommandLine.js';
import { spendIn } from '../../itsm/spendGuard.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parsePorcelain, parsePorcelainEntries, unquoteGitPath } from '../gitStatus.js';
import { protectedBy } from './branchGuard.js';
import { serialized } from './worktree.js';
import { DISABLED_PUSH_URL } from '../../adhoc/chatWorktree.js';
import { plainRef } from '../../live/refName.js';

const SHA_RE = /^[0-9a-f]{7,40}$/;


/** A path argument for the worktree and patch shapes: never an option (`--force`), never empty, no control characters. */
function safePath(value: string | undefined): value is string {
  return typeof value === 'string' && value.length > 0 && value.length < 1024 && !value.startsWith('-') && !/[\0\r\n]/.test(value);
}

/** The one push this folder makes, as argv: also what the submission transcript shows. */
export const pushArgs = (branch: string): string[] => ['push', '-u', 'origin', branch];

/** `<ref>..<ref>`, each side a plain ref (no option, no revision syntax beyond the two dots). */
function aheadRange(range: string | undefined): boolean {
  if ((range ?? '').includes('...')) return false;
  const parts = (range ?? '').split('..');
  return parts.length === 2 && parts.every((p) => p.length > 0 && plainRef(p));
}

/** Why a `git` argument list is refused, or `undefined` when it is one of the exact shapes this folder uses. */
export function pipelineGitRefusal(args: string[]): string | undefined {
  const globals = gitGlobalOptionRefusal(args);
  if (globals) return globals;
  // The spend hardline: a commit message is text that reaches the repository's history, a PR title and (squashed) the ticket systems: it never
  // carries what J.O.B.S spends or what is left of the budget. The one choke point every J.O.B.S commit goes through (the commit() below, the docs step).
  if (args[0] === 'commit') {
    const at = args.indexOf('-m');
    const found = at >= 0 ? spendIn(args[at + 1] ?? '') : undefined;
    if (found) return `Not committed: the commit message contains spend or budget (${found}). J.O.B.S never puts what it spends, or what is left of the budget, into a commit message. Take it out and try again.`;
  }
  const [a, b, c, d, e, f] = args;
  const ok =
    // The run's own worktree. `fetch` only brings objects in; `worktree add` makes a new directory and branch; `remove` has no
    // `--force` shape (a path may not start with a dash), so a worktree with changes is never removed; nothing here merges, resets or checks out.
    (args.length === 2 && a === 'fetch' && b === 'origin') ||
    (args.length === 6 && a === 'worktree' && b === 'add' && safePath(c) && d === '-b' && plainRef(e) && plainRef(f)) ||
    (args.length === 4 && a === 'worktree' && b === 'add' && safePath(c) && plainRef(d)) ||
    (args.length === 3 && a === 'worktree' && b === 'list' && c === '--porcelain') ||
    (args.length === 3 && a === 'worktree' && b === 'remove' && safePath(c)) ||
    (args.length === 2 && a === 'worktree' && b === 'prune') ||
    (args.length === 3 && a === 'rev-parse' && b === '--abbrev-ref' && c === '@{upstream}') ||
    (args.length === 4 && a === 'diff' && b === '--name-only' && c === 'HEAD' && d === '@{upstream}') ||
    (args.length === 4 && a === 'rev-parse' && b === '--verify' && c === '--quiet' && d === 'HEAD') ||
    // Promotion of ad-hoc work: the uncommitted diff leaves the regular checkout as a binary patch (read-only there) and is applied
    // from a file in the new worktree. `--check` first; never `--3way` (that merges), never `--reject` (that leaves half a change).
    (args.length === 3 && a === 'diff' && b === '--binary' && c === 'HEAD') ||
    (args.length === 4 && a === 'apply' && b === '--check' && c === '--binary' && safePath(d)) ||
    (args.length === 3 && a === 'apply' && b === '--binary' && safePath(c)) ||
    // Clearing what a promotion moved, after the person said yes: exactly these tracked files back to HEAD. Literal paths only (no pathspec magic or globs).
    (args.length >= 6 && a === 'restore' && b === '--source=HEAD' && c === '--staged' && d === '--worktree' && e === '--' && args.slice(5).every((x) => safePath(x) && !/[*?[\]:]/.test(x))) ||
    // The FULL ref, never `--short`: a branch and a tag both named `main` make `--short` print `heads/main`.
    (args.length === 3 && a === 'symbolic-ref' && b === '-q' && c === 'HEAD') ||
    (args.length === 2 && a === 'symbolic-ref' && b === 'refs/remotes/origin/HEAD') ||
    (args.length === 4 && a === 'rev-parse' && b === '--verify' && c === '--quiet' && /^refs\/(heads|remotes\/origin)\//.test(d ?? '') && plainRef(d)) ||
    (args.length === 3 && a === 'rev-parse' && b === '--short' && c === 'HEAD') ||
    (args.length === 3 && a === 'merge-base' && plainRef(b) && c === 'HEAD') ||
    (args.length === 4 && a === 'diff' && b === '--name-only' && SHA_RE.test(c ?? '') && d === 'HEAD') ||
    (args.length === 3 && a === 'diff' && SHA_RE.test(b ?? '') && c === 'HEAD') ||
    (args.length === 3 && a === 'status' && b === '--porcelain' && c === '-uall') ||
    // The subjects of the latest commits (read only), so a commit follows the repo's own message shape.
    (args.length === 5 && a === 'log' && b === '-n' && c === '50' && d === '--no-merges' && e === '--format=%s') ||
    (args.length === 2 && a === 'diff' && b === 'HEAD') ||
    // The +/- of the uncommitted work, for the Validation and Commit & Push questions (read only).
    (args.length === 3 && a === 'diff' && b === '--numstat' && c === 'HEAD') ||
    (args.length === 4 && a === 'diff' && b === '--stat' && SHA_RE.test(c ?? '') && d === 'HEAD') ||
    (args.length === 3 && a === 'remote' && b === 'get-url' && c === 'origin') ||
    (args.length === 4 && a === 'push' && b === '-u' && c === 'origin' && plainRef(d)) ||
    (args.length === 4 && a === 'ls-remote' && b === '--heads' && c === 'origin' && plainRef(d)) ||
    // a takeover reads the names of the remote's branches (read only) to find the previous owner's branch of the ticket.
    (args.length === 3 && a === 'ls-remote' && b === '--heads' && c === 'origin') ||
    // every first run looks for a branch of the ticket started outside J.O.B.S: the local branch names, and how many commits a
    // branch has beyond the default branch (read only).
    (args.length === 3 && a === 'for-each-ref' && b === '--format=%(refname:short)' && c === 'refs/heads') ||
    (args.length === 3 && a === 'rev-list' && b === '--count' && aheadRange(c)) ||
    (args.length === 3 && a === 'fetch' && b === 'origin' && plainRef(c)) ||
    (args.length === 2 && a === 'switch' && plainRef(b)) ||
    (args.length === 3 && a === 'switch' && b === '-c' && plainRef(c)) ||
    // A local branch of the ticket the repo's pre-commit hook refuses gets the ticket branch's name (`-m`, never `-M`: an existing name is not overwritten).
    (args.length === 4 && a === 'branch' && b === '-m' && plainRef(c) && plainRef(d)) ||
    // ... and its old name is kept as a plain branch at the same commit, so the chat that made it (VS Code recreates its worktree from that name) still opens.
    (args.length === 3 && a === 'branch' && plainRef(b) && !b!.startsWith('-') && plainRef(c)) ||
    (args.length === 2 && a === 'pull' && b === '--ff-only') ||
    (args.length === 2 && a === 'add' && b === '-A') ||
    (args.length === 3 && a === 'commit' && b === '-m' && typeof c === 'string' && c.trim().length > 0 && !c.includes('\0')) ||
    // A continued branch behind its base. `merge-tree` finds the conflicts first (it writes no ref and touches no file); the base is then
    // merged in, after the person said yes, only from origin's default branch (hooks run); a merge that stops is aborted, never left half done.
    (args.length === 6 && a === 'merge-tree' && b === '--write-tree' && c === '--name-only' && d === '--no-messages' && e === 'HEAD' && plainRef(f) && f.startsWith('origin/')) ||
    (args.length === 3 && a === 'merge' && b === '--no-edit' && plainRef(c) && c.startsWith('origin/')) ||
    (args.length === 2 && a === 'merge' && b === '--abort') ||
    // A worktree guarded for chat jobs (its push URL disabled) is pushed by the pipeline to origin's real address (read only, then the push of
    // the branch to itself, never forced), and the branch gets the upstream `push -u` writes
    (args.length === 4 && a === 'config' && (b === '--worktree' || b === '--local') && c === '--get-all' && d === 'remote.origin.pushurl') ||
    (args.length === 3 && a === 'config' && b === '--get' && c === 'remote.origin.url') ||
    (args.length === 3 && a === 'push' && pushAddress(b) && selfRefspec(c)) ||
    (args.length === 3 && a === 'update-ref' && /^refs\/remotes\/origin\//.test(b ?? '') && plainRef(b) && SHA_RE.test(c ?? '')) ||
    (args.length === 3 && a === 'branch' && typeof b === 'string' && b.startsWith('--set-upstream-to=origin/') && plainRef(b.slice('--set-upstream-to='.length)) && plainRef(c) && b.slice('--set-upstream-to=origin/'.length) === c) ||
    // What the checks or the probes changed outside the change is set aside (stashed, recoverable), never discarded. Literal paths only.
    (args.length >= 7 && a === 'stash' && b === 'push' && c === '--include-untracked' && d === '-m' && typeof e === 'string' && /^J\.O\.B\.S put back /.test(e) && f === '--' && args.slice(6).every((x) => safePath(x) && !/[*?[\]:]/.test(x)));
  return ok ? undefined : `'git ${args.slice(0, 2).join(' ')}' is not on the pipeline-commit allow-list (hooks are never bypassed and nothing is pushed or merged)`;
}

/** A remote address git may push to: a URL or scp-like address, never an option or anything with whitespace. */
function pushAddress(x: string | undefined): boolean {
  return typeof x === 'string' && x.length > 0 && !x.startsWith('-') && !/[\s\0]/.test(x) && (/^[a-z][a-z0-9+.-]*:\/\//i.test(x) || /^[^@\s]+@[^:\s]+:/.test(x));
}

/** `refs/heads/<b>:refs/heads/<b>`, the branch to itself, never a force (`+`) or a delete. */
function selfRefspec(x: string | undefined): boolean {
  const m = /^refs\/heads\/(.+):refs\/heads\/(.+)$/.exec(x ?? '');
  return !!m && m[1] === m[2] && plainRef(m[1]);
}

/** (a) File names a pipeline commit never stages unless git already tracks them: environment files, private keys, SSH keys. */
const SECRET_FILE_RES: RegExp[] = [/^\.env/i, /\.pem$/i, /\.key$/i, /^id_/i];

export function isSecretFileName(filePath: string): boolean {
  const base = filePath.replace(/\\/g, '/').split('/').pop() ?? '';
  return SECRET_FILE_RES.some((re) => re.test(base));
}

/** The new (untracked or newly added) files among `git status` entries that match a secret-file name. Already tracked ones are fine. */
export function blockedSecretFiles(entries: { code: string; path: string }[]): string[] {
  return entries.filter((e) => (e.code === '??' || e.code[0] === 'A') && isSecretFileName(e.path)).map((e) => e.path);
}

export function blockedFilesMessage(files: string[]): string {
  return `Nothing was committed: ${files.join(', ')} look like secret files (.env*, *.pem, *.key, id_*) and git does not track them yet. Remove them from the checkout or add them to .gitignore, then run it again.`;
}

/** `notRepo`: the folder is not inside a git checkout at all (git exit 128), which is not the same as a detached HEAD (`symbolic-ref -q` exit 1). */
export type BranchState = { kind: 'branch'; name: string } | { kind: 'detached' } | { kind: 'notRepo' };

/** Reads `git symbolic-ref -q HEAD` (full ref, `refs/heads/` stripped) into a branch state. Exit 1 with `-q` is silent and means detached;
 * 128 / "not a git repository" means there is no checkout here; any other failure is an error, never a guess. */
export function branchStateFrom(r: { code: number; stdout: string; stderr: string }): BranchState {
  const text = `${r.stderr}${r.stdout}`;
  if (r.code === 128 || /not a git repository/i.test(text)) return { kind: 'notRepo' };
  if (r.code === 0) {
    const ref = r.stdout.trim();
    if (ref.startsWith('refs/heads/') && ref.length > 'refs/heads/'.length) return { kind: 'branch', name: ref.slice('refs/heads/'.length) };
    return { kind: 'detached' };
  }
  if (r.code === 1) return { kind: 'detached' };
  throw new Error(`git symbolic-ref failed (exit ${r.code}): ${text.trim().slice(0, 300)}`);
}

export { NOT_A_REPO_MESSAGE } from './gitMessages.js';

/** `timedOut`: git (with its hooks) was stopped at the time limit. */
export type CommitResult = { ok: true; sha: string } | { ok: false; nothing?: boolean; timedOut?: true; message: string };

export type GitStep = { ok: true } | { ok: false; message: string };

export type PushResult = { ok: true } | { ok: false; message: string };

/** What the pipeline session needs from git; `PipelineGit` is the real one, tests may fake it. */
export interface PipelineGitPort {
  currentBranch(): Promise<BranchState>;
  defaultBranch(): Promise<string | undefined>;
  /** Paths `git status` lists as changed or untracked. */
  statusPaths(): Promise<string[]>;
  /** J8: everything this branch changed: `merge-base(default)..HEAD` plus the working tree. Never read from a run's own memory. */
  filesChanged(): Promise<string[]>;
  /** `git diff <merge-base> HEAD`: the committed work, for the secret scan. */
  branchDiff(): Promise<string>;
  /** The +/- of every file the working tree changed against HEAD, untracked files included (counted from their content). Optional: a fake that does not
   * have it makes the session fall back to what the writer reported. */
  changeStat?(): Promise<{ path: string; added: number; removed: number }[]>;
  /** (a) New files whose names look like secrets (`.env*`, `*.pem`, `*.key`, `id_*`) that git does not track yet. */
  blockedFiles(): Promise<string[]>;
  /** (a) What `git add -A` would stage, as one unified diff: tracked changes plus the content of new files. For the secret scan. */
  pendingDiff(): Promise<string>;
  commit(message: string): Promise<CommitResult>;
  /** HEAD's short sha, for work committed outside the pipeline that the run pushes as it is. Optional: a fake without it gives no sha. */
  shortHead?(): Promise<string | undefined>;
  /** the repo's Husky `commit-msg` hook script (`.husky/commit-msg`, read only), so the message can be fitted to its rule
   * before the commit; `undefined` when there is none. */
  commitMsgHook?(): Promise<string | undefined>;
  /** The repo's Husky `pre-commit` hook script (`.husky/pre-commit`, read only): its branch-name rule is checked at Setup. */
  preCommitHook?(): Promise<string | undefined>;
  /** `git branch -m <from> <to>` (a worktree that has it checked out follows the new name); `from` stays as a plain branch at the same commit. */
  renameBranch?(from: string, to: string): Promise<GitStep>;
  /** The subjects of the latest 50 commits (no merges), newest first; `undefined` when git could not say. */
  recentSubjects?(): Promise<string[] | undefined>;
  /** Setup: does the local branch exist? */
  localBranchExists(name: string): Promise<boolean>;
  /** Setup: `git ls-remote --heads origin <name>`. `undefined` when the remote could not be asked (no network, no origin). */
  remoteBranchExists(name: string): Promise<boolean | undefined>;
  /** Setup: `git fetch origin <name>`, so a branch that exists only on the remote can be switched to. */
  fetchBranch(name: string): Promise<GitStep>;
  /** every branch name on origin (`git ls-remote --heads origin`); `undefined` when the remote could not be asked. */
  remoteHeads?(): Promise<string[] | undefined>;
  /** every local branch name (`git for-each-ref --format=%(refname:short) refs/heads`). */
  localHeads?(): Promise<string[] | undefined>;
  /** commits on `branch` that `base` does not have (`git rev-list --count base..branch`); undefined when either is unknown here. */
  commitsAhead?(base: string, branch: string): Promise<number | undefined>;
  /** The files that would conflict merging `base` (an `origin/...` ref) into HEAD; [] none; undefined when git could not tell. Read only. */
  mergeConflicts?(base: string): Promise<string[] | undefined>;
  /** Merges `base` (an `origin/...` ref) into the branch; a merge that stops is aborted, so the worktree is as it was. */
  mergeIn?(base: string): Promise<{ ok: true } | { ok: false; message: string }>;
  /** Setup: `git switch <name>` (never forced, never discarding changes). */
  switchTo(name: string): Promise<GitStep>;
  /** Setup: `git switch -c <name>` from the current branch. */
  createBranch(name: string): Promise<GitStep>;
  /** Setup: `git pull --ff-only`. Fails without a network or an upstream; the caller decides what that means. */
  pullFastForward(): Promise<GitStep>;
  /** `git diff --stat <merge-base> HEAD`: the files changed with their diffstat, for the pull request body. */
  diffStat(): Promise<string>;
  /** Where `origin` points, for the submission transcript (`undefined` when git cannot say). */
  remoteUrl(): Promise<string | undefined>;
  /** `git push -u origin <branch>`. Hooks run (a pre-push rejection is the message); never forced, never the default or a protected branch. */
  push(branch: string): Promise<PushResult>;
}

/** What a regular checkout (or a worktree) offers beyond the pipeline's own port. Real: `PipelineGit`. */
export interface WorktreeEntry {
  path: string;
  /** `refs/heads/<name>` stripped; `undefined` for a detached or bare entry. */
  branch?: string;
}

export interface WorktreeGitPort {
  /** `git fetch origin`. */
  fetchOrigin(): Promise<GitStep>;
  /** Does `refs/remotes/origin/<branch>` exist? */
  remoteTrackingExists(branch: string): Promise<boolean>;
  listWorktrees(): Promise<WorktreeEntry[]>;
  /** `worktree add <path> -b <branch> <base>` when `base` is given, else `worktree add <path> <branch>` (an existing branch). */
  addWorktree(path: string, branch: string, base?: string): Promise<GitStep>;
  /** `worktree remove <path>`: never forced, so git itself refuses a worktree with changes. */
  removeWorktree(path: string): Promise<GitStep>;
  pruneWorktrees(): Promise<GitStep>;
  /** The upstream of the current branch as `origin/<name>`, or `undefined` when it has none. */
  upstream(): Promise<string | undefined>;
  /** Files that differ between HEAD and its upstream (for the message when a fast-forward is not possible). */
  upstreamDiffFiles(): Promise<string[]>;
  headSha(): Promise<string | undefined>;
  /** Sha of a local or remote-tracking ref (`refs/heads/x`, `refs/remotes/origin/x`), `undefined` when absent. */
  refSha(ref: string): Promise<string | undefined>;
  /** `git diff --binary HEAD`: tracked changes, staged and not. */
  diffBinary(): Promise<string>;
  /** New files (`??`) the status lists. */
  untrackedPaths(): Promise<string[]>;
  applyCheck(patchFile: string): Promise<GitStep>;
  applyPatch(patchFile: string): Promise<GitStep>;
  /** `restore --source=HEAD --staged --worktree -- <paths>`: only ever the files a promotion moved, and only after a yes. */
  restorePaths(paths: string[]): Promise<GitStep>;
  /** `stash push --include-untracked -m <message> -- <paths>`: set aside, recoverable with `git stash list` / `git stash apply`. */
  stashPaths?(paths: string[], message: string): Promise<GitStep>;
}

/** A git the worktree machinery can drive. */
export type WtGit = PipelineGitPort & WorktreeGitPort;

export function isWorktreeGit(git: PipelineGitPort): git is WtGit {
  return typeof (git as Partial<WorktreeGitPort>).listWorktrees === 'function';
}

const CONFIG_CONTENTION = /could not lock config file|unable to access '[^']*config': Permission denied|unable to read config|fatal: unknown error occurred while reading the configuration files/i;

const CONVENTIONAL_DEFAULTS = ['main', 'master', 'develop', 'trunk'];

function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/** A hook's own words, as printed, trimmed to a size a popup can show. */
export function hookMessage(stdout: string, stderr: string): string {
  const text = [stderr, stdout]
    .map((t) => t.replace(/\r\n/g, '\n').trim())
    .filter((t) => t.length > 0)
    .join('\n');
  return text.length > 2000 ? `${text.slice(0, 2000)}\n...` : text || 'git commit failed with no output';
}

/** The diff git would print for a new, untracked file, with the real line count in the hunk header (an empty file has no hunk). */
export function untrackedDiff(path: string, text: string): string {
  const head = `diff --git a/${path} b/${path}\nnew file mode 100644\n`;
  if (text === '') return head;
  const endsWithNewline = /\r?\n$/.test(text);
  const rows = text.replace(/\r?\n$/, '').split(/\r?\n/);
  const range = rows.length === 1 ? '+1' : `+1,${rows.length}`;
  return `${head}--- /dev/null\n+++ b/${path}\n@@ -0,0 ${range} @@\n${rows.map((l) => `+${l}`).join('\n')}\n${endsWithNewline ? '' : '\\ No newline at end of file\n'}`;
}

export class PipelineGit implements PipelineGitPort, WorktreeGitPort {
  constructor(
    private readonly runner: CommandRunner,
    private readonly cwd: string,
    /** Reads a new file for the pending diff; defaults to the file system under `cwd`. */
    private readonly readNew: (rel: string) => Promise<string | undefined> = async (rel) => {
      try {
        return await fs.readFile(path.join(cwd, rel), 'utf8');
      } catch {
        return undefined;
      }
    },
  ) {}

  private async git(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const refusal = pipelineGitRefusal(args);
    if (refusal) throw new Error(`refused: ${refusal}`);
    // Runs in different worktrees share one `.git/config`. On Windows a read that meets another process's rewrite fails for a moment
    // ("unable to access ... config: Permission denied", "could not lock config file"). Nothing was changed by that failure, so it is
    // tried again a few times, except `worktree add`, which is not repeated (it is handled where it is made, see worktree.ts).
    const retryable = !(args[0] === 'worktree' && args[1] === 'add');
    for (let attempt = 0; ; attempt++) {
      const r = await this.runner.run('git', args, { cwd: this.cwd });
      if (r.code === 0 || !retryable || attempt >= 4 || !CONFIG_CONTENTION.test(`${r.stderr}${r.stdout}`)) return r;
      await new Promise((resolve) => setTimeout(resolve, 120 * (attempt + 1)));
    }
  }

  async currentBranch(): Promise<BranchState> {
    return branchStateFrom(await this.git(['symbolic-ref', '-q', 'HEAD']));
  }

  /** The two answers a run asks for over and over (a git process each time), kept while the ref files they come from are the same. */
  private readonly kept = new Map<'default' | 'base', { key: string; value: string }>();

  /** What those answers depend on, read from the repository's own files; undefined (nothing is kept) when a file that must be there is not. */
  private async refsKey(refs: string[], head: boolean): Promise<string | undefined> {
    const stamp = async (p: string): Promise<string> => fs.stat(p).then((s) => `${s.mtimeMs}:${s.size}:${s.ino}`, () => '-');
    try {
      const dotGit = path.join(this.cwd, '.git');
      const link = (await fs.stat(dotGit)).isFile() ? /^gitdir: (.+?)\s*$/.exec(await fs.readFile(dotGit, 'utf8'))?.[1] : undefined;
      const own = link ? path.resolve(this.cwd, link) : dotGit;
      const common = link ? path.resolve(own, (await fs.readFile(path.join(own, 'commondir'), 'utf8')).trim()) : own;
      const parts = await Promise.all(['packed-refs', 'shallow', ...refs].map((f) => stamp(path.join(common, f))));
      if (head) {
        // the reflog grows with every commit, switch, merge, rebase and reset; a repository without one keeps nothing
        const log = await stamp(path.join(own, 'logs', 'HEAD'));
        if (log === '-') return undefined;
        parts.push(await fs.readFile(path.join(own, 'HEAD'), 'utf8'), log);
      }
      return parts.join('|');
    } catch {
      return undefined;
    }
  }

  private async keep(what: 'default' | 'base', key: string | undefined, ask: () => Promise<string | undefined>): Promise<string | undefined> {
    const had = this.kept.get(what);
    if (key !== undefined && had?.key === key) return had.value;
    const value = await ask();
    if (key !== undefined && value !== undefined) this.kept.set(what, { key, value });
    else this.kept.delete(what);
    return value;
  }

  async defaultBranch(): Promise<string | undefined> {
    const named = await this.keep('default', await this.refsKey(['refs/remotes/origin/HEAD'], false), async () => {
      const head = await this.git(['symbolic-ref', 'refs/remotes/origin/HEAD']);
      const name = head.code === 0 ? head.stdout.trim().replace(/^refs\/remotes\/origin\//, '') : '';
      return name && plainRef(name) ? name : undefined;
    });
    if (named) return named;
    for (const candidate of CONVENTIONAL_DEFAULTS) {
      for (const ref of [`refs/remotes/origin/${candidate}`, `refs/heads/${candidate}`]) {
        if ((await this.git(['rev-parse', '--verify', '--quiet', ref])).code === 0) return candidate;
      }
    }
    return undefined;
  }

  async statusPaths(): Promise<string[]> {
    const r = await this.git(['status', '--porcelain', '-uall']);
    if (r.code !== 0) throw new Error(`git status failed: ${r.stderr.trim().slice(0, 300)}`);
    return parsePorcelain(r.stdout);
  }

  private async mergeBase(): Promise<string | undefined> {
    const base = await this.defaultBranch();
    if (!base) return undefined;
    return this.keep('base', await this.refsKey([`refs/remotes/origin/${base}`, `refs/heads/${base}`], true), async () => {
      for (const ref of [`origin/${base}`, base]) {
        if (!plainRef(ref)) continue;
        const r = await this.git(['merge-base', ref, 'HEAD']);
        const sha = r.stdout.trim();
        if (r.code === 0 && SHA_RE.test(sha)) return sha;
      }
      return undefined;
    });
  }

  async filesChanged(): Promise<string[]> {
    const found = new Set<string>(await this.statusPaths());
    const base = await this.mergeBase();
    if (base) {
      const r = await this.git(['diff', '--name-only', base, 'HEAD']);
      if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim().slice(0, 300)}`);
      for (const p of lines(r.stdout)) found.add(p.startsWith('"') ? unquoteGitPath(p) : p.replace(/\\/g, '/'));
    }
    return [...found].sort();
  }

  async branchDiff(): Promise<string> {
    const base = await this.mergeBase();
    if (!base) return '';
    const r = await this.git(['diff', base, 'HEAD']);
    if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  }

  private async statusEntries(): Promise<{ code: string; path: string }[]> {
    const r = await this.git(['status', '--porcelain', '-uall']);
    if (r.code !== 0) throw new Error(`git status failed: ${r.stderr.trim().slice(0, 300)}`);
    return parsePorcelainEntries(r.stdout);
  }

  async blockedFiles(): Promise<string[]> {
    return blockedSecretFiles(await this.statusEntries());
  }

  async pendingDiff(): Promise<string> {
    const parts: string[] = [];
    const tracked = await this.git(['diff', 'HEAD']);
    if (tracked.code === 0) parts.push(tracked.stdout);
    for (const e of await this.statusEntries()) {
      if (e.code !== '??') continue;
      const text = await this.readNew(e.path);
      if (text === undefined) continue;
      parts.push(untrackedDiff(e.path, text));
    }
    return parts.join('\n');
  }

  async changeStat(): Promise<{ path: string; added: number; removed: number }[]> {
    const out = new Map<string, { added: number; removed: number }>();
    const r = await this.git(['diff', '--numstat', 'HEAD']);
    if (r.code === 0) {
      for (const line of lines(r.stdout)) {
        const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
        if (!m) continue;
        const file = m[3]!.startsWith('"') ? unquoteGitPath(m[3]!) : m[3]!.replace(/\\/g, '/');
        out.set(file, { added: m[1] === '-' ? 0 : Number(m[1]), removed: m[2] === '-' ? 0 : Number(m[2]) });
      }
    }
    for (const e of await this.statusEntries()) {
      if (e.code !== '??' || out.has(e.path)) continue;
      const text = await this.readNew(e.path);
      out.set(e.path, { added: text === undefined || text === '' ? 0 : text.split(/\r?\n/).length - (text.endsWith('\n') ? 1 : 0), removed: 0 });
    }
    return [...out].map(([path, n]) => ({ path, ...n })).sort((x, y) => x.path.localeCompare(y.path));
  }

  async diffStat(): Promise<string> {
    const base = await this.mergeBase();
    if (!base) return '';
    const r = await this.git(['diff', '--stat', base, 'HEAD']);
    if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout.replace(/\r\n/g, '\n').trimEnd();
  }

  async remoteUrl(): Promise<string | undefined> {
    const r = await this.git(['remote', 'get-url', 'origin']);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
  }

  async push(branch: string): Promise<PushResult> {
    // The last line of defence, whoever calls this: the default branch and the always-protected ones are never pushed.
    if (!plainRef(branch)) return { ok: false, message: `'${branch}' is not a plain branch name, so nothing was pushed.` };
    const base = await this.defaultBranch().catch(() => undefined);
    const rule = branch === base ? 'the default branch' : protectedBy(branch);
    if (rule) return { ok: false, message: `${branch} is ${rule === 'the default branch' ? rule : `a protected branch (${rule})`}, and J.O.B.S never pushes it.` };
    // A worktree whose push URL
    // J.O.B.S disabled for chat pushes is pushed to the real address, then given the upstream `push -u` would have written
    const guarded = await this.git(['config', '--worktree', '--get-all', 'remote.origin.pushurl']);
    if (guarded.code === 0 && guarded.stdout.split(/\r?\n/).includes(DISABLED_PUSH_URL)) {
      const target = await this.realOrigin();
      if (!target) return { ok: false, message: 'This worktree\'s push is guarded for chat jobs and J.O.B.S could not read where origin really points, so nothing was pushed.' };
      const done = await serialized('<git-config>', async () => {
        const r = await this.git(['push', target, `refs/heads/${branch}:refs/heads/${branch}`]);
        if (r.code !== 0) return r;
        const sha = (await this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).stdout.trim();
        if (sha) await this.git(['update-ref', `refs/remotes/origin/${branch}`, sha]);
        await this.git(['branch', `--set-upstream-to=origin/${branch}`, branch]);
        return r;
      });
      return done.code === 0 ? { ok: true } : { ok: false, message: hookMessage(done.stdout, done.stderr) };
    }
    // `push -u` writes the branch's tracking lines into the shared `.git/config`: pushes from runs side by side take their turn.
    const done = await serialized('<git-config>', () => this.git(pushArgs(branch)));
    return done.code === 0 ? { ok: true } : { ok: false, message: hookMessage(done.stdout, done.stderr) };
  }

  /** Where origin really pushes: its shared push URL (not the chat guard's), else its fetch URL. */
  private async realOrigin(): Promise<string | undefined> {
    const shared = await this.git(['config', '--local', '--get-all', 'remote.origin.pushurl']);
    const first = shared.code === 0 ? shared.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l && l !== DISABLED_PUSH_URL) : undefined;
    if (first) return first;
    const url = (await this.git(['config', '--get', 'remote.origin.url'])).stdout.trim();
    return url && !url.startsWith('-') && !/[\0\r\n]/.test(url) ? url : undefined;
  }

  async localBranchExists(name: string): Promise<boolean> {
    if (!plainRef(name)) return false;
    return (await this.git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`])).code === 0;
  }

  async localHeads(): Promise<string[] | undefined> {
    const r = await this.git(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    if (r.code !== 0) return undefined;
    return r.stdout.split(/\r?\n/).map((l) => l.trim()).filter((n) => n && plainRef(n));
  }

  async commitsAhead(base: string, branch: string): Promise<number | undefined> {
    const range = `${base}..${branch}`;
    if (!aheadRange(range)) return undefined;
    const r = await this.git(['rev-list', '--count', range]);
    const n = Number(r.stdout.trim());
    return r.code === 0 && Number.isInteger(n) ? n : undefined;
  }

  async mergeConflicts(base: string): Promise<string[] | undefined> {
    const r = await this.git(['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', base]);
    // 0: it merges cleanly; 1: conflicts, listed after the tree id; anything else: git could not tell (an old git, an unknown ref).
    if (r.code === 0) return [];
    if (r.code === 1) return r.stdout.split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean);
    return undefined;
  }

  async mergeIn(base: string): Promise<{ ok: true } | { ok: false; message: string }> {
    const r = await this.git(['merge', '--no-edit', base]);
    if (r.code === 0) return { ok: true };
    await this.git(['merge', '--abort']).catch(() => undefined);
    return { ok: false, message: (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join(' ').slice(0, 300) || `git merge exited with ${r.code}` };
  }

  async remoteHeads(): Promise<string[] | undefined> {
    const r = await this.git(['ls-remote', '--heads', 'origin']);
    if (r.code !== 0) return undefined;
    return r.stdout.split(/\r?\n/).map((l) => /\trefs\/heads\/(.+)$/.exec(l.trim())?.[1]).filter((n): n is string => !!n && plainRef(n));
  }

  async remoteBranchExists(name: string): Promise<boolean | undefined> {
    if (!plainRef(name)) return false;
    const r = await this.git(['ls-remote', '--heads', 'origin', name]);
    if (r.code !== 0) return undefined;
    return r.stdout.split(/\r?\n/).some((l) => l.trim().endsWith(`refs/heads/${name}`));
  }

  private async step(args: string[]): Promise<GitStep> {
    const r = await this.git(args);
    return r.code === 0 ? { ok: true } : { ok: false, message: hookMessage(r.stdout, r.stderr) };
  }

  fetchBranch(name: string): Promise<GitStep> {
    return this.step(['fetch', 'origin', name]);
  }

  async recentSubjects(): Promise<string[] | undefined> {
    const r = await this.git(['log', '-n', '50', '--no-merges', '--format=%s']);
    return r.code === 0 ? r.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : undefined;
  }

  async commitMsgHook(): Promise<string | undefined> {
    try {
      return await fs.readFile(path.join(this.cwd, '.husky', 'commit-msg'), 'utf8');
    } catch {
      return undefined;
    }
  }

  async preCommitHook(): Promise<string | undefined> {
    try {
      return await fs.readFile(path.join(this.cwd, '.husky', 'pre-commit'), 'utf8');
    } catch {
      return undefined;
    }
  }

  async renameBranch(from: string, to: string): Promise<GitStep> {
    if (!plainRef(from) || !plainRef(to)) return { ok: false, message: `not a branch name: ${plainRef(from) ? to : from}` };
    const moved = await this.step(['branch', '-m', from, to]);
    // A VS Code chat whose isolation worktree was on `from` recreates it from that name
    if (moved.ok) await this.step(['branch', from, to]).catch(() => undefined);
    return moved;
  }

  switchTo(name: string): Promise<GitStep> {
    return this.step(['switch', name]);
  }

  createBranch(name: string): Promise<GitStep> {
    return this.step(['switch', '-c', name]);
  }

  pullFastForward(): Promise<GitStep> {
    return this.step(['pull', '--ff-only']);
  }

  // ---- Stage W: worktrees

  fetchOrigin(): Promise<GitStep> {
    return this.step(['fetch', 'origin']);
  }

  async remoteTrackingExists(branch: string): Promise<boolean> {
    if (!plainRef(branch)) return false;
    return (await this.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).code === 0;
  }

  async listWorktrees(): Promise<WorktreeEntry[]> {
    const r = await this.git(['worktree', 'list', '--porcelain']);
    if (r.code !== 0) throw new Error(`git worktree list failed: ${r.stderr.trim().slice(0, 300)}`);
    const out: WorktreeEntry[] = [];
    for (const block of r.stdout.split(/\r?\n\r?\n/)) {
      const ls = block.split(/\r?\n/);
      const wt = ls.find((l) => l.startsWith('worktree '));
      if (!wt) continue;
      const br = ls.find((l) => l.startsWith('branch '));
      out.push({ path: wt.slice('worktree '.length).trim(), ...(br ? { branch: br.slice('branch '.length).trim().replace(/^refs\/heads\//, '') } : {}) });
    }
    return out;
  }

  addWorktree(path: string, branch: string, base?: string): Promise<GitStep> {
    return this.step(base ? ['worktree', 'add', path, '-b', branch, base] : ['worktree', 'add', path, branch]);
  }

  removeWorktree(path: string): Promise<GitStep> {
    return this.step(['worktree', 'remove', path]);
  }

  pruneWorktrees(): Promise<GitStep> {
    return this.step(['worktree', 'prune']);
  }

  async upstream(): Promise<string | undefined> {
    const r = await this.git(['rev-parse', '--abbrev-ref', '@{upstream}']);
    const name = r.stdout.trim();
    return r.code === 0 && name ? name : undefined;
  }

  async upstreamDiffFiles(): Promise<string[]> {
    const r = await this.git(['diff', '--name-only', 'HEAD', '@{upstream}']);
    return r.code === 0 ? lines(r.stdout).map((p) => (p.startsWith('"') ? unquoteGitPath(p) : p.replace(/\\/g, '/'))) : [];
  }

  async shortHead(): Promise<string | undefined> {
    const r = await this.git(['rev-parse', '--short', 'HEAD']);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
  }

  async headSha(): Promise<string | undefined> {
    const r = await this.git(['rev-parse', '--verify', '--quiet', 'HEAD']);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
  }

  async refSha(ref: string): Promise<string | undefined> {
    if (!/^refs\/(heads|remotes\/origin)\//.test(ref) || !plainRef(ref)) return undefined;
    const r = await this.git(['rev-parse', '--verify', '--quiet', ref]);
    return r.code === 0 && r.stdout.trim() ? r.stdout.trim() : undefined;
  }

  async diffBinary(): Promise<string> {
    const r = await this.git(['diff', '--binary', 'HEAD']);
    if (r.code !== 0) throw new Error(`git diff failed: ${r.stderr.trim().slice(0, 300)}`);
    return r.stdout;
  }

  async untrackedPaths(): Promise<string[]> {
    return (await this.statusEntries()).filter((e) => e.code === '??').map((e) => e.path);
  }

  applyCheck(patchFile: string): Promise<GitStep> {
    return this.step(['apply', '--check', '--binary', patchFile]);
  }

  applyPatch(patchFile: string): Promise<GitStep> {
    return this.step(['apply', '--binary', patchFile]);
  }

  restorePaths(paths: string[]): Promise<GitStep> {
    return this.step(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...paths]);
  }

  /** Sets these files aside in a named stash (tracked changes and new files alike), which also puts them back as they were at HEAD. */
  stashPaths(paths: string[], message: string): Promise<GitStep> {
    return this.step(['stash', 'push', '--include-untracked', '-m', `J.O.B.S put back ${message}`.replace(/[\r\n]+/g, ' ').slice(0, 200), '--', ...paths]);
  }

  async commit(message: string): Promise<CommitResult> {
    // Before anything is staged: a message with spend or budget is refused here, in words (the allow-list refuses it too).
    const spend = pipelineGitRefusal(['commit', '-m', message]);
    if (spend && /spend or budget/.test(spend)) return { ok: false, message: spend };
    // The last line of defence for (a): whoever calls this, a new secret-named file is never staged.
    const blocked = await this.blockedFiles();
    if (blocked.length > 0) return { ok: false, message: blockedFilesMessage(blocked) };
    const add = await this.git(['add', '-A']);
    if (add.code !== 0) return { ok: false, message: hookMessage(add.stdout, add.stderr) };
    const done = await this.git(['commit', '-m', message]);
    if (done.code !== 0) {
      const text = hookMessage(done.stdout, done.stderr);
      // 124: the runner's own code for a command it stopped at the time limit
      return { ok: false, nothing: /nothing (added )?to commit/i.test(`${done.stdout}${done.stderr}`), ...(done.code === 124 ? { timedOut: true as const } : {}), message: text };
    }
    const sha = await this.git(['rev-parse', '--short', 'HEAD']);
    return { ok: true, sha: sha.stdout.trim() };
  }
}
