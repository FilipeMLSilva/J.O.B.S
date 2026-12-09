// The editor/headless wiring of RepoHosts (repoHost.ts): real folders, and `git remote get-url origin` through the guarded runner.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { CommandRunner } from './live/ports.js';
import { checkoutCandidates, RepoHosts } from './repoHost.js';

/** The folders to read `origin` from: each workspace folder that is a checkout, or its child checkouts, plus the routing paths. */
export function nodeCheckouts(roots: string[], routingPaths: (string | undefined)[]): Promise<string[]> {
  const exists = (p: string): Promise<boolean> => fs.stat(p).then(() => true, () => false);
  const extra = routingPaths.filter((p): p is string => !!p && p.trim().length > 0).map((p) => (path.isAbsolute(p) || roots.length === 0 ? p : path.join(roots[0]!, p)));
  return checkoutCandidates({
    roots,
    extra,
    isCheckout: (d) => exists(path.join(d, '.git')),
    listDirs: async (d) => (await fs.readdir(d, { withFileTypes: true })).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').map((e) => path.join(d, e.name)),
  });
}

export function nodeRepoHosts(deps: {
  runner: CommandRunner;
  /** The workspace folders: each is a checkout, or the PARENT of several (the field layout: about 20 checkouts under one folder). */
  roots: () => string[];
  /** `jobs.routing.repos[].path`, absolute or relative to the first root. */
  routingPaths: () => (string | undefined)[];
  configuredRepo: () => string | undefined;
  ghHost: () => string | undefined;
}): RepoHosts {
  return new RepoHosts({
    candidates: () => nodeCheckouts(deps.roots(), deps.routingPaths()),
    remote: async (dir) => {
      const r = await deps.runner.run('git', ['remote', 'get-url', 'origin'], { cwd: dir });
      return r.code === 0 ? r.stdout.trim() || undefined : undefined;
    },
    configuredRepo: deps.configuredRepo,
    ghHost: deps.ghHost,
  });
}
