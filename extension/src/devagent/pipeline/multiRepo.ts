// Builds the multi-repo wiring of a pipeline run from `jobs.routing.repos`: ONE function, used by the VS Code host
// (host.ts) and the headless host (headless/src/host.ts), so a ticket across several repos runs the same engine in both.
// With one checkout (or no routing at all) it returns `undefined` and the host wires the single-repo pipeline as before.
// No `vscode` import.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import type { CommandRunner } from '../../wizard/ports.js';
import { resolveRepoCommands } from './checks.js';
import { PipelineGit } from './gitOps.js';
import { RepoMap, type PipelineRepo, type RoutingRepoEntry } from './repos.js';
import type { MultiRepo } from './session.js';

export interface MultiRepoOptions {
  /** `jobs.routing.repos`. */
  routing: RoutingRepoEntry[];
  /** The checkout the window or the CLI is in: the primary. */
  root: string;
  /** `jobs.repo`, the primary's name when no routing entry has its path. */
  primaryName?: string;
  /** Runs `git` in a checkout (the pipeline allow-list is applied by `PipelineGit`). */
  runner: CommandRunner;
  storagePath: string;
  /** The sidecar's `route/probe` for a checkout: the build and test commands its manifest implies. */
  probe: (repo: string, path: string) => Promise<{ buildCommand?: string | null; testCommand?: string | null } | undefined>;
  /** M-7: the value of `jobs.checks.repos` (read per call), so a repo setup configured runs exactly what is configured. */
  checksConfig?: () => unknown;
}

/** The map of checkouts for the writer, whenever more than one is configured (otherwise `undefined`). */
export function repoMapFor(opts: Pick<MultiRepoOptions, 'routing' | 'root' | 'primaryName'>): RepoMap | undefined {
  const map = new RepoMap(opts.routing, opts.root, opts.primaryName);
  return map.multi ? map : undefined;
}

export function buildMultiRepo(opts: MultiRepoOptions, map: RepoMap | undefined = repoMapFor(opts)): MultiRepo | undefined {
  if (!map) return undefined;
  const others: PipelineRepo[] = map.entries
    .filter((e) => !e.primary)
    .map((entry) => ({
      entry,
      git: new PipelineGit(opts.runner, entry.root),
      commands: (root?: string) =>
        resolveRepoCommands({
          repo: entry.name,
          profileDirs: [join(opts.storagePath, 'repos')],
          probe: () => opts.probe(entry.name, root ?? entry.root),
          ...(opts.checksConfig ? { checksConfig: opts.checksConfig() } : {}),
        }),
      ghRepo: async () => entry.name,
      readFile: async (rel: string, root?: string) => {
        try {
          return await fsp.readFile(join(root ?? entry.root, rel), 'utf8');
        } catch {
          return undefined;
        }
      },
    }));
  return { map, others };
}
