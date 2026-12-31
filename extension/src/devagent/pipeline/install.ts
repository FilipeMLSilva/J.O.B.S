// A new worktree has no dependencies, so the repo's own install command ALWAYS runs there. It is the repo profile's
// `install:` when it names one; otherwise it is read from the worktree's lockfile, the way checks.ts reads the repo's other commands
// (profile first, then the checkout): npm ci / pnpm install --frozen-lockfile / yarn install --immutable (yarn 1: --frozen-lockfile) /
// bun install --frozen-lockfile; nothing for a repo with no JavaScript manifest or no lockfile (a plain install would write one, and the commit would carry it). The output tail goes in the trace; a failure is a
// clear stop (the caller adds the breakage report). No `vscode` import.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { tunable } from '../../resilience/tunables.js';
import { tailOf, type CheckRunner, type RepoCommands } from './checks.js';
import { serialized, type InstallResult } from './worktree.js';

const YARN1_INSTALL = 'yarn install --frozen-lockfile';

export interface InstallDetect {
  command: string;
  source: 'the repo profile' | 'the lockfile';
}

/** Pure: the install command a folder's files imply. `has` says whether a file exists in the folder; `read` reads a small text file. */
export async function detectInstall(has: (name: string) => Promise<boolean>, read: (name: string) => Promise<string | undefined>): Promise<InstallDetect | undefined> {
  if (!(await has('package.json'))) return undefined;
  if (await has('pnpm-lock.yaml')) return { command: 'pnpm install --frozen-lockfile', source: 'the lockfile' };
  if (await has('yarn.lock')) {
    // Yarn Berry writes a `__metadata:` block; yarn 1 does not.
    const berry = (await read('yarn.lock'))?.includes('__metadata:') === true;
    return { command: berry ? 'yarn install --immutable' : YARN1_INSTALL, source: 'the lockfile' };
  }
  if ((await has('bun.lockb')) || (await has('bun.lock'))) return { command: 'bun install --frozen-lockfile', source: 'the lockfile' };
  if ((await has('package-lock.json')) || (await has('npm-shrinkwrap.json'))) return { command: 'npm ci', source: 'the lockfile' };
  // A manifest with no lockfile: no install. `npm install` would write a lockfile into the worktree, and the commit would carry it.
  return undefined;
}

export interface InstallerDeps {
  runner: CheckRunner;
  /** The repo's commands for a checkout (profile first). Absent or failing: the lockfile decides. */
  commands?: (root: string) => Promise<RepoCommands>;
  timeoutMs?: number;
  trace: (line: string) => void;
  /** Test seam: defaults to the file system. */
  has?: (root: string, name: string) => Promise<boolean>;
  read?: (root: string, name: string) => Promise<string | undefined>;
}

/** The `install` step `ensureWorktree` calls for a NEW worktree. */
export function makeInstaller(deps: InstallerDeps): (root: string) => Promise<InstallResult> {
  const has = deps.has ?? (async (root: string, name: string) => fsp.access(join(root, name)).then(() => true, () => false));
  const read = deps.read ?? (async (root: string, name: string) => fsp.readFile(join(root, name), 'utf8').catch(() => undefined));
  return async (root) => {
    const profiled = (await deps.commands?.(root).catch(() => undefined))?.install;
    const found = profiled ? { command: profiled, source: 'the repo profile' as const } : await detectInstall((n) => has(root, n), (n) => read(root, n));
    if (!found) {
      deps.trace('[jobs-devagent] install: none (no package.json with a lockfile in the new worktree)');
      return { ok: true };
    }
    deps.trace(`[jobs-devagent] install: ${found.command} (from ${found.source})`);
    const timeoutMs = deps.timeoutMs ?? tunable('install.timeoutMs');
    // Runs side by side install in their own worktrees at once. npm, pnpm, bun and Yarn Berry share their caches safely; Yarn 1's cache breaks
    // under two installs at once (half-written tarballs), so its installs go one after another in this window.
    const run = (): ReturnType<CheckRunner['run']> => deps.runner.run(found.command, root, timeoutMs);
    const r = await (found.command === YARN1_INSTALL ? serialized('<yarn1-cache>', run) : run());
    for (const line of tailOf(r.output, 1200).split(/\r?\n/).filter(Boolean)) deps.trace(`[jobs-devagent] install output: ${line}`);
    if (r.code === 0 && !r.timedOut) {
      deps.trace(`[jobs-devagent] install done in ${Math.round(r.ms / 1000)} s`);
      return { ok: true, ran: found.command };
    }
    const how = r.timedOut ? `did not finish within ${Math.round(timeoutMs / 1000)} s and was stopped` : `exited with code ${r.code}`;
    return {
      ok: false,
      reason: `The install command \`${found.command}\` ${how} in the worktree ${root}. Fix the install (registry, sign-in, lockfile) and the next run installs again.\n${tailOf(r.output, 1500)}`,
      ...(r.stopped ? { stopped: true } : {}),
    };
  };
}
