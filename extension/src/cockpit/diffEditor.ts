// a changed file opens in VS Code's own diff editor (the version before the change on the left, the change on the right), and "Open the full diff" opens
// every file of the change in the multi-file changes editor. When the branch is checked out here (the run's worktree, a chat job's), the right side is
// the real file in it (editable, as before a commit); otherwise both sides are read from GitHub at the merge base and at the pull request's head.
// a branch with no worktree here gets one first (fetched from origin, a linked worktree of the local clone, push-guarded like a chat job's, so the
// merged-worktree cleanup removes it once its pull request is merged); GitHub is read only when that cannot be done.
// Never imported by a test.

import { existsSync } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { guardWorktreePush } from '../adhoc/chatWorktree.js';
import { withRepoLock, worktreePathFor } from '../devagent/pipeline/worktree.js';
import { parseRepoRef } from '../repoRef.js';
import { parseNumstat, type WorktreeFile } from './diffFiles.js';
import type { CommandRunner } from '../wizard/ports.js';

export const BASE_SCHEME = 'jobs-base';

/** What a `jobs-base:` document is: a file at a git ref in a local checkout, or at a ref on GitHub. */
type Source = { kind: 'git'; cwd: string; ref: string; path: string } | { kind: 'gh'; host: string; repo: string; ref: string; path: string };

export interface DiffEditorPorts {
  runner: CommandRunner;
  /** GitHub's REST API on a host (`get(path)` answers `{ body }`). */
  api(host: string): { get(path: string): Promise<{ body: unknown }> };
  /** The local checkouts to look for the branch in (the run's worktrees first), and for a clone of the repository to add a worktree to. */
  checkouts(): Promise<string[]>;
  /** `jobs.pipeline.worktreeRoot` (where a new worktree goes; absent: `<repo parent>/<repo>-worktrees`). */
  worktreeRoot?(): string | undefined;
}

/** What preparing the change's checkout is doing now, for the cockpit's busy line. */
export type DiffStage = 'looking' | 'fetching' | 'creating' | 'opening';

const uriOf = (s: Source): vscode.Uri => vscode.Uri.from({ scheme: BASE_SCHEME, path: `/${s.path}`, query: JSON.stringify(s) });

/** Registers the `jobs-base:` documents (read only). */
export function registerDiffDocuments(context: vscode.ExtensionContext, ports: DiffEditorPorts): void {
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(BASE_SCHEME, {
      async provideTextDocumentContent(uri) {
        let s: Source;
        try {
          s = JSON.parse(uri.query) as Source;
        } catch {
          return '';
        }
        if (s.kind === 'git') {
          const r = await ports.runner.run('git', ['show', `${s.ref}:${s.path}`], { cwd: s.cwd }).catch(() => undefined);
          return r && r.code === 0 ? r.stdout : '';
        }
        try {
          const b = (await ports.api(s.host).get(`repos/${s.repo}/contents/${s.path.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(s.ref)}`)).body as { content?: string; encoding?: string };
          return b?.content && b.encoding === 'base64' ? Buffer.from(b.content, 'base64').toString('utf8') : '';
        } catch {
          return ''; // a file the change added (no base), or one it deleted (no head)
        }
      },
    }),
  );
}

export interface ChangeTarget {
  /** `host/owner/repo`. */
  repo: string;
  /** The branch the change is on. */
  branch: string;
  /** The pull request's number, when there is one. */
  number?: number;
  /** The head commit on GitHub. */
  headSha?: string;
}

const git = async (ports: DiffEditorPorts, cwd: string, args: string[]): Promise<string | undefined> => {
  const r = await ports.runner.run('git', args, { cwd }).catch(() => undefined);
  return r && r.code === 0 ? r.stdout.trim() : undefined;
};

/** The checkout here that has `branch` checked out (a worktree of any workspace repository). */
async function localCheckout(ports: DiffEditorPorts, branch: string): Promise<string | undefined> {
  for (const dir of await ports.checkouts()) {
    const list = await git(ports, dir, ['worktree', 'list', '--porcelain']);
    if (!list) continue;
    let at: string | undefined;
    for (const line of list.split('\n')) {
      if (line.startsWith('worktree ')) at = line.slice(9).trim();
      else if (line.trim() === `branch refs/heads/${branch}` && at) return at;
    }
  }
  return undefined;
}

/** The main checkout of a local clone of `repo` (`host/owner/name`, or `owner/name`), among the checkouts J.O.B.S knows. */
async function localClone(ports: DiffEditorPorts, repo: string): Promise<string | undefined> {
  const want = parseRepoRef(repo);
  if (!want) return undefined;
  const hostNamed = repo.split('/').length >= 3;
  for (const dir of await ports.checkouts()) {
    const url = await git(ports, dir, ['remote', 'get-url', 'origin']);
    const got = url ? parseRepoRef(url) : undefined;
    if (!got || got.owner.toLowerCase() !== want.owner.toLowerCase() || got.repo.toLowerCase() !== want.repo.toLowerCase()) continue;
    if (hostNamed && got.host !== want.host) continue;
    // A linked worktree shares its clone's git folder: the worktree is added from the main checkout, next to it.
    const common = await git(ports, dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (common && path.basename(common) === '.git') return path.dirname(common);
    if (!common) return dir;
  }
  return undefined;
}

/** One preparation per branch at a time (two clicks on files of the same pull request make one worktree). */
const preparing = new Map<string, Promise<{ path?: string; why?: string }>>();

/**
 * The branch's worktree here, made when there is none: `git fetch origin <branch>`, then `git worktree add` from the local clone (the local branch
 * when it exists, fast-forwarded to origin's; else a new one tracking origin's), then its push is guarded (pushes go through J.O.B.S). Nothing in the
 * person's own checkout changes. `why` says why GitHub is read instead (no clone here, a branch from a fork, a folder already in the way).
 */
export function prepareCheckout(ports: DiffEditorPorts, t: ChangeTarget, stage?: (s: DiffStage) => void): Promise<{ path?: string; why?: string }> {
  const id = `${t.repo.toLowerCase()}#${t.branch}`;
  const running = preparing.get(id);
  if (running) return running;
  const job = (async (): Promise<{ path?: string; why?: string }> => {
    stage?.('looking');
    const here = await localCheckout(ports, t.branch);
    if (here) return { path: here };
    const clone = await localClone(ports, t.repo);
    if (!clone) return { why: `there is no clone of ${t.repo.split('/').slice(-2).join('/')} on this machine` };
    if (!(await git(ports, clone, ['check-ref-format', '--branch', t.branch]))) return { why: `${t.branch} is not a branch name git accepts` };
    return withRepoLock(clone, async () => {
      stage?.('fetching');
      const fetched = await ports.runner.run('git', ['fetch', '--no-tags', 'origin', `+refs/heads/${t.branch}:refs/remotes/origin/${t.branch}`], { cwd: clone }).catch(() => undefined);
      if (!fetched || fetched.code !== 0) return { why: `${t.branch} could not be fetched from origin (a branch of a fork, or no access)` };
      const again = await localCheckout(ports, t.branch);
      if (again) return { path: again };
      const dest = worktreePathFor(clone, t.branch, ports.worktreeRoot?.());
      if (existsSync(dest)) return { why: `${dest} already exists and does not hold ${t.branch}` };
      stage?.('creating');
      const hasLocal = (await git(ports, clone, ['rev-parse', '--verify', '--quiet', `refs/heads/${t.branch}`])) !== undefined;
      const add = await ports.runner.run('git', hasLocal ? ['worktree', 'add', dest, t.branch] : ['worktree', 'add', '--track', '-b', t.branch, dest, `origin/${t.branch}`], { cwd: clone }).catch((err: unknown) => ({ code: 1, stdout: '', stderr: err instanceof Error ? err.message : String(err) }));
      if (add.code !== 0) return { why: `git could not make the worktree (${(add.stderr || add.stdout).trim().split('\n')[0]?.slice(0, 200)})` };
      // A local branch that is behind origin's is brought up to it; one with commits of its own is left as it is (never merged or reset).
      if (hasLocal) await git(ports, dest, ['merge', '--ff-only', `origin/${t.branch}`]);
      await guardWorktreePush(ports.runner, dest);
      return { path: dest };
    });
  })().finally(() => preparing.delete(id));
  preparing.set(id, job);
  return job;
}

/** Where the two sides of each file come from. */
async function sides(ports: DiffEditorPorts, t: ChangeTarget, stage?: (s: DiffStage) => void): Promise<{ left: (p: string) => vscode.Uri; right: (p: string) => vscode.Uri; where: string; why?: string }> {
  const prepared = await prepareCheckout(ports, t, stage);
  stage?.('opening');
  const local = prepared.path;
  if (local) {
    const base = (await git(ports, local, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])) ?? 'origin/main';
    const mb = (await git(ports, local, ['merge-base', 'HEAD', base])) ?? base;
    return { left: (p) => uriOf({ kind: 'git', cwd: local, ref: mb, path: p }), right: (p) => vscode.Uri.file(path.join(local, p)), where: local };
  }
  const [host, ...rest] = t.repo.split('/');
  const repo = rest.join('/');
  const api = ports.api(host!);
  const head = t.headSha ?? t.branch;
  let base = head;
  try {
    const pull = t.number !== undefined ? ((await api.get(`repos/${repo}/pulls/${t.number}`)).body as { base?: { ref?: string } }) : undefined;
    const cmp = (await api.get(`repos/${repo}/compare/${encodeURIComponent(pull?.base?.ref ?? 'HEAD')}...${encodeURIComponent(head)}`)).body as { merge_base_commit?: { sha?: string } };
    base = cmp.merge_base_commit?.sha ?? base;
  } catch {
    // the base stays the head: the diff shows no change rather than a wrong one
  }
  return { left: (p) => uriOf({ kind: 'gh', host: host!, repo, ref: base, path: p }), right: (p) => uriOf({ kind: 'gh', host: host!, repo, ref: head, path: p }), where: `${repo}@${head.slice(0, 8)}`, ...(prepared.why ? { why: prepared.why } : {}) };
}

/** One file of the change in the diff editor, beside the cockpit. Answers where the right side is (a worktree path, or GitHub and why). */
export async function openFileChange(ports: DiffEditorPorts, t: ChangeTarget, file: string, stage?: (s: DiffStage) => void): Promise<{ where: string; why?: string }> {
  const s = await sides(ports, t, stage);
  await vscode.commands.executeCommand('vscode.diff', s.left(file), s.right(file), `${path.basename(file)} (${t.branch})`, { viewColumn: vscode.ViewColumn.Beside, preview: true });
  return { where: s.where, ...(s.why ? { why: s.why } : {}) };
}

/** Every file of the change in the multi-file changes editor. */
export async function openAllChanges(ports: DiffEditorPorts, t: ChangeTarget, files: readonly string[], stage?: (s: DiffStage) => void): Promise<{ where: string; why?: string }> {
  const s = await sides(ports, t, stage);
  const list = files.map((f) => [s.right(f), s.left(f), s.right(f)] as const);
  await vscode.commands.executeCommand('vscode.changes', `${t.number !== undefined ? `#${t.number} ` : ''}${t.branch}`, list);
  return { where: s.where, ...(s.why ? { why: s.why } : {}) };
}

/** The busy line of each stage. */
export function diffStageText(s: DiffStage, t: ChangeTarget): string {
  return s === 'looking' ? `Looking for ${t.branch} on this machine` : s === 'fetching' ? `Fetching ${t.branch} from origin` : s === 'creating' ? `Making a worktree for ${t.branch}` : 'Opening the changes';
}

/** A file of a run's uncommitted (or not yet pushed) change, in the worktree it is in: the merge base on the left, the real file on the right. */
export type { WorktreeFile } from './diffFiles.js';

/**
 * What a run's worktree
 * changed against where its branch left the default branch (committed or not, new files included), the same base the diff editor opens against.
 */
export async function worktreeChangeFiles(ports: DiffEditorPorts, worktree: string): Promise<WorktreeFile[]> {
  const base = (await git(ports, worktree, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])) ?? 'origin/main';
  const mb = (await git(ports, worktree, ['merge-base', 'HEAD', base])) ?? 'HEAD';
  const tracked = parseNumstat((await git(ports, worktree, ['diff', '--numstat', mb])) ?? '');
  const fresh = ((await git(ports, worktree, ['ls-files', '--others', '--exclude-standard'])) ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
  const seen = new Set(tracked.map((f) => f.path));
  const added: WorktreeFile[] = [];
  for (const p of fresh) {
    if (seen.has(p)) continue;
    // `--no-index` exits 1 when the files differ (always, for a new file): its output is read whatever the code
    const n = (await ports.runner.run('git', ['diff', '--no-index', '--numstat', '/dev/null', p], { cwd: worktree }).catch(() => undefined))?.stdout ?? '';
    added.push({ path: p, added: parseNumstat(n)[0]?.added ?? 0, removed: 0 });
  }
  return [...tracked, ...added];
}

export async function openWorktreeChange(ports: DiffEditorPorts, worktree: string, file: string): Promise<void> {
  const base = (await git(ports, worktree, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])) ?? 'origin/main';
  const mb = (await git(ports, worktree, ['merge-base', 'HEAD', base])) ?? 'HEAD';
  await vscode.commands.executeCommand('vscode.diff', uriOf({ kind: 'git', cwd: worktree, ref: mb, path: file }), vscode.Uri.file(path.join(worktree, file)), `${path.basename(file)} (the run's change)`, { viewColumn: vscode.ViewColumn.Beside, preview: true });
}
