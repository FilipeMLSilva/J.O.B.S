// A ticket across several repos: which checkout an edit belongs to, and what the pipeline needs from each one.
// `jobs.routing.repos` lists the repos with their local paths; the workspace's own checkout is the primary. One
// `RepoMap` is built per run and shared by the writer (routes each edit by its `repo` field, refuses an unconfigured
// one) and the pipeline session (a branch, a commit, test commands and a push per touched repo). With one repo (or no
// routing at all) the map is not `multi` and nothing in the pipeline changes. Pure: no `vscode`.

import { isAbsolute, resolve } from 'node:path';
import { parseRepoRef } from '../../repoRef.js';
import type { RepoCommands } from './checks.js';
import type { PipelineGitPort } from './gitOps.js';

/** One configured repo, as the setting declares it. */
export interface RoutingRepoEntry {
  name: string;
  path?: string;
}

export interface RepoEntry {
  /** The configured name, `[host/]owner/name`: the label in every approval, result and `submission.md` section. */
  name: string;
  /** Absolute path of the checkout. */
  root: string;
  primary: boolean;
}

export type RepoResolution = { ok: true; entry: RepoEntry } | { ok: false; reason: string };

/** `owner/name` in lower case, without the host: how two spellings of one repo are told to be the same. */
export function repoKey(raw: string): string {
  const ref = parseRepoRef(raw);
  if (ref) return `${ref.owner}/${ref.repo}`.toLowerCase();
  return raw.trim().replace(/\.git$/i, '').toLowerCase();
}

const samePath = (a: string, b: string): boolean => (process.platform === 'win32' || process.platform === 'darwin' ? a.toLowerCase() === b.toLowerCase() : a === b);

export class RepoMap {
  readonly entries: RepoEntry[];

  /** `primaryRoot`: the checkout the window/CLI is in. `primaryName`: `jobs.repo`, used when no entry has that path. */
  constructor(configured: RoutingRepoEntry[], readonly primaryRoot: string, primaryName?: string) {
    const root = resolve(primaryRoot);
    const entries: RepoEntry[] = [];
    let primary: RepoEntry | undefined;
    for (const c of configured) {
      if (typeof c.name !== 'string' || c.name.trim() === '' || typeof c.path !== 'string' || c.path.trim() === '') continue; // no local path: nothing to write in
      const abs = isAbsolute(c.path) ? resolve(c.path) : resolve(root, c.path);
      const entry: RepoEntry = { name: c.name.trim(), root: abs, primary: samePath(abs, root) };
      if (entry.primary) primary ??= entry;
      else if (!entries.some((e) => samePath(e.root, abs))) entries.push(entry);
    }
    primary ??= { name: primaryName?.trim() || (root.split(/[\\/]/).filter(Boolean).pop() ?? 'this repo'), root, primary: true };
    this.entries = [primary, ...entries];
  }

  get primary(): RepoEntry {
    return this.entries[0]!;
  }

  /** More than one checkout is configured: edits are routed by their `repo` field. Otherwise it is ignored (as it always was). */
  get multi(): boolean {
    return this.entries.length > 1;
  }

  /** The entry an edit's `repo` names. No name means the primary. An unconfigured name is a refusal. */
  resolve(raw: string | undefined): RepoResolution {
    const name = raw?.trim();
    if (!name) return { ok: true, entry: this.primary };
    const key = repoKey(name);
    const hit = this.entries.find((e) => e.name.toLowerCase() === name.toLowerCase()) ?? this.entries.find((e) => repoKey(e.name) === key);
    if (hit) return { ok: true, entry: hit };
    return { ok: false, reason: `the edit names the repo "${name}", which is not in jobs.routing.repos with a local path (known: ${this.entries.map((e) => e.name).join(', ')})` };
  }

  byName(name: string): RepoEntry | undefined {
    return this.entries.find((e) => e.name === name);
  }

  /** Configured order is landing order (a repo that `dependsOn` another is listed after it). */
  order(names: Iterable<string>): RepoEntry[] {
    const wanted = new Set(names);
    return this.entries.filter((e) => wanted.has(e.name));
  }
}

/** What the pipeline needs from one checkout besides its path. The primary's git, commands and `gh` repo are the session's own. */
export interface PipelineRepo {
  entry: RepoEntry;
  git: PipelineGitPort;
  /** The repo's own typecheck and test commands (profile first, then the checkout). */
  commands: (root?: string) => Promise<RepoCommands>;
  /** `[HOST/]owner/name` for `gh --repo`. */
  ghRepo: () => Promise<string>;
  /** Reads a checkout-relative file for the checker's prompt (no CLI). */
  readFile?: (rel: string, root?: string) => Promise<string | undefined>;
}

/**
 * Where a run looks for the
 * ticket's checkouts. The window's open folders first; then the folder of the chat that started the run (absolute: a checkout or worktree of the
 * repository, which is not a folder of this window); then the local paths of `jobs.routing.repos`. Each once, only those that exist.
 */
export function whereToLook(open: readonly string[], chatFolder: string | undefined, routed: readonly (string | undefined)[], exists: (p: string) => boolean): string[] {
  const out: string[] = [];
  for (const p of [...open, chatFolder, ...routed]) {
    const t = p?.trim();
    if (t && isAbsolute(t) && !out.includes(resolve(t)) && exists(t)) out.push(resolve(t));
  }
  return out;
}

/** The refusal when there is nowhere to look, with the three ways to give the run a checkout. */
export const NO_CHECKOUT =
  'There is no checkout of the ticket\'s repository to work in: no folder is open in this VS Code window, the chat that started the run gave none, and no repository in jobs.routing.repos has a local path. Open the repository folder in this window, give its path in jobs.routing.repos, or start the run again from a chat that works in a checkout of it.';
