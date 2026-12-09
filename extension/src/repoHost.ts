// The GitHub host of each configured repo. A bare `owner/name` carries no host, and a repo without a
// host was queried on github.com (401/404 on a GitHub Enterprise machine). The host is inferred, in this order:
//   1. a host written in the repo name itself (`ghe.example.test/acme/widget-api`);
//   2. the checkout's own `git remote get-url origin` (SSH `git@host:o/r.git`, `ssh://`, or HTTPS), matched by owner/name;
//   3. the host of `jobs.repo`, when that names one;
//   4. the one host `gh` is signed in to (or `jobs.github.host` / `GH_HOST`): the `fallback` below.
// Pure and vscode-free: the editor passes the real git reader and directory scan, a test passes fakes.

import { mapLimit } from './concurrency.js';
import { ghRepoArg, parseRepoRef } from './repoRef.js';

/** `{ host, slug }` of a remote URL, or `undefined` when it is not a GitHub-shaped remote. */
export function parseRemote(url: string): { host: string; slug: string } | undefined {
  const ref = parseRepoRef(url.trim());
  // A remote always names a host; `owner/repo` alone (a local path) is not a remote.
  return ref && ref.explicitHost ? { host: ref.host, slug: `${ref.owner}/${ref.repo}`.toLowerCase() } : undefined;
}

export type HostSource = 'name' | 'checkout' | 'jobs.repo' | 'gh' | 'default';

export interface RepoHostDeps {
  /** Folders to ask `git remote get-url origin`: the workspace folder, its child checkouts, the routing paths. */
  candidates: () => Promise<string[]>;
  /** The stdout of `git remote get-url origin` in `dir`; `undefined` when `dir` is not a checkout or has no origin. */
  remote: (dir: string) => Promise<string | undefined>;
  /** `jobs.repo` as written. */
  configuredRepo: () => string | undefined;
  /** The host `jobs.github.host`, `GH_HOST` or the single signed-in `gh` host gives, without waiting. */
  ghHost: () => string | undefined;
  now?: () => number;
  /** Re-scan no more often than this. Default 2 minutes. */
  ttlMs?: number;
  /** Concurrent `git` processes. Default 8. */
  concurrency?: number;
}

export class RepoHosts {
  private byRepo = new Map<string, string>();
  private at = -Infinity;
  private inflight: Promise<void> | undefined;

  constructor(private readonly deps: RepoHostDeps) {}

  /** Reads the checkouts' remotes (at most every `ttlMs`; concurrent calls share one scan). Never throws. */
  async refresh(force = false): Promise<void> {
    const now = (this.deps.now ?? Date.now)();
    if (!force && now - this.at < (this.deps.ttlMs ?? 120_000)) return;
    this.inflight ??= (async () => {
      try {
        const dirs = await this.deps.candidates();
        const remotes = await mapLimit(dirs, this.deps.concurrency ?? 8, async (d) => this.deps.remote(d).catch(() => undefined));
        const next = new Map<string, string>();
        for (const url of remotes) {
          const r = url ? parseRemote(url) : undefined;
          if (r && !next.has(r.slug)) next.set(r.slug, r.host);
        }
        this.byRepo = next;
      } catch {
        // keep what was known
      } finally {
        this.at = now;
        this.inflight = undefined;
      }
    })();
    await this.inflight;
  }

  reset(): void {
    this.at = -Infinity;
    this.byRepo = new Map();
  }

  /**
   */
  resolve(name: string): { host: string; source: HostSource } | undefined {
    const ref = parseRepoRef(name);
    if (!ref) return undefined;
    if (ref.explicitHost) return { host: ref.host, source: 'name' };
    const fromCheckout = this.byRepo.get(`${ref.owner}/${ref.repo}`.toLowerCase());
    if (fromCheckout) return { host: fromCheckout, source: 'checkout' };
    const configured = this.deps.configuredRepo()?.trim();
    const cref = configured ? parseRepoRef(configured) : undefined;
    if (cref?.explicitHost) return { host: cref.host, source: 'jobs.repo' };
    const gh = this.deps.ghHost();
    if (gh) return { host: gh.toLowerCase(), source: 'gh' };
    return { host: 'github.com', source: 'default' };
  }

  hostFor(name: string): string | undefined {
    return this.resolve(name)?.host;
  }

  /** `[HOST/]owner/name` for a gh `--repo`, with the inferred host. Unchanged when it cannot be parsed. */
  qualify(name: string): string {
    const ref = parseRepoRef(name);
    const found = this.resolve(name);
    return ref && found ? ghRepoArg({ ...ref, host: found.host }) : name;
  }
}

/** The child folders of `root` that are git checkouts, plus `root` itself when it is one. `listDirs` returns child folder paths. */
export async function checkoutCandidates(deps: { roots: string[]; extra?: string[]; listDirs: (dir: string) => Promise<string[]>; isCheckout: (dir: string) => Promise<boolean>; max?: number }): Promise<string[]> {
  const out = new Set<string>(deps.extra ?? []);
  for (const root of deps.roots) {
    if (await deps.isCheckout(root)) {
      out.add(root);
      continue;
    }
    const kids = await deps.listDirs(root).catch(() => []);
    const flags = await mapLimit(kids.slice(0, deps.max ?? 200), 8, async (k) => ((await deps.isCheckout(k).catch(() => false)) ? k : undefined));
    for (const k of flags) if (k) out.add(k);
  }
  return [...out];
}
