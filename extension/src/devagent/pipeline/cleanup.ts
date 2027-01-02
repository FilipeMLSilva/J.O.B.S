// "worktree cleanup needs to be done after Merge so that we don't bloat the environment". J.O.B.S makes git worktrees and
// local branches (a pipeline run's per ticket and repo, recorded in SetupState; a chat job's, guarded by jobs_pushChatJob; an in-depth review's detached
// `jobs-review-*` checkouts, which the review removes itself unless the window went away mid-review). Once their pull requests are done they are removed,
// deterministically, on every Update (the cockpit's PR listing refresh), right after a Merge click, and on `jobs.cleanupWorktrees`.
//
// The planner (`planBranch`, `planReview`) is pure; the executor (`cleanupMerged`) reads git and GitHub through ports and acts through `cleanupGitRefusal`'s
// exact shapes only. The rules:
//   - a branch's worktree and local branch go once EVERY pull request of that branch in that repository is merged or closed (none open, at least one known);
//     closed without a merge counts only when the branch is on origin, the local branch is not ahead of it, and its head is one a closed pull request had: this clone
//     still lists a branch that was deleted on GitHub, while GitHub keeps a pull request's commits (so the work can always be brought back);
//   - never while a run of the ticket is active, never the default or a protected branch (jobs.git.protectedBranches), never the person's own checkout (only a
//     linked worktree J.O.B.S recorded or guarded), never a worktree with uncommitted changes or open in a VS Code window, never commits that are not on the
//     remote, never a branch checked out in another working tree;
//   - `git worktree remove <path>` (never --force), `git worktree prune`, `git branch -d` (refuses an unmerged branch); `git branch -D` only when GitHub says a
//     pull request of the branch was MERGED with exactly the local branch's head as its head (a squash or rebase merge, which `-d` cannot see);
//   - a review worktree (J.O.B.S's own temporary `jobs-review-*` copy of a pull request's head; no one's work lives there) goes once its pull request is
//     merged or closed and no in-depth review is running, with `git worktree remove --force` like the review's own end-of-run cleanup (its checks leave
//     build output). That is the ONLY forced removal, and the git shape allows it only for a `jobs-review-*` folder; everything else keeps the rules above.
// Whatever is removed is forgotten in the run state (SetupState) and the run's record, so nothing points at a removed path; a second pass does nothing.
// Never throws; every failure is a trace line. No `vscode` import.

import { promises as fsp } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import type { CommandRunner } from '../../wizard/ports.js';
import { DISABLED_PUSH_URL } from '../../adhoc/chatWorktree.js';
import { WORKTREE_PREFIX } from '../../review/integration.js';
import { protectedBy } from './branchGuard.js';
import { SetupState } from './setup.js';
import { samePathIn, withRepoLock } from './worktree.js';
import { plainRef } from '../../live/refName.js';

export type PrState = 'open' | 'closed' | 'merged';

export interface PrFact {
  number: number;
  state: PrState;
  /** The pull request's head commit (for a merged one: the head that was merged). */
  headSha?: string;
  /** The ticket it names (its branch or title), when it names one. */
  key?: string;
}

// ---------------------------------------------------------------------------------------------------------------- the planner (pure)

/** Is the worktree in use in this window: it, or a folder inside it, is open as a folder, or a file in it has unsaved changes (git does not see those). */
export function usedInWindow(worktree: string, folders: readonly string[], unsaved: readonly string[]): boolean {
  const inside = (p: string): boolean => {
    for (let at = resolve(p), up = dirname(at); ; at = up, up = dirname(at)) {
      if (samePathIn(at, worktree)) return true;
      if (up === at) return false;
    }
  };
  return folders.some(inside) || unsaved.some(inside);
}

export interface BranchFacts {
  branch: string;
  /** The worktree J.O.B.S recorded (or guarded) for the branch. Absent: only the branch is recorded. */
  worktree?: {
    path: string;
    exists: boolean;
    /** git lists it as a working tree of the checkout. */
    registered: boolean;
    /** It is the checkout's main working tree: the person's own folder. */
    main: boolean;
    /** The branch git lists for it; undefined: a detached HEAD. */
    onBranch?: string;
    /** `git status --porcelain -uall` paths; undefined: it could not be read. */
    dirty?: string[];
    open?: boolean;
  };
  /** `refs/heads/<branch>`; undefined: there is no local branch. */
  localHead?: string;
  /** `refs/remotes/origin/<branch>`; undefined: origin has no such branch (as far as this clone knows). */
  remoteHead?: string;
  /** The local branch is origin's, or behind it (`merge-base --is-ancestor`). */
  onRemote: boolean;
  /** The local branch is the head of a merged pull request, or behind one (when this clone has that commit). */
  inMergedHead?: boolean;
  /** The local branch is the head of a pull request closed without a merge, or behind one. */
  inClosedHead?: boolean;
  /** Another working tree (not the recorded one) has the branch checked out. */
  checkedOutAt?: string;
  /** The default branch, or the protected pattern it matches. */
  protectedBy?: string;
  /** Every pull request whose head is this branch; undefined: GitHub could not be read. */
  prs: PrFact[] | undefined;
  /** A pipeline run of the ticket is in flight. */
  running: boolean;
}

export type BranchPlan =
  /** Not done yet (an open pull request, none, or unknown): nothing is said. */
  | { act: 'wait'; why: string }
  /** Done, but something must stay: said once. */
  | { act: 'skip'; why: string }
  /** Nothing of it is left: only the record is forgotten. */
  | { act: 'forget'; merged: number[]; closed: number[] }
  | { act: 'remove'; worktree?: string; branch?: string; squashVerified: boolean; merged: number[]; closed: number[] };

/** Are the branch's pull requests done? `undefined`: yes (every one merged or closed); else why it waits. */
export function prsWait(prs: readonly PrFact[] | undefined, branch: string): string | undefined {
  if (!prs) return `the pull requests of ${branch} could not be read`;
  if (prs.length === 0) return `${branch} has no pull request yet`;
  const open = prs.filter((p) => p.state === 'open');
  if (open.length) return `${open.map((p) => `#${p.number}`).join(', ')} ${open.length === 1 ? 'is' : 'are'} still open`;
  return undefined;
}

export function planBranch(f: BranchFacts): BranchPlan {
  const waiting = prsWait(f.prs, f.branch);
  if (waiting) return { act: 'wait', why: waiting };
  const prs = f.prs ?? [];
  const merged = prs.filter((p) => p.state === 'merged');
  const closed = prs.filter((p) => p.state === 'closed');
  const nums = { merged: merged.map((p) => p.number), closed: closed.map((p) => p.number) };
  const wt = f.worktree;
  const wtThere = !!wt && (wt.exists || wt.registered);
  if (!wtThere && !f.localHead) return { act: 'forget', ...nums };
  if (f.running) return { act: 'skip', why: 'a run of the ticket is active' };
  if (f.protectedBy) return { act: 'skip', why: `${f.branch} is ${f.protectedBy === 'the default branch' ? f.protectedBy : `a protected branch (${f.protectedBy})`}` };
  if (wt && wt.main) return { act: 'skip', why: `${wt.path} is your own checkout, which J.O.B.S never removes` };
  if (wt && wt.exists && !wt.registered) return { act: 'skip', why: `${wt.path} is not a git worktree of the checkout, so J.O.B.S does not delete the folder` };
  if (wt && wt.registered && wt.exists) {
    if (wt.onBranch !== f.branch) return { act: 'skip', why: `the worktree ${wt.path} is ${wt.onBranch ? `on ${wt.onBranch}` : 'on a detached HEAD'}, not on ${f.branch}` };
    if (wt.open) return { act: 'skip', why: `the worktree ${wt.path} is open in a VS Code window` };
    if (!wt.dirty) return { act: 'skip', why: `the state of the worktree ${wt.path} could not be read` };
    if (wt.dirty.length) return { act: 'skip', why: `the worktree ${wt.path} has uncommitted changes (${wt.dirty.slice(0, 5).join(', ')}${wt.dirty.length > 5 ? ', ...' : ''})` };
  }
  if (f.checkedOutAt) return { act: 'skip', why: `${f.branch} is checked out in ${f.checkedOutAt}` };
  if (f.localHead) {
    // Merged: the commits are on the remote when the branch is origin's (or behind it), or exactly the head GitHub merged. Closed only: origin has the branch AND the pull request holds the commits (origin/<branch> here outlives the branch on GitHub).
    const pushed = merged.length ? f.onRemote || !!f.inMergedHead || merged.some((p) => p.headSha === f.localHead) : !!f.remoteHead && f.onRemote && (!!f.inClosedHead || closed.some((p) => p.headSha === f.localHead));
    if (!pushed) return { act: 'skip', why: `${f.branch} has commits that are not on the remote` };
  }
  return {
    act: 'remove',
    ...(wt && wt.registered && wt.exists ? { worktree: wt.path } : {}),
    ...(f.localHead ? { branch: f.branch } : {}),
    squashVerified: !!f.localHead && merged.some((p) => p.headSha === f.localHead),
    ...nums,
  };
}

export interface ReviewFacts {
  path: string;
  exists: boolean;
  pr: PrFact | undefined;
  /** An in-depth review is running in this window (it removes its own worktrees when it ends). */
  reviewRunning: boolean;
  /** F1 (B-04): another window's review may still use this copy (its owner is alive, or nothing says it is not). Unknown = true. */
  inUseElsewhere?: boolean;
}

export type ReviewPlan = { act: 'wait'; why: string } | { act: 'skip'; why: string } | { act: 'prune' } | { act: 'remove'; path: string };

export function planReview(f: ReviewFacts): ReviewPlan {
  if (!f.pr) return { act: 'wait', why: 'its pull request could not be read' };
  if (f.pr.state === 'open') return { act: 'wait', why: `#${f.pr.number} is still open` };
  if (f.reviewRunning) return { act: 'skip', why: 'an in-depth review is running' };
  if (!f.exists) return { act: 'prune' };
  if (f.inUseElsewhere) return { act: 'skip', why: "another window's review may still be using it" };
  return { act: 'remove', path: f.path };
}

/** `(merged in #12)`, `(closed without merge: #9)`, `(merged in #12; closed #9)`. */
export function prsPhrase(merged: readonly number[], closed: readonly number[]): string {
  const m = merged.map((n) => `#${n}`).join(', ');
  const c = closed.map((n) => `#${n}`).join(', ');
  if (m && c) return `(merged in ${m}; closed ${c})`;
  return m ? `(merged in ${m})` : `(closed without merge: ${c})`;
}

/** GitHub's pull request objects (`pulls?state=all&head=...`, or one `pulls/<n>`) as facts. */
export function prFactsFrom(body: unknown, keyOf: (title: string, headRef: string) => string | undefined = () => undefined): PrFact[] {
  const list = Array.isArray(body) ? body : body && typeof body === 'object' ? [body] : [];
  const out: PrFact[] = [];
  for (const raw of list as Record<string, unknown>[]) {
    if (!raw || typeof raw !== 'object' || typeof raw.number !== 'number') continue;
    const head = (raw.head ?? {}) as { sha?: unknown; ref?: unknown };
    const merged = raw.merged === true || (typeof raw.merged_at === 'string' && raw.merged_at !== '');
    const state: PrState = merged ? 'merged' : raw.state === 'closed' ? 'closed' : 'open';
    const key = keyOf(typeof raw.title === 'string' ? raw.title : '', typeof head.ref === 'string' ? head.ref : '');
    out.push({ number: raw.number, state, ...(typeof head.sha === 'string' && head.sha ? { headSha: head.sha.toLowerCase() } : {}), ...(key ? { key } : {}) });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------- git, exact shapes

const SHA_RE = /^[0-9a-f]{7,40}$/;
const safePath = (v: string | undefined): v is string => typeof v === 'string' && v.length > 0 && v.length < 1024 && !v.startsWith('-') && !/[\0\r\n]/.test(v);

/** Why a `git` argument list is refused, or `undefined` when it is one of the cleanup's exact shapes. No reset, no checkout, no push; `--force` only to
 * remove a `jobs-review-*` folder (a review's temporary copy). */
export function cleanupGitRefusal(args: readonly string[]): string | undefined {
  const [a, b, c, d] = args;
  const ok =
    (args.length === 2 && a === 'rev-parse' && b === '--git-common-dir') ||
    (args.length === 3 && a === 'worktree' && b === 'list' && c === '--porcelain') ||
    (args.length === 3 && a === 'status' && b === '--porcelain' && c === '-uall') ||
    (args.length === 4 && a === 'rev-parse' && b === '--verify' && c === '--quiet' && /^refs\/(heads|remotes\/origin)\//.test(d ?? '') && plainRef(d)) ||
    (args.length === 4 && a === 'merge-base' && b === '--is-ancestor' && SHA_RE.test(c ?? '') && SHA_RE.test(d ?? '')) ||
    (args.length === 3 && a === 'remote' && b === 'get-url' && c === 'origin') ||
    (args.length === 2 && a === 'symbolic-ref' && b === 'refs/remotes/origin/HEAD') ||
    (args.length === 4 && a === 'config' && b === '--worktree' && c === '--get-all' && d === 'remote.origin.pushurl') ||
    (args.length === 3 && a === 'worktree' && b === 'remove' && safePath(c)) ||
    (args.length === 4 && a === 'worktree' && b === 'remove' && c === '--force' && safePath(d) && basename(d).startsWith(WORKTREE_PREFIX) && !d.includes('..')) ||
    (args.length === 2 && a === 'worktree' && b === 'prune') ||
    (args.length === 3 && a === 'branch' && (b === '-d' || b === '-D') && plainRef(c));
  return ok ? undefined : `'git ${args.slice(0, 2).join(' ')}' is not one of the worktree cleanup's git commands`;
}

// ---------------------------------------------------------------------------------------------------------------- the executor

export interface CleanupCheckout {
  path: string;
  /** `owner/name`, else the folder's name. */
  name: string;
  key?: string;
}

export interface CleanupPorts {
  /** Runs `git` (only `cleanupGitRefusal`'s shapes reach it). */
  runner: CommandRunner;
  storagePath: string;
  /** The person's main checkouts: where chat jobs' and reviews' worktrees are found, and where a recorded branch whose worktree is gone lives. */
  checkouts(): Promise<readonly CleanupCheckout[]>;
  /** Every pull request (any state) whose head is `branch` in the repository behind `remoteUrl`; undefined when GitHub could not be read. */
  prsOfBranch(remoteUrl: string, branch: string): Promise<PrFact[] | undefined>;
  /** One pull request; undefined when GitHub could not be read. */
  pr(remoteUrl: string, number: number): Promise<PrFact | undefined>;
  running(key: string): boolean;
  reviewRunning(): boolean;
  isOpen?(path: string): boolean;
  protectedBranches: readonly string[];
  /** One line in the ticket's Activity. */
  note(key: string, line: string): void;
  /** The run's record forgets a removed worktree folder. */
  forgetRunWorktree?(key: string, path: string): void;
  exists?(path: string): Promise<boolean>;
  /** F1 (B-04): may a review of ANOTHER window still be using this `jobs-review-*` copy? Default: `reviewInUseElsewhere` (owner marker, else age). */
  inUseElsewhere?(path: string): Promise<boolean>;
  trace(line: string): void;
}

/** How long a review copy with no owner marker counts as possibly in use (an older J.O.B.S wrote none). */
export const REVIEW_COPY_FLOOR_MS = 2 * 60 * 60 * 1000;
/** The marker beside a review's worktree folder: the extension host's process id, written by review/integration.ts. */
export const reviewOwnerFile = (path: string): string => `${path}.owner`;

/**
 * F1 (B-04): may another window still be using this review copy? The review writes `<path>.owner` with its process id: alive and not this
 * process = in use; a dead owner = free. No marker (an older copy): in use while the folder is younger than the floor. Anything unreadable = in use.
 */
export async function reviewInUseElsewhere(path: string, now = Date.now(), alive: (pid: number) => boolean = pidAlive): Promise<boolean> {
  try {
    const text = await fsp.readFile(reviewOwnerFile(path), 'utf8').catch(() => undefined);
    if (text !== undefined) {
      const pid = Number(text.trim());
      if (!Number.isInteger(pid) || pid <= 0) return true;
      return pid !== process.pid && alive(pid);
    }
    const st = await fsp.stat(path);
    return now - st.mtimeMs < REVIEW_COPY_FLOOR_MS;
  } catch {
    return true;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export interface CleanupOptions {
  /** Only this ticket (a Merge click). */
  key?: string;
  /** What was already said (a skip is said once, not on every Update). Kept by the caller across passes. */
  said?: Set<string>;
}

export interface CleanupSummary {
  removed: string[];
  kept: string[];
  /** Branches and review worktrees whose pull requests are not done yet. */
  waiting: number;
}

interface WtEntry {
  path: string;
  branch?: string;
}

interface Repo {
  checkout: string;
  list: WtEntry[];
  url?: string;
  base?: string;
}

/** `git worktree list --porcelain`: the main working tree first. */
export function parseWorktreeList(text: string): WtEntry[] {
  const out: WtEntry[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const ls = block.split(/\r?\n/);
    const wt = ls.find((l) => l.startsWith('worktree '));
    if (!wt) continue;
    const br = ls.find((l) => l.startsWith('branch '));
    out.push({ path: wt.slice('worktree '.length).trim(), ...(br ? { branch: br.slice('branch '.length).trim().replace(/^refs\/heads\//, '') } : {}) });
  }
  return out;
}

const KEY_IN_BRANCH_RE = /(?:^|[/_.-])([A-Za-z][A-Za-z0-9_]*-\d+)(?=$|[/_.-])/;
const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const firstLine = (s: string): string => s.trim().split(/\r?\n/).find((l) => l.trim()) ?? '';

const defaultExists = async (p: string): Promise<boolean> => {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
};

class Cleaner {
  private readonly repos = new Map<string, Promise<Repo | undefined>>();
  private readonly summary: CleanupSummary = { removed: [], kept: [], waiting: 0 };
  private readonly said: Set<string>;
  private readonly exists: (p: string) => Promise<boolean>;
  /** Paths the SetupState records cover (a chat-job sweep does not take them twice). */
  private readonly recorded: string[] = [];
  private checkoutList: readonly CleanupCheckout[] | undefined;

  constructor(
    private readonly p: CleanupPorts,
    private readonly only: string | undefined,
    said: Set<string> | undefined,
  ) {
    this.said = said ?? new Set<string>();
    this.exists = p.exists ?? defaultExists;
  }

  /** F1 (B-03): every git write of the cleanup takes the repository lock the pipeline and the review use (one `.git`, one writer at a time). Leaf calls: never nested. */
  private locked<T>(repo: { checkout: string }, task: () => Promise<T>): Promise<T> {
    return withRepoLock(repo.checkout, task);
  }

  private async git(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const why = cleanupGitRefusal(args);
    if (why) throw new Error(`refused: ${why}`);
    const r = await this.p.runner.run('git', args, { cwd });
    return { code: r.code, stdout: r.stdout, stderr: r.stderr };
  }

  private async refSha(cwd: string, ref: string): Promise<string | undefined> {
    if (!plainRef(ref)) return undefined;
    const r = await this.git(cwd, ['rev-parse', '--verify', '--quiet', ref]);
    const sha = r.stdout.trim().toLowerCase();
    return r.code === 0 && SHA_RE.test(sha) ? sha : undefined;
  }

  private async dirty(path: string): Promise<string[] | undefined> {
    const r = await this.git(path, ['status', '--porcelain', '-uall']).catch(() => undefined);
    if (!r || r.code !== 0) return undefined;
    return r.stdout.split(/\r?\n/).filter((l) => l.trim()).map((l) => l.slice(3).trim());
  }

  private async checkouts(): Promise<readonly CleanupCheckout[]> {
    this.checkoutList ??= await this.p.checkouts().catch((err: unknown) => {
      this.p.trace(`[jobs-cleanup] the checkouts could not be listed (${text(err)})`);
      return [] as CleanupCheckout[];
    });
    return this.checkoutList;
  }

  private repo(checkout: string): Promise<Repo | undefined> {
    const k = resolve(checkout);
    let r = this.repos.get(k);
    if (!r) {
      r = (async (): Promise<Repo | undefined> => {
        const listed = await this.git(checkout, ['worktree', 'list', '--porcelain']).catch(() => undefined);
        if (!listed || listed.code !== 0) return undefined;
        const list = parseWorktreeList(listed.stdout);
        if (!list.length) return undefined;
        const url = await this.git(checkout, ['remote', 'get-url', 'origin']).catch(() => undefined);
        const head = await this.git(checkout, ['symbolic-ref', 'refs/remotes/origin/HEAD']).catch(() => undefined);
        const base = head && head.code === 0 ? head.stdout.trim().replace(/^refs\/remotes\/origin\//, '') : '';
        return { checkout: list[0]!.path, list, ...(url && url.code === 0 && url.stdout.trim() ? { url: url.stdout.trim() } : {}), ...(base ? { base } : {}) };
      })();
      this.repos.set(k, r);
    }
    return r;
  }

  /** The main checkout a recorded slot belongs to: from the worktree itself, else the checkout of that name, else the default `<repo>-worktrees` layout. */
  private async checkoutFor(slot: string, wt: string | undefined): Promise<string | undefined> {
    if (wt && (await this.exists(wt))) {
      const r = await this.git(wt, ['rev-parse', '--git-common-dir']).catch(() => undefined);
      const dir = r && r.code === 0 ? r.stdout.trim() : '';
      if (dir) return dirname(resolve(wt, dir));
    }
    const s = slot.trim().toLowerCase();
    const named = (await this.checkouts()).find((c) => c.name.toLowerCase() === s || c.key === s || basename(c.path).toLowerCase() === s || c.name.toLowerCase().endsWith(`/${s}`));
    if (named) return named.path;
    if (wt) {
      const parent = dirname(resolve(wt));
      if (basename(parent).endsWith('-worktrees')) {
        const guess = resolve(dirname(parent), basename(parent).slice(0, -'-worktrees'.length));
        if (await this.exists(guess)) return guess;
      }
    }
    return undefined;
  }

  private once(id: string, why: string, key: string | undefined, line: string): void {
    this.summary.kept.push(line);
    const k = `${id}|${why}`;
    if (this.said.has(k)) return;
    this.said.add(k);
    this.p.trace(`[jobs-cleanup] ${line}`);
    if (key) this.p.note(key, line);
  }

  async run(): Promise<CleanupSummary> {
    await this.recordedBranches().catch((err: unknown) => this.p.trace(`[jobs-cleanup] the recorded worktrees could not be read (${text(err)})`));
    await this.sweep().catch((err: unknown) => this.p.trace(`[jobs-cleanup] the checkouts' worktrees could not be read (${text(err)})`));
    return this.summary;
  }

  // ---- what the pipeline recorded (SetupState: per ticket, per repo slot)

  private async recordedBranches(): Promise<void> {
    const keys = await SetupState.keys(this.p.storagePath);
    for (const key of keys) {
      const state = new SetupState(this.p.storagePath, key);
      const s = await state.readAll();
      for (const wt of Object.values(s.worktrees)) this.recorded.push(wt);
      if (this.only && key !== this.only) continue;
      for (const slot of [...new Set([...Object.keys(s.branches), ...Object.keys(s.worktrees)])]) {
        try {
          await this.recordedSlot(key, state, slot, s.branches[slot], s.worktrees[slot]);
        } catch (err) {
          this.p.trace(`[jobs-cleanup] ${key} (${slot}): ${text(err)}`);
        }
      }
    }
  }

  private async recordedSlot(key: string, state: SetupState, slot: string, recordedBranch: string | undefined, wt: string | undefined): Promise<void> {
    const checkout = await this.checkoutFor(slot, wt);
    if (!checkout) return void this.p.trace(`[jobs-cleanup] ${key}: the checkout of ${slot} was not found; its worktree and branch are left as they are`);
    const repo = await this.repo(checkout);
    if (!repo) return void this.p.trace(`[jobs-cleanup] ${key}: ${checkout} could not be read as a git checkout`);
    const entry = wt ? repo.list.find((e) => samePathIn(e.path, wt)) : undefined;
    const branch = recordedBranch ?? entry?.branch;
    if (!branch) return;
    await this.branchCandidate({ id: `${repo.checkout}|${branch}`, key, repo, branch, ...(wt ? { wt } : {}), forget: (what) => state.drop(slot, what) });
  }

  // ---- what the checkouts hold: chat jobs' guarded worktrees and reviews' left-over checkouts

  private async sweep(): Promise<void> {
    const seen = new Set<string>();
    for (const c of await this.checkouts()) {
      const repo = await this.repo(c.path);
      if (!repo || seen.has(resolve(repo.checkout))) continue;
      seen.add(resolve(repo.checkout));
      for (const e of repo.list.slice(1)) {
        try {
          if (basename(e.path).startsWith(WORKTREE_PREFIX)) await this.reviewCandidate(repo, e);
          else if (e.branch && !this.recorded.some((p) => samePathIn(p, e.path))) await this.chatCandidate(repo, e as Required<WtEntry>);
        } catch (err) {
          this.p.trace(`[jobs-cleanup] ${e.path}: ${text(err)}`);
        }
      }
    }
  }

  private async chatCandidate(repo: Repo, e: Required<WtEntry>): Promise<void> {
    if (!(await this.exists(e.path))) return;
    const guard = await this.git(e.path, ['config', '--worktree', '--get-all', 'remote.origin.pushurl']).catch(() => undefined);
    if (!guard || guard.code !== 0 || !guard.stdout.split(/\r?\n/).includes(DISABLED_PUSH_URL)) return; // not a chat job's: J.O.B.S did not guard it
    const key = KEY_IN_BRANCH_RE.exec(e.branch)?.[1]?.toUpperCase();
    if (this.only && key !== this.only) return;
    await this.branchCandidate({ id: `${repo.checkout}|${e.branch}`, ...(key ? { key } : {}), repo, branch: e.branch, wt: e.path });
  }

  private async reviewCandidate(repo: Repo, e: WtEntry): Promise<void> {
    const n = Number(/-(\d+)-[0-9a-f]{7}-[A-Za-z0-9]+$/.exec(basename(e.path))?.[1]);
    if (!Number.isInteger(n) || n <= 0 || !repo.url) return;
    const pr = await this.p.pr(repo.url, n).catch(() => undefined);
    if (this.only && pr?.key !== this.only) return;
    const exists = await this.exists(e.path);
    const inUseElsewhere = exists && pr?.state !== 'open' && pr ? await (this.p.inUseElsewhere ?? reviewInUseElsewhere)(e.path).catch(() => true) : false;
    const plan = planReview({ path: e.path, exists, pr, reviewRunning: this.p.reviewRunning(), inUseElsewhere });
    const id = `${repo.checkout}|${e.path}`;
    const key = pr?.key;
    if (plan.act === 'wait') {
      this.summary.waiting++;
      return;
    }
    if (plan.act === 'skip') return this.once(id, plan.why, key, `Kept the review worktree ${e.path}: ${plan.why}`);
    const how = pr ? `(#${pr.number} ${pr.state === 'merged' ? 'merged' : 'closed'})` : '';
    if (plan.act === 'remove') {
      // Forced, like the review's own cleanup: a review's copy holds only the pull request's head and its checks' output.
      const gone = await this.locked(repo, () => this.git(repo.checkout, ['worktree', 'remove', '--force', plan.path]));
      if (gone.code !== 0) return this.once(id, 'git refused', key, `Kept the review worktree ${e.path}: git would not remove it (${firstLine(gone.stderr || gone.stdout)})`);
      this.repos.clear();
    }
    await this.locked(repo, () => this.git(repo.checkout, ['worktree', 'prune'])).catch(() => undefined);
    await fsp.rm(reviewOwnerFile(e.path), { force: true }).catch(() => undefined);
    const line = plan.act === 'remove' ? `Removed the review worktree ${e.path} ${how}` : `Pruned the review worktree ${e.path}, whose folder was already gone ${how}`;
    this.summary.removed.push(line);
    this.p.trace(`[jobs-cleanup] ${line}`);
    if (key) this.p.note(key, line);
  }

  // ---- one branch: facts, plan, act

  private async branchCandidate(c: { id: string; key?: string; repo: Repo; branch: string; wt?: string; forget?: (what: { branch?: boolean; worktree?: boolean }) => Promise<void> }): Promise<void> {
    const { repo, branch } = c;
    if (!plainRef(branch)) return;
    const prs = repo.url ? await this.p.prsOfBranch(repo.url, branch).catch(() => undefined) : undefined;
    const waiting = prsWait(prs, branch);
    if (waiting) {
      this.summary.waiting++;
      return;
    }
    const entry = c.wt ? repo.list.find((e) => samePathIn(e.path, c.wt!)) : undefined;
    const exists = c.wt ? await this.exists(c.wt) : false;
    const main = !!c.wt && samePathIn(c.wt, repo.list[0]!.path);
    const localHead = await this.refSha(repo.checkout, `refs/heads/${branch}`);
    const remoteHead = await this.refSha(repo.checkout, `refs/remotes/origin/${branch}`);
    let onRemote = !!localHead && !!remoteHead && localHead === remoteHead;
    if (localHead && remoteHead && !onRemote) onRemote = (await this.git(repo.checkout, ['merge-base', '--is-ancestor', localHead, remoteHead])).code === 0;
    const inHeadOf = async (state: PrState): Promise<boolean> => {
      if (!localHead) return false;
      for (const h of new Set((prs ?? []).filter((x) => x.state === state && x.headSha && SHA_RE.test(x.headSha)).map((x) => x.headSha!))) {
        if (h === localHead || (await this.git(repo.checkout, ['merge-base', '--is-ancestor', localHead, h])).code === 0) return true;
      }
      return false;
    };
    const anyMerged = (prs ?? []).some((x) => x.state === 'merged');
    const inMergedHead = !onRemote && (await inHeadOf('merged'));
    const inClosedHead = onRemote && !anyMerged && (await inHeadOf('closed'));
    const holder = repo.list.find((e) => e.branch === branch && !(c.wt && samePathIn(e.path, c.wt)));
    const rule = branch === repo.base ? 'the default branch' : protectedBy(branch, this.p.protectedBranches);
    const facts: BranchFacts = {
      branch,
      ...(c.wt
        ? {
            worktree: {
              path: c.wt,
              exists,
              registered: !!entry,
              main,
              ...(entry?.branch ? { onBranch: entry.branch } : {}),
              ...(entry && exists && !main ? { dirty: await this.dirty(c.wt) } : {}),
              ...(this.p.isOpen?.(c.wt) ? { open: true } : {}),
            },
          }
        : {}),
      ...(localHead ? { localHead } : {}),
      ...(remoteHead ? { remoteHead } : {}),
      onRemote,
      ...(inMergedHead ? { inMergedHead } : {}),
      ...(inClosedHead ? { inClosedHead } : {}),
      ...(holder ? { checkedOutAt: holder.path } : {}),
      ...(rule ? { protectedBy: rule } : {}),
      prs,
      running: !!c.key && this.p.running(c.key),
    };
    const plan = planBranch(facts);
    const what = `${c.wt && (exists || entry) ? `the worktree ${c.wt} and ` : ''}the local branch ${branch}`;
    if (plan.act === 'wait') {
      this.summary.waiting++;
      return;
    }
    if (plan.act === 'skip') return this.once(c.id, plan.why, c.key, `Kept ${what}: ${plan.why}`);
    if (plan.act === 'forget') {
      await c.forget?.({ branch: true, worktree: true });
      if (c.key && c.wt) this.p.forgetRunWorktree?.(c.key, c.wt);
      this.p.trace(`[jobs-cleanup] ${c.key ?? branch}: the worktree and the local branch ${branch} were already gone; the record is forgotten`);
      return;
    }
    const phrase = prsPhrase(plan.merged, plan.closed);
    if (plan.worktree) {
      const gone = await this.locked(repo, () => this.git(repo.checkout, ['worktree', 'remove', plan.worktree!]));
      if (gone.code !== 0) return this.once(c.id, 'git refused the worktree', c.key, `Kept ${what}: git would not remove the worktree (${firstLine(gone.stderr || gone.stdout)})`);
    }
    this.repos.clear(); // what git lists changed: the next candidate reads it again
    await this.locked(repo, () => this.git(repo.checkout, ['worktree', 'prune'])).catch(() => undefined);
    let branchGone = !plan.branch;
    let keptBranch = '';
    if (plan.branch) {
      const d = await this.locked(repo, () => this.git(repo.checkout, ['branch', '-d', plan.branch!]));
      if (d.code === 0) branchGone = true;
      else if (plan.squashVerified) {
        // GitHub merged exactly this head (a squash or rebase merge), so `-d` cannot see it in any branch: the verified case, and the only one, for `-D`.
        // Proven for the head read above; a commit made since is work no pull request has, so the head is read again right before.
        const D = await this.locked(repo, async () => {
          const head = await this.git(repo.checkout, ['rev-parse', '--verify', '--quiet', `refs/heads/${plan.branch!}`]);
          if (head.code !== 0 || head.stdout.trim() !== facts.localHead) return { code: 1, stdout: '', stderr: 'it has a new commit since its pull request was checked' };
          return this.git(repo.checkout, ['branch', '-D', plan.branch!]);
        });
        if (D.code === 0) branchGone = true;
        else keptBranch = firstLine(D.stderr || D.stdout);
      } else keptBranch = firstLine(d.stderr || d.stdout);
    }
    const wtGone = !!c.wt;
    await c.forget?.({ worktree: wtGone, branch: branchGone });
    if (c.key && c.wt) this.p.forgetRunWorktree?.(c.key, c.wt);
    const parts: string[] = [];
    if (plan.worktree) parts.push(`the worktree ${plan.worktree}`);
    if (plan.branch && branchGone) parts.push(`the local branch ${plan.branch}`);
    if (parts.length) {
      const line = `Removed ${parts.join(' and ')} ${phrase}`;
      this.summary.removed.push(line);
      this.p.trace(`[jobs-cleanup] ${line}`);
      if (c.key) this.p.note(c.key, line);
    }
    if (keptBranch) this.once(c.id, 'git refused the branch', c.key, `Kept the local branch ${branch}: git would not delete it (${keptBranch})`);
  }
}

/** One cleanup pass. Sequential; never throws. */
export async function cleanupMerged(p: CleanupPorts, opts: CleanupOptions = {}): Promise<CleanupSummary> {
  try {
    return await new Cleaner(p, opts.key?.trim().toUpperCase() || undefined, opts.said).run();
  } catch (err) {
    p.trace(`[jobs-cleanup] the cleanup stopped: ${text(err)}`);
    return { removed: [], kept: [], waiting: 0 };
  }
}

/** The summary in one sentence, for the manual command. */
export function summaryText(s: CleanupSummary): string {
  const removed = s.removed.length ? `Removed ${s.removed.length}: ${s.removed.map((l) => l.replace(/^Removed /, '').replace(/^Pruned /, 'pruned ')).join('; ')}.` : 'Nothing to remove.';
  const kept = s.kept.length ? ` Kept ${s.kept.length}: ${s.kept.map((l) => l.replace(/^Kept /, '')).join('; ')}.` : '';
  const waiting = s.waiting ? ` ${s.waiting} still wait${s.waiting === 1 ? 's' : ''} on an open (or unread) pull request.` : '';
  return `${removed}${kept}${waiting}`;
}
