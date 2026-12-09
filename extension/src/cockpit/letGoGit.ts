//

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { namesTicket } from '../devagent/pipeline/takeover.js';

export interface GitRunner {
  run(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> }): Promise<{ code: number; stdout: string; stderr: string }>;
}

const lines = (t: string): string[] => t.split('\n').map((l) => l.trim()).filter(Boolean);
const name = (dir: string): string => dir.split(/[\\/]/).filter(Boolean).pop() ?? dir;

async function baseOf(git: GitRunner, dir: string): Promise<string | undefined> {
  const head = await git.run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: dir });
  if (head.code === 0 && head.stdout.trim()) return head.stdout.trim();
  for (const b of ['origin/main', 'origin/master', 'main', 'master']) {
    if ((await git.run('git', ['rev-parse', '--verify', '--quiet', b], { cwd: dir })).code === 0) return b;
  }
  return undefined;
}

/** Branch -> worktree path, from `git worktree list --porcelain` (the checkout itself left out). */
function worktreesOf(porcelain: string, dir: string): Map<string, string> {
  const out = new Map<string, string>();
  let path: string | undefined;
  for (const l of porcelain.split('\n')) {
    if (l.startsWith('worktree ')) path = l.slice('worktree '.length).trim();
    else if (l.startsWith('branch refs/heads/') && path && path !== dir) out.set(l.slice('branch refs/heads/'.length).trim(), path);
  }
  return out;
}

export async function tidyTicketGit(git: GitRunner, key: string, checkouts: readonly string[]): Promise<{ removed: string[]; kept: string[] }> {
  const removed: string[] = [];
  const kept: string[] = [];
  for (const dir of checkouts) {
    const heads = await git.run('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: dir });
    if (heads.code !== 0) continue;
    const mine = lines(heads.stdout).filter((b) => namesTicket(b, key));
    if (!mine.length) continue;
    const repo = name(dir);
    const base = await baseOf(git, dir);
    const current = (await git.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })).stdout.trim();
    const wts = worktreesOf((await git.run('git', ['worktree', 'list', '--porcelain'], { cwd: dir })).stdout, dir);
    for (const branch of mine) {
      const where = `${branch} in ${repo}`;
      if (branch === current) {
        kept.push(`${where} (your folder is on it: switch it to another branch, then delete it)`);
        continue;
      }
      if (!base) {
        kept.push(`${where} (no default branch to compare it with)`);
        continue;
      }
      const ahead = await git.run('git', ['rev-list', '--count', `${base}..${branch}`], { cwd: dir });
      const n = Number(ahead.stdout.trim());
      if (ahead.code !== 0 || !Number.isInteger(n)) {
        kept.push(`${where} (its commits could not be counted)`);
        continue;
      }
      if (n > 0) {
        kept.push(`${where} (${n} commit${n === 1 ? '' : 's'} of its own)`);
        continue;
      }
      const remote = await git.run('git', ['ls-remote', '--heads', 'origin', branch], { cwd: dir });
      if (remote.code !== 0) {
        kept.push(`${where} (origin could not be asked whether it was pushed)`);
        continue;
      }
      if (remote.stdout.trim()) {
        kept.push(`${where} (it is on origin)`);
        continue;
      }
      const wt = wts.get(branch);
      if (wt) {
        const dirty = await git.run('git', ['status', '--porcelain'], { cwd: wt });
        if (dirty.code !== 0 || dirty.stdout.trim()) {
          kept.push(`${where} and its worktree ${wt} (${dirty.code !== 0 ? 'its state could not be read' : 'uncommitted changes'})`);
          continue;
        }
        const gone = await git.run('git', ['worktree', 'remove', wt], { cwd: dir });
        if (gone.code !== 0) {
          kept.push(`${where} and its worktree ${wt} (git refused: ${gone.stderr.trim().slice(0, 160)})`);
          continue;
        }
        removed.push(`the worktree ${wt}`);
      }
      const del = await git.run('git', ['branch', '-d', branch], { cwd: dir });
      if (del.code !== 0) kept.push(`${where} (git refused to delete it: ${del.stderr.trim().slice(0, 160)})`);
      else removed.push(`the branch ${where} (no commits of its own)`);
    }
  }
  return { removed, kept };
}

/** One thing Revert discards (a worktree with its uncommitted files, a local branch with its local commits), or keeps, in words. */
export interface DiscardPlan {
  /** What will be discarded, for the confirmation. */
  discard: string[];
  /** What is left alone, and why. */
  kept: string[];
  /** Discards it. Never throws: a step git refuses is kept and said. */
  apply(): Promise<{ removed: string[]; kept: string[] }>;
}

/**
 */
export async function discardTicketGit(git: GitRunner, key: string, checkouts: readonly string[]): Promise<DiscardPlan> {
  const discard: string[] = [];
  const kept: string[] = [];
  const steps: { dir: string; branch: string; wt?: string; what: string }[] = [];
  for (const dir of checkouts) {
    const heads = await git.run('git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: dir });
    if (heads.code !== 0) continue;
    const mine = lines(heads.stdout).filter((b) => namesTicket(b, key));
    if (!mine.length) continue;
    const repo = name(dir);
    const base = await baseOf(git, dir);
    const current = (await git.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir })).stdout.trim();
    const wts = worktreesOf((await git.run('git', ['worktree', 'list', '--porcelain'], { cwd: dir })).stdout, dir);
    for (const branch of mine) {
      const where = `${branch} in ${repo}`;
      if (branch === current) {
        kept.push(`${where} (your folder is on it: switch it to another branch first)`);
        continue;
      }
      const remote = await git.run('git', ['ls-remote', '--heads', 'origin', branch], { cwd: dir });
      if (remote.code === 0 && remote.stdout.trim()) {
        kept.push(`${where} (it is on origin: delete it there if it should go; while it exists, Start continues from it)`);
        continue;
      }
      const ahead = base ? Number((await git.run('git', ['rev-list', '--count', `${base}..${branch}`], { cwd: dir })).stdout.trim()) : NaN;
      const wt = wts.get(branch);
      const dirty = wt ? lines((await git.run('git', ['status', '--porcelain'], { cwd: wt })).stdout).length : 0;
      const parts = [
        wt ? `the worktree ${wt}${dirty ? ` with ${dirty} uncommitted file${dirty === 1 ? '' : 's'}` : ''}` : '',
        `the branch ${where}${Number.isInteger(ahead) && ahead > 0 ? ` with ${ahead} local commit${ahead === 1 ? '' : 's'}` : ''}`,
      ].filter(Boolean);
      discard.push(parts.join(' and '));
      steps.push({ dir, branch, ...(wt ? { wt } : {}), what: where });
    }
  }
  return {
    discard,
    kept,
    apply: async () => {
      const removed: string[] = [];
      const left: string[] = [...kept];
      for (const s of steps) {
        if (s.wt) {
          const gone = await git.run('git', ['worktree', 'remove', '--force', s.wt], { cwd: s.dir });
          if (gone.code !== 0) {
            left.push(`${s.what} and its worktree ${s.wt} (git refused: ${gone.stderr.trim().slice(0, 160)})`);
            continue;
          }
          removed.push(`the worktree ${s.wt}`);
        }
        const del = await git.run('git', ['branch', '-D', s.branch], { cwd: s.dir });
        if (del.code !== 0) left.push(`${s.what} (git refused to delete it: ${del.stderr.trim().slice(0, 160)})`);
        else removed.push(`the branch ${s.what}`);
      }
      return { removed, kept: left };
    },
  };
}

/**
 */
export async function resetWorktree(git: GitRunner, wt: string): Promise<{ ok: boolean; said: string }> {
  const branch = (await git.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: wt })).stdout.trim();
  if (!branch || branch === 'HEAD') return { ok: false, said: `${wt} is not on a branch; it was left as it is` };
  let target: string | undefined;
  if ((await git.run('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], { cwd: wt })).code === 0) target = `origin/${branch}`;
  else {
    const base = await baseOf(git, wt);
    const mb = base ? await git.run('git', ['merge-base', 'HEAD', base], { cwd: wt }) : undefined;
    target = mb?.code === 0 ? mb.stdout.trim() : undefined;
  }
  if (!target) return { ok: false, said: `${branch} in ${name(wt)}: J.O.B.S could not tell where it started, so it was left as it is` };
  const backup = await backupWorktree(git, wt, branch, target);
  if (!backup.ok) return { ok: false, said: `${branch} in ${name(wt)}: ${backup.said}; nothing was reset` };
  const reset = await git.run('git', ['reset', '--hard', target], { cwd: wt });
  if (reset.code !== 0) return { ok: false, said: `${branch} in ${name(wt)}: git refused the reset (${reset.stderr.trim().slice(0, 160)})${backup.said ? `; ${backup.said}` : ''}` };
  await git.run('git', ['clean', '-fd'], { cwd: wt });
  return { ok: true, said: `${branch} in ${name(wt)} is back to ${target.startsWith('origin/') ? target : 'where it left the default branch'}${backup.said ? `; ${backup.said}` : ''}` };
}

/** The newest backups of a branch that stay; older ones are pruned. */
const KEEP_BACKUPS = 20;
let backupSeq = 0;
/** `git stash create` and `commit-tree` need an identity; the person's own may be unset in a worktree. */
const BACKUP_IDENT = { GIT_AUTHOR_NAME: 'J.O.B.S', GIT_AUTHOR_EMAIL: 'jobs@localhost', GIT_COMMITTER_NAME: 'J.O.B.S', GIT_COMMITTER_EMAIL: 'jobs@localhost' };

/**
 * Nothing is reset away without a copy. The uncommitted and
 * untracked files become one stash-shaped commit and the local commits are kept as they are, both under `refs/jobs-backup/<branch>/<time>` (never on the
 * stash list, which every worktree of the repository shares), and the sentence says how to bring them back. A copy that cannot be made stops the reset.
 *
 * FAILS CLOSED. If a command that detects what there is to lose (`git status`, `rev-list`, `rev-parse`) fails, no reset runs. The stash
 * commit is built with `git stash create` (which never touches the stash list) plus the untracked files as the stash's third parent, then `update-ref`;
 * `git stash push` is never used, so `refs/stash` is never read or written. Names are unique (time to the millisecond plus a counter; a name already
 * taken is skipped). Only the newest 20 backups of a branch stay; the one just made is never pruned.
 */
async function backupWorktree(git: GitRunner, wt: string, branch: string, target: string): Promise<{ ok: boolean; said: string }> {
  const o = { cwd: wt, env: BACKUP_IDENT };
  const status = await git.run('git', ['status', '--porcelain', '--untracked-files=all'], o);
  if (status.code !== 0) return { ok: false, said: 'git status failed, so it cannot be told whether files would be lost' };
  const rev = await git.run('git', ['rev-list', '--count', `${target}..HEAD`], o);
  const ahead = rev.stdout.trim();
  if (rev.code !== 0 || !/^\d+$/.test(ahead)) return { ok: false, said: 'its local commits could not be counted, so it cannot be told whether commits would be lost' };
  const dirty = status.stdout.trim() !== '';
  if (!dirty && ahead === '0') return { ok: true, said: '' };
  const headRes = await git.run('git', ['rev-parse', 'HEAD'], o);
  const head = headRes.stdout.trim();
  if (headRes.code !== 0 || !head) return { ok: false, said: 'HEAD could not be read, so nothing could be backed up' };
  const safe = branch.replace(/[^\w./-]/g, '-');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.(\d{3})Z$/, '$1');
  let id = '';
  for (let tries = 0; tries < 1000; tries++) {
    id = `${stamp}-${String(++backupSeq % 100000).padStart(5, '0')}`;
    const taken = await git.run('git', ['for-each-ref', '--format=%(refname)', `refs/jobs-backup/${safe}/${id}-files`, `refs/jobs-backup/${safe}/${id}-commits`], o);
    if (taken.code === 0 && !taken.stdout.trim()) break;
    if (taken.code !== 0) return { ok: false, said: 'the backup names could not be checked' };
  }
  const base = `refs/jobs-backup/${safe}/${id}`;
  const kept: string[] = [];
  if (ahead !== '0') {
    if ((await git.run('git', ['update-ref', `${base}-commits`, head], o)).code !== 0) return { ok: false, said: 'its local commits could not be backed up' };
    kept.push(`${ahead} local commit(s) at ${base}-commits (git reset --hard ${base}-commits)`);
  }
  if (dirty) {
    const made = await stashCommit(git, wt, branch, stamp, head);
    if (!made || (await git.run('git', ['update-ref', `${base}-files`, made], o)).code !== 0) return { ok: false, said: 'its uncommitted files could not be backed up' };
    kept.push(`the uncommitted files at ${base}-files (git stash apply ${base}-files)`);
  }
  const pruned = await pruneBackups(git, wt, safe, id);
  return { ok: true, said: `backed up first: ${kept.join('; ')}${pruned ? `; ${pruned} older backup(s) of this branch pruned (the newest ${KEEP_BACKUPS} stay)` : ''}` };
}

/** A stash-shaped commit (parents: HEAD, the index, the untracked files) of the worktree as it is, built without touching the worktree or the stash list; undefined when it cannot be. */
async function stashCommit(git: GitRunner, wt: string, branch: string, stamp: string, head: string): Promise<string | undefined> {
  const o = { cwd: wt, env: BACKUP_IDENT };
  const msg = `J.O.B.S backup of ${branch} before going back (${stamp})`;
  const created = await git.run('git', ['stash', 'create', msg], o);
  if (created.code !== 0) return undefined;
  const w = created.stdout.trim();
  const listed = await git.run('git', ['ls-files', '--others', '--exclude-standard', '-z'], o);
  if (listed.code !== 0) return undefined;
  const files = listed.stdout.split('\0').filter(Boolean);
  if (!w && files.length === 0) return undefined;
  if (files.length === 0) return w;
  // The untracked files are a commit of their own (the third parent of a stash made with --include-untracked): a throwaway index holds only them.
  const dir = await mkdtemp(join(tmpdir(), 'jobs-backup-'));
  try {
    const env = { ...BACKUP_IDENT, GIT_INDEX_FILE: join(dir, 'index') };
    for (let i = 0; i < files.length; i += 200) {
      if ((await git.run('git', ['update-index', '--add', '--', ...files.slice(i, i + 200)], { cwd: wt, env })).code !== 0) return undefined;
    }
    const tree = await git.run('git', ['write-tree'], { cwd: wt, env });
    if (tree.code !== 0 || !tree.stdout.trim()) return undefined;
    const u = await git.run('git', ['commit-tree', tree.stdout.trim(), '-m', `untracked files on ${branch}: ${stamp}`], { cwd: wt, env });
    if (u.code !== 0 || !u.stdout.trim()) return undefined;
    const headTree = (await git.run('git', ['rev-parse', `${head}^{tree}`], o)).stdout.trim();
    const treeW = w ? (await git.run('git', ['rev-parse', `${w}^{tree}`], o)).stdout.trim() : headTree;
    // With nothing tracked changed, the index of the stash is HEAD's own tree.
    const idx = w ? (await git.run('git', ['rev-parse', `${w}^2`], o)).stdout.trim() : (await git.run('git', ['commit-tree', headTree, '-p', head, '-m', `index on ${branch}: ${stamp}`], o)).stdout.trim();
    if (!headTree || !treeW || !idx) return undefined;
    const merged = await git.run('git', ['commit-tree', treeW, '-p', head, '-p', idx, '-p', u.stdout.trim(), '-m', msg], o);
    return merged.code === 0 && merged.stdout.trim() ? merged.stdout.trim() : undefined;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Keeps the newest KEEP_BACKUPS backups (a `-files` and a `-commits` ref share an id) of a branch; returns how many ids it removed. Never removes `justMade`. A failure here never fails the backup. */
async function pruneBackups(git: GitRunner, wt: string, safe: string, justMade: string): Promise<number> {
  const prefix = `refs/jobs-backup/${safe}/`;
  const listed = await git.run('git', ['for-each-ref', '--format=%(refname)', prefix], { cwd: wt });
  if (listed.code !== 0) return 0;
  const byId = new Map<string, string[]>();
  for (const ref of listed.stdout.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const m = /^([^/]+)-(?:files|commits)$/.exec(ref.slice(prefix.length));
    if (!ref.startsWith(prefix) || !m) continue;
    byId.set(m[1]!, [...(byId.get(m[1]!) ?? []), ref]);
  }
  const ids = [...byId.keys()].sort();
  let removed = 0;
  for (const id of ids.slice(0, Math.max(0, ids.length - KEEP_BACKUPS))) {
    if (id === justMade) continue;
    let all = true;
    for (const ref of byId.get(id)!) if ((await git.run('git', ['update-ref', '-d', ref], { cwd: wt })).code !== 0) all = false;
    if (all) removed++;
  }
  return removed;
}
