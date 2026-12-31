// Code access that never touches the PO's work.
//   - A local checkout exists: `git fetch` (only when the Sync switch lets it, or the person said yes) and a TEMPORARY detached worktree of `origin/<default>`
//     in the system temp folder. Nothing is switched, stashed, pulled or written in the PO's checkout or branches.
//   - No checkout: a BLOBLESS partial clone (`--filter=blob:none`, never shallow: history is the point) of the default branch into the system temp folder.
//   - Both go away after the run. Removal is guarded: the resolved path must be under the run's temp root, a junction or symlink is unlinked and never
//     followed, and a worktree is removed with no `--force` (a worktree that is not ours is never touched).
//   - Which repo(s): Dev's deduction (`devagent/pipeline/repoDeduce.ts`); unknown -> ONE business question with the known repos as options, remembered per project.
// No `vscode` import.

import { promises as fsp, realpathSync } from 'node:fs';
import * as os from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { CommandRunner } from '../../wizard/ports.js';
import { deduceRepos, repoPart, type Checkout } from '../../devagent/pipeline/repoDeduce.js';
import { ReadGit, ResearchRunner } from './gitRead.js';

/** A repository J.O.B.S knows for a project (its configuration). */
export interface KnownRepo {
  /** `shop-web`, or `owner/shop-web`. */
  name: string;
  /** A local checkout of it, when the person has one. */
  checkout?: string;
  /** Where to clone it from when there is no checkout. */
  remote?: string;
  defaultBranch?: string;
  /** `[host/]owner/name` for `gh --repo`. */
  ghName?: string;
}

export interface OpenedRepo {
  name: string;
  /** The folder research reads: the temporary worktree or the temporary clone. */
  root: string;
  /** The commit everything is read at. */
  sha: string;
  how: 'worktree' | 'clone';
  git: ReadGit;
  ghName?: string;
  /** Said when the fetch was skipped or failed (the code may be a little old), in words. */
  note?: string;
}

export interface WorkspaceDeps {
  runner: CommandRunner;
  /** The system temp folder. Default `os.tmpdir()`. */
  tmpdir?: () => string;
  log?: (line: string) => void;
}

/** Tried in this order when nothing names the default branch. */
const CONVENTIONAL_DEFAULTS = ['main', 'master', 'develop', 'trunk'];

const slug = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60) || 'repo';

export function pathInside(child: string, parent: string): boolean {
  const rel = relative(realOrResolved(parent), realOrResolved(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function realOrResolved(p: string): string {
  try {
    return realpathSync.native(resolve(p));
  } catch {
    return resolve(p);
  }
}

/**
 * Removes `target` only when it is under `root` (a folder this run made). Symlinks and junctions are unlinked, never followed; nothing outside `root`
 * is ever opened for deletion. Returns the names of the things it refused to touch.
 */
export async function guardedRemove(target: string, root: string): Promise<{ removed: boolean; refused: string[] }> {
  const refused: string[] = [];
  if (!(pathInside(target, root) || realOrResolved(target) === realOrResolved(root))) return { removed: false, refused: [target] };
  const unlinkLink = async (p: string): Promise<void> => {
    try {
      await fsp.unlink(p);
    } catch {
      await fsp.rmdir(p); // a directory junction on Windows
    }
  };
  const walk = async (p: string): Promise<void> => {
    let st;
    try {
      st = await fsp.lstat(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      await unlinkLink(p);
      return;
    }
    if (st.isDirectory()) {
      for (const name of await fsp.readdir(p)) await walk(join(p, name));
      await fsp.rmdir(p);
      return;
    }
    try {
      await fsp.unlink(p);
    } catch {
      await fsp.chmod(p, 0o666).catch(() => undefined);
      await fsp.unlink(p);
    }
  };
  try {
    await walk(target);
    return { removed: true, refused };
  } catch (err) {
    refused.push(`${target}: ${err instanceof Error ? err.message : String(err)}`);
    return { removed: false, refused };
  }
}

export class ResearchWorkspace {
  private readonly runner: CommandRunner;
  private root: string | undefined;
  private readonly opened: { repo: OpenedRepo; checkout?: string }[] = [];
  private counter = 0;

  constructor(private readonly deps: WorkspaceDeps) {
    this.runner = deps.runner instanceof ResearchRunner ? deps.runner : new ResearchRunner(deps.runner);
  }

  /** The one temp root of this run (made on first use, logged). */
  async tempRoot(): Promise<string> {
    if (!this.root) {
      this.root = await fsp.mkdtemp(join((this.deps.tmpdir ?? os.tmpdir)(), 'jobs-research-'));
      this.deps.log?.(`[jobs-research] temp root ${this.root}`);
    }
    return this.root;
  }

  /** `refresh`: bring the remote's newest commits in first (the Sync switch, or the person's yes). */
  async open(repo: KnownRepo, o: { refresh: boolean }): Promise<OpenedRepo> {
    const root = await this.tempRoot();
    const dest = join(root, `${slug(repoPart(repo.name))}-${++this.counter}`);
    if (repo.checkout) {
      const home = new ReadGit(this.runner, repo.checkout);
      let note: string | undefined;
      if (o.refresh) {
        try {
          await home.git(['fetch', 'origin']);
        } catch (err) {
          note = `The latest code could not be fetched (${err instanceof Error ? err.message : String(err)}), so research read the last copy this computer had.`;
        }
      } else {
        note = 'The latest code was not fetched, so research read the last copy this computer had.';
      }
      const head = (await home.gitTry(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'])).stdout.trim();
      let def = /^refs\/remotes\/origin\/(.+)$/.exec(head)?.[1] ?? repo.defaultBranch;
      for (const c of def ? [] : CONVENTIONAL_DEFAULTS) {
        if ((await home.gitTry(['rev-parse', '--verify', '--quiet', `origin/${c}`])).ok) {
          def = c;
          break;
        }
      }
      def ??= 'main';
      if (!(await home.gitTry(['rev-parse', '--verify', '--quiet', `origin/${def}`])).ok) throw new Error(`origin/${def} is not in ${repo.name}'s checkout, so there is no main copy to read.`);
      await home.git(['worktree', 'add', '--detach', dest, `origin/${def}`]);
      const git = new ReadGit(this.runner, dest);
      const sha = (await git.git(['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
      const opened: OpenedRepo = { name: repo.name, root: dest, sha, how: 'worktree', git, ...(repo.ghName ? { ghName: repo.ghName } : {}), ...(note ? { note } : {}) };
      this.opened.push({ repo: opened, checkout: repo.checkout });
      this.deps.log?.(`[jobs-research] worktree ${dest} of origin/${def} at ${sha.slice(0, 10)} (checkout untouched)`);
      return opened;
    }
    if (!repo.remote) throw new Error(`${repo.name} has no local checkout and no address to clone from.`);
    const here = new ReadGit(this.runner, root);
    // An unnamed default is found by trying the usual names; only "no such branch" moves on, so a network or sign-in failure is said once.
    const names = repo.defaultBranch ? [repo.defaultBranch] : CONVENTIONAL_DEFAULTS;
    let branch = names[0]!;
    for (const [i, name] of names.entries()) {
      try {
        await here.git(['clone', '--filter=blob:none', '--single-branch', '--branch', name, '--', repo.remote, dest]);
        branch = name;
        break;
      } catch (err) {
        if (i === names.length - 1 || !/not found in upstream/.test(err instanceof Error ? err.message : String(err))) throw err;
      }
    }
    const git = new ReadGit(this.runner, dest);
    const sha = (await git.git(['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
    const opened: OpenedRepo = { name: repo.name, root: dest, sha, how: 'clone', git, ...(repo.ghName ? { ghName: repo.ghName } : {}) };
    this.opened.push({ repo: opened });
    this.deps.log?.(`[jobs-research] blobless clone ${dest} of ${branch} at ${sha.slice(0, 10)}`);
    return opened;
  }

  /** Removes every worktree and clone this run made, then the temp root. Never throws; what it could not remove is returned. */
  async closeAll(): Promise<string[]> {
    const left: string[] = [];
    const root = this.root;
    if (!root) return left;
    for (const { repo, checkout } of this.opened.splice(0)) {
      if (repo.how === 'worktree' && checkout) {
        const home = new ReadGit(this.runner, checkout);
        const gone = await home.gitTry(['worktree', 'remove', repo.root]);
        if (!gone.ok) {
          const r = await guardedRemove(repo.root, root);
          left.push(...r.refused);
        }
        await home.gitTry(['worktree', 'prune']);
      } else {
        const r = await guardedRemove(repo.root, root);
        left.push(...r.refused);
      }
    }
    const r = await guardedRemove(root, root);
    left.push(...r.refused);
    this.deps.log?.(`[jobs-research] removed ${root}${left.length > 0 ? ` (left: ${left.join('; ')})` : ''}`);
    this.root = undefined;
    return left;
  }
}

// ---------------------------------------------------------------------------------------------------------------- which repo(s)

export interface RepoMemory {
  get(project: string): string[] | undefined;
  set(project: string, repos: string[]): void;
}

export type RepoResolution =
  | { kind: 'repos'; repos: KnownRepo[]; why: string }
  | { kind: 'ask'; question: string; options: string[]; project: string; likely?: string[] }
  | { kind: 'none'; reason: string };

/** The ONE business question when the repository is unknown: "Which product does SHOP change: shop-web, shop-api, both?". */
export function repoQuestion(project: string, names: readonly string[]): string {
  const short = names.map(repoPart);
  return `Which product does ${project} change: ${short.join(', ')}${short.length > 1 ? ', both' : ''}?`;
}

/** Dev's mapping first (`repoDeduce.ts`), then the person's remembered answer; unknown -> a question, never a guess. */
export async function resolveRepos(input: {
  project: string;
  ticket: { key: string; title: string; description: string; labels?: string[]; components?: string[] };
  known: readonly KnownRepo[];
  memory?: RepoMemory;
}): Promise<RepoResolution> {
  const { project, known } = input;
  if (known.length === 0) return { kind: 'none', reason: `No repository is set up for ${project}. Add one under "Repos a ticket can go to" in Settings.` };
  const remembered = input.memory?.get(project);
  if (remembered && remembered.length > 0) {
    const picked = known.filter((k) => remembered.includes(k.name));
    if (picked.length > 0) return { kind: 'repos', repos: picked, why: `you chose ${picked.map((p) => repoPart(p.name)).join(' and ')} for ${project} earlier` };
  }
  if (known.length === 1) return { kind: 'repos', repos: [known[0]!], why: `${known[0]!.name} is the only repository for ${project}` };
  const candidates: Checkout[] = known.map((k, i) => ({ path: k.checkout ?? `remote:${k.name}`, name: k.name, key: k.name.toLowerCase(), where: 'configured', configured: true, ...(i === 0 ? { isDefault: true } : {}) }));
  const d = await deduceRepos({
    ticket: { key: input.ticket.key, title: input.ticket.title, description: input.ticket.description, labels: input.ticket.labels ?? [], ...(input.ticket.components ? { components: input.ticket.components } : {}) },
    candidates,
    blocks: [],
    pastRepos: [],
    exists: async () => false,
  });
  const byName = (c: Checkout): KnownRepo | undefined => known.find((k) => k.name === c.name);
  if (d.kind === 'single') {
    const k = byName(d.chosen.checkout);
    if (k) return { kind: 'repos', repos: [k], why: d.why };
  }
  if (d.kind === 'multi') {
    const ks = d.chosen.map((c) => byName(c.checkout)).filter((k): k is KnownRepo => !!k);
    if (ks.length > 0) return { kind: 'repos', repos: ks, why: d.why };
  }
  // A fallback or a tie is NOT an answer the PO can rely on: ask, with the known repos as the options. the ones the ticket points at (or the
  // configured fallback) come ticked in the page's list; never chosen without the person's Select.
  const likely = (d.kind === 'fallback' ? d.chosen.map((c) => c.name) : d.kind === 'none' ? [] : d.scored.filter((x) => x.score > 0).map((x) => x.checkout.name)).map(repoPart);
  return { kind: 'ask', question: repoQuestion(project, known.map((k) => k.name)), options: [...known.map((k) => repoPart(k.name)), ...(known.length > 1 ? ['both'] : [])], project, ...(likely.length ? { likely: [...new Set(likely)] } : {}) };
}

/** The page's answer (the repositories ticked); remembers them per project. */
export function applyRepoAnswers(project: string, answers: readonly string[], known: readonly KnownRepo[], memory?: RepoMemory): KnownRepo[] {
  const want = new Set(answers.map((a) => a.trim().toLowerCase()));
  const picked = want.has('both') || want.has('all') ? [...known] : known.filter((k) => want.has(repoPart(k.name).toLowerCase()) || want.has(k.name.toLowerCase()));
  if (picked.length > 0) memory?.set(project, picked.map((k) => k.name));
  return picked;
}

/** Applies the PO's answer to the question (a repo name, or "both"); remembers it per project. */
export function applyRepoAnswer(project: string, answer: string, known: readonly KnownRepo[], memory?: RepoMemory): KnownRepo[] {
  const a = answer.trim().toLowerCase();
  const picked = a === 'both' || a === 'all' ? [...known] : known.filter((k) => repoPart(k.name).toLowerCase() === a || k.name.toLowerCase() === a);
  if (picked.length > 0) memory?.set(project, picked.map((k) => k.name));
  return picked;
}
