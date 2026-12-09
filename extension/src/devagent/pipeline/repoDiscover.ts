// C1: the local checkouts a run can work in. The workspace folder may be a checkout itself, or a PARENT holding many (the field: about 20 under
// one folder on macOS). Candidates are: every workspace folder that is a checkout, every child checkout of a workspace folder (one level
// down, and two when the child is a plain folder), and the configured repos (`jobs.routing.repos` with a path, and by remote name for those
// without one, plus `jobs.repo`). A checkout's identity is its origin remote (`owner/name`, the host ignored). Bounded: it never walks deep
// or wide, and never invents a checkout (a path is a candidate only if it has `.git`). No `vscode` import.

import { promises as fsp } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { ghRepoArg, parseRepoRef } from '../../repoRef.js';
import type { CommandRunner } from '../../wizard/ports.js';
import { PipelineGit } from './gitOps.js';
import { repoPart, type Checkout } from './repoDeduce.js';
import { repoKey, type RoutingRepoEntry } from './repos.js';
import { isIgnoredDir } from '../../knowledge/languages.js';

export const MAX_CHECKOUTS = 60;
export const MAX_DIRS_SCANNED = 400;
const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', 'out', 'build', 'vendor', '.git']);

export interface DiscoverInput {
  /** The workspace folders. */
  folders: string[];
  /** `jobs.routing.repos`. */
  routing: RoutingRepoEntry[];
  /** `jobs.repo`. */
  defaultRepo?: string;
}

export interface DiscoverFs {
  /** Names of the sub-folders of a directory (errors give []). */
  subdirs(dir: string): Promise<string[]>;
  isCheckout(dir: string): Promise<boolean>;
  /** the main checkout a LINKED worktree belongs to (its `.git` is a file pointing into `<main>/.git/worktrees/<name>`), else undefined. */
  mainCheckoutOf?(dir: string): Promise<string | undefined>;
}

export const nodeDiscoverFs: DiscoverFs = {
  async subdirs(dir) {
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name) && !isIgnoredDir(e.name)).map((e) => e.name).sort();
    } catch {
      return [];
    }
  },
  async isCheckout(dir) {
    try {
      await fsp.stat(join(dir, '.git')); // a directory, or a file in a worktree
      return true;
    } catch {
      return false;
    }
  },
  async mainCheckoutOf(dir) {
    try {
      const text = await fsp.readFile(join(dir, '.git'), 'utf8');
      const gitdir = /^gitdir:\s*(.+)$/m.exec(text)?.[1]?.trim();
      if (!gitdir) return undefined;
      const wtDir = isAbsolute(gitdir) ? gitdir : resolve(dir, gitdir);
      const common = await fsp
        .readFile(join(wtDir, 'commondir'), 'utf8')
        .then((c) => resolve(wtDir, c.trim()))
        .catch(() => resolve(wtDir, '..', '..'));
      // A non-bare main checkout keeps its repository in `<main>/.git`; anything else (a bare repository) has no checkout to stand for it.
      return basename(common) === '.git' ? dirname(common) : undefined;
    } catch {
      return undefined; // `.git` is a directory (a main checkout) or unreadable
    }
  },
};

const norm = (p: string): string => resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

async function inParallel<T, R>(items: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Folders under `folders` that are git checkouts, with where they were found. Bounded. */
async function findPaths(folders: string[], fs: DiscoverFs): Promise<{ path: string; where: 'workspace' | 'child' }[]> {
  const found: { path: string; where: 'workspace' | 'child' }[] = [];
  let scanned = 0;
  const seen = new Set<string>();
  const add = (path: string, where: 'workspace' | 'child'): void => {
    if (!seen.has(norm(path)) && found.length < MAX_CHECKOUTS) {
      seen.add(norm(path));
      found.push({ path: resolve(path), where });
    }
  };
  for (const folder of folders) {
    if (await fs.isCheckout(folder)) {
      add(folder, 'workspace');
      continue;
    }
    for (const a of await fs.subdirs(folder)) {
      if (scanned++ >= MAX_DIRS_SCANNED) break;
      const one = join(folder, a);
      if (await fs.isCheckout(one)) {
        add(one, 'child');
        continue;
      }
      for (const b of await fs.subdirs(one)) {
        if (scanned++ >= MAX_DIRS_SCANNED) break;
        const two = join(one, b);
        if (await fs.isCheckout(two)) add(two, 'child');
      }
    }
  }
  return found;
}

export async function discoverCheckouts(input: DiscoverInput, runner: CommandRunner, fs: DiscoverFs = nodeDiscoverFs): Promise<Checkout[]> {
  const base = input.folders[0] ?? process.cwd();
  const wsFolders = new Set(input.folders.map(norm));
  const paths: { path: string; where: 'workspace' | 'child' }[] = [];
  for (const p of await findPaths(input.folders, fs)) {
    const main = await fs.mainCheckoutOf?.(p.path).catch(() => undefined);
    const path = main && (await fs.isCheckout(main)) ? resolve(main) : p.path;
    if (!paths.some((q) => norm(q.path) === norm(path))) paths.push({ path, where: main && path !== p.path && !wsFolders.has(norm(path)) ? 'child' : p.where });
  }
  // Configured entries with a path are candidates too (only when the path really is a checkout).
  const configuredPaths: { entry: RoutingRepoEntry; path: string }[] = [];
  for (const e of input.routing) {
    if (typeof e?.path !== 'string' || e.path.trim() === '' || typeof e.name !== 'string' || e.name.trim() === '') continue;
    const abs = isAbsolute(e.path) ? resolve(e.path) : resolve(base, e.path);
    if (await fs.isCheckout(abs)) {
      configuredPaths.push({ entry: e, path: abs });
      if (!paths.some((p) => norm(p.path) === norm(abs)) && paths.length < MAX_CHECKOUTS) paths.push({ path: abs, where: wsFolders.has(norm(abs)) ? 'workspace' : 'child' });
    }
  }
  const made = await inParallel(paths, 8, async (p): Promise<Checkout> => {
    let url: string | undefined;
    try {
      url = await new PipelineGit(runner, p.path).remoteUrl();
    } catch {
      url = undefined;
    }
    const ref = url ? parseRepoRef(url) : undefined;
    const folderName = basename(p.path);
    const name = ref ? `${ref.owner}/${ref.repo}` : folderName;
    return {
      path: p.path,
      name,
      key: name.toLowerCase(),
      ...(ref ? { ghName: ghRepoArg(ref) } : {}),
      where: p.where,
      ...(wsFolders.has(norm(p.path)) ? { isWorkspace: true } : {}),
    };
  });
  const byName = (raw: string): Checkout[] => {
    const key = repoKey(raw);
    return made.filter((c) => c.key === key || (!key.includes('/') && repoPart(c.name).toLowerCase() === key));
  };
  for (const cp of configuredPaths) {
    const c = made.find((m) => norm(m.path) === norm(cp.path));
    if (c) {
      c.configured = true;
      if (!c.ghName && !c.name.includes('/')) {
        c.name = cp.entry.name.trim();
        c.key = repoKey(c.name);
      }
    }
  }
  for (const e of input.routing) {
    if (typeof e?.name !== 'string' || (typeof e.path === 'string' && e.path.trim() !== '')) continue;
    for (const c of byName(e.name)) c.configured = true;
  }
  if (input.defaultRepo?.trim()) {
    for (const c of byName(input.defaultRepo)) {
      c.configured = true;
      c.isDefault = true;
    }
  }
  return made;
}
