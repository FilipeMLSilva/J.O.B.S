//
//   ensureWorktree  fetch -> create (from the fresh `origin/<default>`, or from the ticket branch when it already exists) or reuse the
//                   run's recorded worktree -> `pull --ff-only` on a resume when the branch has its own upstream -> the repo's install
//                   command in a NEW worktree (W3).
//   removeWorktree  cleanup: only after the branch is pushed, with no uncommitted changes, never while a window has it open, never
//                   with --force (the allow-list has no such shape); then `worktree prune`.
//   promoteAdhoc    ad-hoc work becomes a ticket: fetch, a new worktree from the fresh default, the regular checkout's uncommitted diff
//                   (tracked as a binary patch, untracked files copied) applied on top. The regular checkout is never touched.
//
// Never merge, rebase, stash, reset or force: a fast-forward that is not possible, or a patch that does not apply, is a "Needs you"
// stop that names the files. No network is a warning, and the run carries on from local. No `vscode` import.

import { promises as fsp, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { resilience } from '../../resilience/report.js';
import { protectedBy } from './branchGuard.js';
import type { GitStep, WtGit } from './gitOps.js';
import { INSTALL_FAILED_MARK } from './suiteUnavailable.js';

const MAX_FILES_SHOWN = 20;

/** `feature/ABC-123-add-a-check` -> `feature-ABC-123-add-a-check`: one folder name. */
export function branchSlug(branch: string): string {
  const slug = branch.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '');
  return (slug || 'branch').slice(0, 120);
}

/** Where a run's worktree goes. Default `<repo parent>/<repo>-worktrees/<branch-slug>` (same drive as the repo). With
 * `jobs.pipeline.worktreeRoot` set: `<root>/<repo>/<branch-slug>` (the repo folder keeps two repos with one branch name apart). */
export function worktreePathFor(repoRoot: string, branch: string, worktreeRoot?: string): string {
  const repo = basename(resolve(repoRoot));
  const base = worktreeRoot && worktreeRoot.trim() ? join(isAbsolute(worktreeRoot) ? worktreeRoot : resolve(repoRoot, worktreeRoot), repo) : join(dirname(resolve(repoRoot)), `${repo}-worktrees`);
  return join(base, branchSlug(branch));
}

const norm = (p: string): string => {
  // The real path, so 8.3 short names (Windows temp folders) and symlinks do not make one folder look like two.
  let real = resolve(p);
  try {
    real = realpathSync.native(real);
  } catch {
    // a folder that does not exist (yet): the path as written
  }
  const r = real.split(sep).join('/');
  return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
};
export const samePathIn = (a: string, b: string): boolean => norm(a) === norm(b);

/** Several runs share one repository (one `.git`): fetching, adding and removing worktrees write its refs and config, and git answers a second
 * writer with "could not lock config file". Within this process they go one after another per repository; the install and the writer do not.
 * The in-depth review's temporary worktrees (review/integration.ts) take the same lock, by the same real path. */
const repoQueues = new Map<string, Promise<unknown>>();
export function withRepoLock<T>(repoRoot: string, task: () => Promise<T>): Promise<T> {
  return serialized(norm(repoRoot), task);
}

/** Tasks with the same key run one after another (an error in one does not stop the next). */
export function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = repoQueues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.catch(() => undefined);
  repoQueues.set(key, tail);
  void tail.then(() => {
    if (repoQueues.get(key) === tail) repoQueues.delete(key);
  });
  return run;
}

export interface WorktreeLocale {
  /** Does a path exist on disk? */
  exists(path: string): Promise<boolean>;
  mkdirp(path: string): Promise<void>;
}

export const nodeLocale: WorktreeLocale = {
  exists: async (p) => {
    try {
      await fsp.access(p);
      return true;
    } catch {
      return false;
    }
  },
  mkdirp: async (p) => {
    await fsp.mkdir(p, { recursive: true });
  },
};

export type InstallResult = { ok: true; ran?: string } | { ok: false; reason: string; /** The person's stop or the kill switch ended it: the run stops too. */ stopped?: boolean };

export interface EnsureInput {
  /** The regular checkout of the repo: only read and used for `fetch` and `worktree` commands. */
  originGit: WtGit;
  gitFor: (path: string) => WtGit;
  repoRoot: string;
  /** Label for messages: the repo name in a multi-repo ticket. */
  label?: string;
  branchName: () => Promise<string | undefined>;
  protectedBranches?: readonly string[];
  /** What an earlier run of this ticket recorded for this repo. */
  recorded?: { branch?: string; path?: string };
  worktreeRoot?: string;
  /** Runs once in a NEW worktree, right after it exists and before the install (promotion: the person's uncommitted work is moved in). A failure removes the empty worktree. */
  afterCreate?: (path: string, git: WtGit) => Promise<{ ok: true } | { ok: false; reason: string; needsYou?: { files: string[] } }>;
  /** The repo's install command in a NEW worktree (W3). Absent: none runs. */
  install?: (path: string) => Promise<InstallResult>;
  /** Git-ignored local files (relative to the repo root) copied from the regular checkout into the worktree when it lacks them (`jobs.worktree.copyIgnored`). */
  copyIgnored?: readonly string[];
  trace: (line: string) => void;
  locale?: WorktreeLocale;
}

export type EnsureResult =
  | { ok: true; path: string; git: WtGit; branch: string; how: 'created' | 'reused'; offline: boolean }
  | { ok: false; reason: string; needsYou?: { files: string[] }; kind: 'worktree' | 'install' };

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function divergedReason(branch: string, files: string[], label?: string): string {
  const shown = files.slice(0, MAX_FILES_SHOWN).join(', ');
  const more = files.length > MAX_FILES_SHOWN ? ` and ${files.length - MAX_FILES_SHOWN} more` : '';
  const which = files.length > 0 ? ` Files that differ between your branch and origin/${branch}: ${shown}${more}.` : '';
  return `${label ? `${label}: ` : ''}${branch} and origin/${branch} have diverged, so a fast-forward is not possible and nothing was written.${which} J.O.B.S never merges, rebases, stashes, resets or forces: bring the branch in line yourself, then run the ticket again.`;
}

function failStep(step: GitStep): string {
  return step.ok ? '' : step.message;
}

export async function ensureWorktree(input: EnsureInput): Promise<EnsureResult> {
  const { trace } = input;
  const locale = input.locale ?? nodeLocale;
  const at = input.label ? ` in ${input.label}` : '';
  const lock = <T>(task: () => Promise<T>): Promise<T> => withRepoLock(input.repoRoot, task);
  // The regular checkout's git, with every write to the shared repository taken in turn.
  const originGit: WtGit = Object.create(input.originGit) as WtGit;
  originGit.fetchOrigin = () => lock(() => input.originGit.fetchOrigin());
  originGit.addWorktree = (path, branch, base) => lock(() => input.originGit.addWorktree(path, branch, base));
  originGit.removeWorktree = (path) => lock(() => input.originGit.removeWorktree(path));
  originGit.pruneWorktrees = () => lock(() => input.originGit.pruneWorktrees());
  // A pull in a worktree fetches into the repository's shared refs (`refs/remotes/origin/*`): taken in turn with the fetches and adds of the other runs.
  const lockedPull = (git: WtGit): WtGit => {
    const g: WtGit = Object.create(git) as WtGit;
    g.pullFastForward = () => lock(() => git.pullFastForward());
    return g;
  };
  const fail = (reason: string, extra: { needsYou?: { files: string[] }; kind?: 'worktree' | 'install' } = {}): EnsureResult => ({
    ok: false,
    kind: extra.kind ?? 'worktree',
    reason: `${input.label ? `${input.label}: ` : ''}${reason}`,
    ...(extra.needsYou ? { needsYou: extra.needsYou } : {}),
  });
  try {
    // 1. Fresh code first (W4). No network (or no origin): a warning, and the run carries on from local.
    const origin = await originGit.remoteUrl().catch(() => undefined);
    let offline = false;
    if (!origin) {
      offline = true;
      trace(`[jobs-devagent] setup: no origin remote${at}; working from local`);
    } else {
      const fetched = await originGit.fetchOrigin();
      if (fetched.ok) trace(`[jobs-devagent] setup: fetched origin${at}`);
      else {
        offline = true;
        trace(`[jobs-devagent] setup warning: git fetch origin failed${at} (${fetched.message.split(/\r?\n/)[0]}); continuing from local`);
        resilience.report({ kind: 'git_transient', outcome: 'fell-back', attempts: 1, subject: 'fetch', via: 'skip', stage: 'setup', sample: fetched.message });
      }
    }

    const base = await originGit.defaultBranch().catch(() => undefined);
    if (!base) return fail("The repo's default branch could not be read, so no worktree was made. Set origin/HEAD or use a conventional default branch name, then run it again.");
    const name = input.recorded?.branch ?? (await input.branchName());
    if (!name) return fail('The ticket branch name could not be built, so no worktree was made.');
    if (name === base || protectedBranches(name, input.protectedBranches)) {
      return fail(`The branch pattern gives ${name}, which is the default or a protected branch, so no worktree was made. Change jobs.git.branchPattern.`);
    }

    // W3: the repo's own install, in a new worktree and in a reused one that has none. A failed or slow install (registry sign-in, proxy, a
    // native module) does not end the run or take the worktree away: it is said, and a check that then cannot run is not verified. A stop still stops.
    const install = async (path: string): Promise<EnsureResult | undefined> => {
      const installed = await input.install!(path);
      const mark = join(path, INSTALL_FAILED_MARK);
      if (installed.ok) {
        await fsp.rm(mark, { force: true }).catch(() => undefined);
        return undefined;
      }
      // only inside an existing node_modules (git ignores it): without one the next run installs anyway
      await fsp.writeFile(mark, '', 'utf8').catch(() => undefined);
      if (installed.stopped) return fail(`${installed.reason}\nThe worktree ${path} was kept as it is.`, { kind: 'install' });
      trace(`[jobs-devagent] setup warning: ${installed.reason}\nThe worktree ${path} is kept and the run goes on; what cannot run without the dependencies is not verified.`);
      return undefined;
    };
    const installIfMissing = async (path: string): Promise<EnsureResult | undefined> => {
      if (!input.install || !(await locale.exists(join(path, 'package.json')))) return undefined;
      if (!(await locale.exists(join(path, INSTALL_FAILED_MARK)))) {
        // Yarn Plug'n'Play installs with no node_modules at all
        for (const sign of ['node_modules', '.pnp.cjs', '.pnp.js']) if (await locale.exists(join(path, sign))) return undefined;
      }
      trace(`[jobs-devagent] setup: the worktree ${path}${at} has no installed dependencies; installing them`);
      return install(path);
    };

    // 2. A worktree already on that branch (the resume case) is reused, wherever it is. The regular checkout itself is never used.
    const listed = await originGit.listWorktrees();
    const holder = listed.find((w) => w.branch === name);
    if (holder && samePathIn(holder.path, input.repoRoot)) {
      return fail(`${name} is checked out in your own folder (${holder.path}), and J.O.B.S does not switch your folder. Switch it to another branch yourself, then run the ticket again, or work on it there.`);
    }
    if (holder && (await locale.exists(holder.path))) {
      const git = input.gitFor(holder.path);
      const pulled = await pullIfTracked(lockedPull(git), name, offline, input.label, trace);
      if (!pulled.ok) return pulled.result;
      trace(`[jobs-devagent] setup: reusing the worktree for ${name}${at} (${holder.path})`);
      await copyLocalFiles(input.repoRoot, holder.path, input.copyIgnored ?? [], trace);
      const deps = await installIfMissing(holder.path);
      if (deps) return deps;
      return { ok: true, path: input.recorded?.path && samePathIn(input.recorded.path, holder.path) ? input.recorded.path : holder.path, git, branch: name, how: 'reused', offline };
    }
    if (holder) {
      // Registered, but the folder is gone: forget it so the branch can be checked out again.
      await originGit.pruneWorktrees().catch(() => undefined);
    }

    // 3. Create it. The branch exists (locally, or on the remote only): check that one out. Otherwise branch from the fresh default.
    const target = input.recorded?.path && !holder ? input.recorded.path : worktreePathFor(input.repoRoot, name, input.worktreeRoot);
    if (await locale.exists(target)) {
      const registered = listed.find((w) => samePathIn(w.path, target));
      if (registered && registered.branch === undefined) {
        const git = input.gitFor(target);
        const switched = await git.switchTo(name);
        if (!switched.ok) return fail(`The worktree ${target} is on a detached HEAD and could not be switched back to ${name}: ${failStep(switched)}`);
        trace(`[jobs-devagent] setup: the worktree ${target} was on a detached HEAD; switched it back to ${name}${at}`);
        const pulled = await pullIfTracked(lockedPull(git), name, offline, input.label, trace);
        if (!pulled.ok) return pulled.result;
        const deps = await installIfMissing(target);
        if (deps) return deps;
        return { ok: true, path: target, git, branch: name, how: 'reused', offline };
      }
      if (registered) {
        return fail(`The worktree folder ${target} is a worktree on ${registered.branch}, not on ${name}, so J.O.B.S did not use it. Switch it to ${name} (or detach it), or remove it, then run it again.`);
      }
      return fail(`The worktree folder ${target} already exists but git does not know it as a worktree, so J.O.B.S did not use it. Remove or rename that folder, then run it again.`);
    }
    await locale.mkdirp(dirname(target));
    const localSha = await originGit.refSha(`refs/heads/${name}`);
    const remoteHas = await originGit.remoteTrackingExists(name);
    let added: GitStep;
    let from: string;
    if (localSha) {
      added = await originGit.addWorktree(target, name);
      from = `the existing branch ${name}`;
    } else if (remoteHas) {
      added = await originGit.addWorktree(target, name, `origin/${name}`);
      from = `origin/${name}`;
    } else {
      const baseRef = (await originGit.remoteTrackingExists(base)) ? `origin/${base}` : base;
      added = await originGit.addWorktree(target, name, baseRef);
      from = baseRef;
    }
    if (!added.ok && /unable to write upstream branch configuration/i.test(added.message) && (await locale.exists(target))) {
      // Git made the branch and the folder and only could not write its tracking line (another process held .git/config). The tracking is not used.
      trace(`[jobs-devagent] setup warning: the worktree ${target} was made, but git could not write its tracking line (${added.message.split(/\r?\n/).find((l) => /error:/.test(l)) ?? 'config locked'})`);
      added = { ok: true };
    }
    if (!added.ok) return fail(`Could not make the worktree for ${name}: ${failStep(added)}`);
    const git = input.gitFor(target);
    trace(`[jobs-devagent] setup: created the worktree ${target} on ${name} from ${from}${at}`);
    if (localSha) {
      const pulled = await pullIfTracked(lockedPull(git), name, offline, input.label, trace);
      if (!pulled.ok) return pulled.result;
    }

    if (input.afterCreate) {
      const after = await input.afterCreate(target, git);
      if (!after.ok) {
        const gone = await originGit.removeWorktree(target);
        if (gone.ok) await originGit.pruneWorktrees().catch(() => undefined);
        return fail(`${after.reason}${gone.ok ? '' : ` The new worktree ${target} was kept.`}`, { needsYou: after.needsYou });
      }
    }

    await copyLocalFiles(input.repoRoot, target, input.copyIgnored ?? [], trace);
    // 4. W3: a new worktree has no dependencies. Always run the repo's own install command.
    if (input.install) {
      const stop = await install(target);
      if (stop) return stop;
    }
    return { ok: true, path: target, git, branch: name, how: 'created', offline };
  } catch (err) {
    return fail(`Setup could not make or reuse the worktree: ${text(err)}`);
  }
}

/**
 * The listed local
 * files are copied from the regular checkout when the worktree has none, never over one it has. Only plain relative paths inside both folders. Returns what was
 * copied; a file the checkout does not have is said, not an error.
 */
export async function copyLocalFiles(from: string, to: string, files: readonly string[], trace: (line: string) => void): Promise<string[]> {
  const copied: string[] = [];
  const missing: string[] = [];
  for (const raw of files) {
    const rel = raw.trim().replace(/\\/g, '/');
    if (!rel || isAbsolute(rel) || rel.split('/').some((p) => p === '..' || p === '') || rel.startsWith('.git/')) continue;
    const src = resolve(from, rel);
    const dst = resolve(to, rel);
    if (!src.startsWith(resolve(from) + sep) || !dst.startsWith(resolve(to) + sep)) continue;
    const have = await fsp.stat(src).then((s) => s.isFile(), () => false);
    if (!have) {
      missing.push(rel);
      continue;
    }
    if (await fsp.stat(dst).then(() => true, () => false)) continue;
    try {
      await fsp.mkdir(dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst);
      copied.push(rel);
    } catch (err) {
      trace(`[jobs-devagent] setup warning: could not copy ${rel} into the worktree: ${text(err)}`);
    }
  }
  if (copied.length) trace(`[jobs-devagent] setup: copied ${copied.length} local file(s) the repository ignores into the worktree: ${copied.join(', ')}`);
  if (missing.length) trace(`[jobs-devagent] setup warning: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} listed in jobs.worktree.copyIgnored but not in ${from}; the worktree has none`);
  return copied;
}

function protectedBranches(name: string, extra?: readonly string[]): boolean {
  return protectedBy(name, extra) !== undefined;
}

/** `pull --ff-only` in a worktree whose branch has its OWN upstream (`origin/<branch>`; a branch cut from `origin/main` tracks main, which is not it). */
async function pullIfTracked(
  git: WtGit,
  branch: string,
  offline: boolean,
  label: string | undefined,
  trace: (line: string) => void,
): Promise<{ ok: true } | { ok: false; result: EnsureResult }> {
  const at = label ? ` in ${label}` : '';
  const upstream = await git.upstream().catch(() => undefined);
  if (upstream !== `origin/${branch}`) return { ok: true };
  if (offline) {
    trace(`[jobs-devagent] setup warning: offline, so ${branch} was not brought up to date${at}; continuing from local`);
    return { ok: true };
  }
  const pulled = await git.pullFastForward();
  if (pulled.ok) {
    trace(`[jobs-devagent] setup: ${branch} is up to date${at} (git pull --ff-only)`);
    return { ok: true };
  }
  // Diverged only when each side has commits the other lacks. Anything else (uncommitted edits the incoming commit touches, a dropped connection) is git's
  // own message and the run goes on from local; a push git then refuses asks the person.
  const remote = `origin/${branch}`;
  const [mine, theirs] = await Promise.all([git.commitsAhead?.(remote, branch).catch(() => undefined), git.commitsAhead?.(branch, remote).catch(() => undefined)]);
  if (mine !== undefined && theirs !== undefined && (mine === 0 || theirs === 0)) {
    trace(`[jobs-devagent] setup warning: ${branch} was not brought up to date${at}; continuing from local. git said: ${pulled.message.trim()}`);
    return { ok: true };
  }
  const files = await git.upstreamDiffFiles().catch(() => [] as string[]);
  return { ok: false, result: { ok: false, kind: 'worktree', reason: divergedReason(branch, files, label), needsYou: { files } } };
}

// ---- cleanup

export type CleanupResult = { removed: true; path: string } | { removed: false; reason: string };

export interface CleanupInput {
  originGit: WtGit;
  /** The regular checkout's folder (the repository's lock key). */
  repoRoot: string;
  /** A git in the worktree itself. */
  worktreeGit: WtGit;
  path: string;
  branch: string;
  /** Best effort: is the folder open in a VS Code window? */
  isOpen?: (path: string) => boolean;
  locale?: WorktreeLocale;
  trace: (line: string) => void;
}

/** Removes a finished run's worktree, or says why not. Never forced; `worktree prune` after. */
export async function cleanupWorktree(input: CleanupInput): Promise<CleanupResult> {
  const { originGit, worktreeGit, path, branch } = input;
  const refuse = (reason: string): CleanupResult => {
    input.trace(`[jobs-devagent] worktree kept (${reason})`);
    return { removed: false, reason };
  };
  try {
    if (input.isOpen?.(path)) return refuse('it is open in a VS Code window');
    if (!(await (input.locale ?? nodeLocale).exists(path))) {
      await withRepoLock(input.repoRoot, () => originGit.pruneWorktrees()).catch(() => undefined);
      return { removed: false, reason: 'the folder is already gone; pruned' };
    }
    const dirty = await worktreeGit.statusPaths();
    if (dirty.length > 0) return refuse(`it has uncommitted changes: ${dirty.slice(0, 5).join(', ')}`);
    const head = await worktreeGit.headSha();
    const pushed = await worktreeGit.refSha(`refs/remotes/origin/${branch}`);
    if (!head || !pushed || head !== pushed) return refuse(`${branch} is not pushed (HEAD differs from origin/${branch})`);
    const removed = await withRepoLock(input.repoRoot, () => originGit.removeWorktree(path));
    if (!removed.ok) return refuse(`git would not remove it: ${removed.message.split(/\r?\n/)[0]}`);
    await withRepoLock(input.repoRoot, () => originGit.pruneWorktrees()).catch(() => undefined);
    input.trace(`[jobs-devagent] worktree removed (${path})`);
    return { removed: true, path };
  } catch (err) {
    return refuse(text(err));
  }
}

