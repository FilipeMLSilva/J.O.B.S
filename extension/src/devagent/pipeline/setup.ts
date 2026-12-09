//

import { resilience } from '../../resilience/report.js';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { protectedBy } from './branchGuard.js';
import { NOT_A_REPO_MESSAGE } from './gitMessages.js';
import type { PipelineGitPort } from './gitOps.js';

const CONVENTIONAL_DEFAULTS = new Set(['main', 'master', 'develop', 'trunk']);
const MAX_FILES_SHOWN = 20;

export type SetupResult =
  | { ok: true; branch: string; how: 'already-on-branch' | 'switched' | 'created' }
  | { ok: false; reason: string };

export interface SetupInput {
  git: PipelineGitPort;
  /** Label for messages: the repo name in a multi-repo ticket. */
  label?: string;
  /** The ticket branch name from `adhoc/branchName`. Only asked when the run state has none for this repo. */
  branchName: () => Promise<string | undefined>;
  protectedBranches?: readonly string[];
  /** The name recorded by an earlier run of this ticket (a resume reuses it). */
  recorded?: string;
  /** an existing local branch is brought up to date after the switch
   *  (`pull --ff-only`). A function is read after the branch name is known. */
  pullExisting?: boolean | (() => boolean);
  trace: (line: string) => void;
}

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function dirtyTreeReason(files: string[], label?: string): string {
  const shown = files.slice(0, MAX_FILES_SHOWN).join(', ');
  const more = files.length > MAX_FILES_SHOWN ? ` and ${files.length - MAX_FILES_SHOWN} more` : '';
  return `${label ? `${label}: ` : ''}The checkout has uncommitted changes (${shown}${more}), so J.O.B.S did not create the ticket branch and nothing was written. Nothing was stashed or discarded. Commit, stash or remove them yourself, then run it again.`;
}

export async function setupBranch(input: SetupInput): Promise<SetupResult> {
  const { git, trace } = input;
  const at = input.label ? ` in ${input.label}` : '';
  const fail = (reason: string): SetupResult => ({ ok: false, reason: `${input.label ? `${input.label}: ` : ''}${reason}` });
  try {
    const state = await git.currentBranch();
    if (state.kind === 'notRepo') return fail(NOT_A_REPO_MESSAGE);
    if (state.kind === 'detached') return fail('The checkout is on a detached HEAD, so Setup did not touch it: a commit there belongs to no branch. Switch to a branch first, then run it again.');
    const base = (await git.defaultBranch().catch(() => undefined)) ?? (CONVENTIONAL_DEFAULTS.has(state.name) ? state.name : undefined);
    const onBase = state.name === base;
    if (!onBase && !protectedBy(state.name, input.protectedBranches)) {
      trace(`[jobs-devagent] setup: already on ${state.name}${at}`);
      return { ok: true, branch: state.name, how: 'already-on-branch' };
    }
    if (!base) return fail(`The checkout is on ${state.name}, a protected branch, and its default branch could not be read, so Setup did not create the ticket branch. Switch to the ticket's branch yourself, then run it again.`);

    // 1. A dirty tree is never carried along, stashed or discarded.
    const dirty = await git.statusPaths();
    if (dirty.length > 0) {
      trace(`[jobs-devagent] setup refused: uncommitted changes${at}`);
      return fail(dirtyTreeReason(dirty));
    }

    const name = input.recorded ?? (await input.branchName());
    if (!name) return fail('The ticket branch name could not be built, so Setup did not create it.');
    if (name === base || protectedBy(name, input.protectedBranches)) {
      return fail(`The branch pattern gives ${name}, which is the default or a protected branch, so Setup did not create it. Change jobs.git.branchPattern.`);
    }

    // 2. The branch exists (the resume case): switch to it, reset nothing.
    const local = await git.localBranchExists(name);
    const remote = local ? undefined : await git.remoteBranchExists(name);
    if (local || remote) {
      if (!local) {
        const got = await git.fetchBranch(name);
        if (!got.ok) return fail(`${name} exists on the remote but could not be fetched: ${got.message}`);
      }
      const sw = await git.switchTo(name);
      if (!sw.ok) return fail(`Could not switch to the existing branch ${name}: ${sw.message}`);
      trace(`[jobs-devagent] setup: switched to the existing ${local ? '' : 'remote '}branch ${name}${at}`);
      if (local && (typeof input.pullExisting === 'function' ? input.pullExisting() : input.pullExisting)) {
        const pulled = await git.pullFastForward();
        if (pulled.ok) trace(`[jobs-devagent] setup: ${name} is up to date${at} (git pull --ff-only)`);
        else trace(`[jobs-devagent] setup warning: git pull --ff-only failed on ${name}${at} (${pulled.message.split(/\r?\n/)[0]}); continuing from local ${name}`);
      }
      return { ok: true, branch: name, how: 'switched' };
    }
    if (remote === undefined && !local) trace(`[jobs-devagent] setup warning: could not ask the remote whether ${name} exists${at}; continuing from local`);

    // 3. From the default branch, brought up to date when it can be.
    if (!onBase) {
      const sw = await git.switchTo(base);
      if (!sw.ok) return fail(`Could not switch to the default branch (${base}): ${sw.message}`);
    }
    const pulled = await git.pullFastForward();
    if (pulled.ok) trace(`[jobs-devagent] setup: ${base} is up to date${at} (git pull --ff-only)`);
    else {
      trace(`[jobs-devagent] setup warning: git pull --ff-only failed${at} (${pulled.message.split(/\r?\n/)[0]}); continuing from local ${base}`);
      // The route taken instead (the branch is made from the local default branch) is a fallback: it leaves a report (the design notes, F11).
      resilience.report({ kind: 'git_transient', outcome: 'fell-back', attempts: 1, subject: 'pull', via: 'skip', stage: 'setup', sample: pulled.message });
    }
    const made = await git.createBranch(name);
    if (!made.ok) return fail(`Could not create ${name}: ${made.message}`);
    trace(`[jobs-devagent] setup: created ${name} from ${base}${at}`);
    return { ok: true, branch: name, how: 'created' };
  } catch (err) {
    return fail(`Setup could not read or change the checkout's branch: ${text(err)}`);
  }
}

/** The run state: which branch each repo of a ticket works on, so a resume reuses it. One small file per ticket in the storage folder. */
export class SetupState {
  constructor(
    private readonly storagePath: string,
    private readonly key: string,
  ) {}

  private get file(): string {
    return join(this.storagePath, 'setup', `${this.key.toUpperCase()}.json`);
  }

  async read(): Promise<Record<string, string>> {
    return (await this.readAll()).branches;
  }

  /** Also the worktree path of each repo, so a resume reuses it. `repos`, the repositories the run is pinned to (a re-plan or adopted work named them). */
  async readAll(): Promise<{ branches: Record<string, string>; worktrees: Record<string, string>; repos?: string[]; left?: string[] }> {
    const strings = (v: unknown): Record<string, string> =>
      v && typeof v === 'object' ? Object.fromEntries(Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
    try {
      const parsed = JSON.parse(await fsp.readFile(this.file, 'utf8')) as { branches?: unknown; worktrees?: unknown; repos?: unknown; left?: unknown };
      const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((r): r is string => typeof r === 'string' && r.trim().length > 0) : []);
      const repos = list(parsed.repos);
      const left = list(parsed.left);
      return { branches: strings(parsed.branches), worktrees: strings(parsed.worktrees), ...(repos.length ? { repos } : {}), ...(left.length ? { left } : {}) };
    } catch {
      // No state yet, or unreadable: Setup builds the name again.
    }
    return { branches: {}, worktrees: {} };
  }

  private async save(s: { branches: Record<string, string>; worktrees: Record<string, string>; repos?: string[]; left?: string[] }): Promise<void> {
    await fsp.mkdir(join(this.storagePath, 'setup'), { recursive: true });
    await fsp.writeFile(
      this.file,
      `${JSON.stringify({ ticket: this.key.toUpperCase(), branches: s.branches, ...(Object.keys(s.worktrees).length > 0 ? { worktrees: s.worktrees } : {}), ...(s.repos?.length ? { repos: s.repos } : {}), ...(s.left?.length ? { left: s.left } : {}) }, null, 2)}\n`,
      'utf8',
    );
  }

  /** A folder with work of the ticket the run left (another repository's kept worktree, an adoption the person declined): not offered again at run start. */
  async leave(path: string): Promise<void> {
    const cur = await this.readAll();
    if ((cur.left ?? []).includes(path)) return;
    await this.save({ ...cur, left: [...(cur.left ?? []), path].slice(-20) });
  }

  async record(repo: string, branch: string, worktree?: string): Promise<void> {
    try {
      const cur = await this.readAll();
      await this.save({ ...cur, branches: { ...cur.branches, [repo]: branch }, worktrees: worktree ? { ...cur.worktrees, [repo]: worktree } : cur.worktrees });
    } catch {
      // The record is a convenience: a resume rebuilds the same name from the same pattern and title.
    }
  }

  /** The run works in these repositories from now on (`owner/name` or a checkout's name); the pick takes them with no deduction. Empty: unpinned. */
  async pin(repos: readonly string[]): Promise<void> {
    const cur = await this.readAll();
    const list = [...new Set(repos.map((r) => r.trim()).filter(Boolean))];
    const { repos: _old, ...rest } = cur;
    await this.save(list.length ? { ...rest, repos: list } : rest);
  }

  /** A repo slot the run no longer works in (its branch and worktree are forgotten here; git is not touched). */
  async forget(slot: string): Promise<void> {
    const cur = await this.readAll();
    const { [slot]: _b, ...branches } = cur.branches;
    const { [slot]: _w, ...worktrees } = cur.worktrees;
    await this.save({ ...cur, branches, worktrees });
  }

  /** A slot's worktree and/or branch is gone (cleanup.ts removed it after its pull request merged): nothing points at it any more. */
  async drop(slot: string, what: { branch?: boolean; worktree?: boolean }): Promise<void> {
    const cur = await this.readAll();
    const branches = { ...cur.branches };
    const worktrees = { ...cur.worktrees };
    if (what.branch) delete branches[slot];
    if (what.worktree) delete worktrees[slot];
    await this.save({ ...cur, branches, worktrees });
  }

  /** Every ticket with a run state in the storage folder (upper case). */
  static async keys(storagePath: string): Promise<string[]> {
    try {
      return (await fsp.readdir(join(storagePath, 'setup'))).filter((f) => /\.json$/i.test(f)).map((f) => f.replace(/\.json$/i, '').toUpperCase()).sort();
    } catch {
      return [];
    }
  }

  /** A slot's branch and worktree recorded under another slot name (the run's primary is `this repo` alone, its `owner/name` with others). */
  async move(from: string, to: string): Promise<void> {
    if (from === to) return;
    const cur = await this.readAll();
    const branches = { ...cur.branches };
    const worktrees = { ...cur.worktrees };
    if (branches[from] !== undefined) branches[to] = branches[from]!;
    if (worktrees[from] !== undefined) worktrees[to] = worktrees[from]!;
    delete branches[from];
    delete worktrees[from];
    await this.save({ ...cur, branches, worktrees });
  }
}
