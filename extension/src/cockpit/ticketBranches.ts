//
// The scan reads, per repository of the PR listing, through the conditional `gh api` GET port (a 304 costs nothing): the default branch, the branch
// list, and for each branch that names a ticket on the board, the compare against the default branch (commits ahead, the last commit's author and
// time). A compare is kept per branch head, so an unchanged branch is not compared again. Read only; `vscode`-free.

import type { GhApiPort } from '../inbox/ghApi.js';
import type { RepoTarget } from '../viewers/prSource.js';

export interface TicketBranch {
  /** `owner/name` (with the host when the target carries one). */
  repo: string;
  branch: string;
  /** Commits on the branch that the default branch does not have. */
  ahead: number;
  /** commits on the default branch that the branch does not have, and that default branch's name. */
  behind?: number;
  base?: string;
  /** The last commit's author: the GitHub login when GitHub knows it, else the git author name. */
  author?: string;
  /** The last commit's git author e-mail: matches the person when GitHub did not link the commit to their login. */
  authorEmail?: string;
  /** ISO time of the last commit. */
  at?: string;
  sha: string;
  /** for the branch's own focus: its commits (newest first, at most 30), its files with their patch, and its page on GitHub. */
  commits?: { sha: string; message: string; author?: string; at?: string }[];
  files?: { path: string; added: number; removed: number; patch: string }[];
  url?: string;
}

/** The most files and patch characters per file kept for a branch's focus. */
const MAX_BRANCH_FILES = 100;
const MAX_PATCH_CHARS = 40_000;

export interface BranchScanDeps {
  targets: () => readonly RepoTarget[];
  api: (host: string) => GhApiPort;
  trace?: (line: string) => void;
  /** Branch pages read per repository (100 a page). */
  maxPages?: number;
  concurrency?: number;
}

/** The ticket keys a branch name carries, upper case, that are among `keys`. */
export function keysInBranch(branch: string, keys: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  for (const m of branch.matchAll(/(?:^|[^A-Za-z0-9])([A-Za-z][A-Za-z0-9_]*-\d+)(?![0-9])/g)) {
    const k = m[1]!.toUpperCase();
    if (keys.has(k)) out.add(k);
  }
  return [...out];
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

export class BranchScanner {
  private readonly bases = new Map<string, string>();
  private readonly compares = new Map<string, Omit<TicketBranch, 'repo' | 'branch' | 'sha'>>();

  constructor(private readonly deps: BranchScanDeps) {}

  /** Each ticket key (upper case) with its branches that have commits beyond the default branch. A repository that cannot be read is skipped. */
  async scan(keys: ReadonlySet<string>): Promise<Map<string, TicketBranch[]>> {
    const found = new Map<string, TicketBranch[]>();
    if (keys.size === 0) return found;
    const targets = [...this.deps.targets()];
    let next = 0;
    const lane = async (): Promise<void> => {
      while (next < targets.length) {
        const t = targets[next++]!;
        try {
          for (const b of await this.scanRepo(t, keys)) {
            for (const k of b.keys) found.set(k, [...(found.get(k) ?? []), b.branch]);
          }
        } catch (err) {
          this.deps.trace?.(`[jobs-cockpit] the branches of ${t.slug} could not be read: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.deps.concurrency ?? 4, targets.length) }, lane));
    for (const list of found.values()) list.sort((a, b) => a.repo.localeCompare(b.repo) || a.branch.localeCompare(b.branch));
    return found;
  }

  private async scanRepo(t: RepoTarget, keys: ReadonlySet<string>): Promise<{ keys: string[]; branch: TicketBranch }[]> {
    const api = this.deps.api(t.host);
    let base = this.bases.get(t.repoArg);
    if (!base) {
      base = str(obj((await api.get(`repos/${t.slug}`)).body).default_branch);
      if (!base) return [];
      this.bases.set(t.repoArg, base);
    }
    const named: { name: string; sha: string; keys: string[] }[] = [];
    for (let page = 1; page <= (this.deps.maxPages ?? 5); page++) {
      const body = (await api.get(`repos/${t.slug}/branches?per_page=100&page=${page}`)).body;
      const list = Array.isArray(body) ? body : [];
      for (const b of list) {
        const name = str(obj(b).name);
        const sha = str(obj(obj(b).commit).sha);
        if (!name || !sha || name === base) continue;
        const ks = keysInBranch(name, keys);
        if (ks.length) named.push({ name, sha, keys: ks });
      }
      if (list.length < 100) break;
    }
    const out: { keys: string[]; branch: TicketBranch }[] = [];
    for (const n of named) {
      const memo = `${t.repoArg}|${n.name}|${n.sha}|${base}`;
      let c = this.compares.get(memo);
      if (!c) {
        const body = obj((await api.get(`repos/${t.slug}/compare/${encodeURIComponent(base)}...${encodeURIComponent(n.name)}`)).body);
        const commits = Array.isArray(body.commits) ? body.commits : [];
        const last = obj(commits[commits.length - 1]);
        const gitAuthor = obj(obj(last.commit).author);
        const author = str(obj(last.author).login) ?? str(gitAuthor.name);
        const authorEmail = str(gitAuthor.email);
        const at = str(gitAuthor.date);
        const list = commits
          .map((x) => {
            const o = obj(x);
            const a = obj(obj(o.commit).author);
            const who = str(obj(o.author).login) ?? str(a.name);
            const when = str(a.date);
            return { sha: (str(o.sha) ?? '').slice(0, 7), message: (str(obj(o.commit).message) ?? '').split('\n')[0]!.slice(0, 200), ...(who ? { author: who } : {}), ...(when ? { at: when } : {}) };
          })
          .reverse()
          .slice(0, 30);
        const files = (Array.isArray(body.files) ? body.files : []).slice(0, MAX_BRANCH_FILES).map((f) => {
          const o = obj(f);
          const patch = str(o.patch) ?? '';
          return { path: str(o.filename) ?? '?', added: typeof o.additions === 'number' ? o.additions : 0, removed: typeof o.deletions === 'number' ? o.deletions : 0, patch: patch.length > MAX_PATCH_CHARS ? `${patch.slice(0, MAX_PATCH_CHARS)}\n... (cut: the rest is on GitHub)` : patch };
        });
        c = { ahead: typeof body.ahead_by === 'number' ? body.ahead_by : commits.length, ...(typeof body.behind_by === 'number' ? { behind: body.behind_by } : {}), base, ...(author ? { author } : {}), ...(authorEmail ? { authorEmail } : {}), ...(at ? { at } : {}), commits: list, files };
        this.compares.set(memo, c);
      }
      if (c.ahead > 0) out.push({ keys: n.keys, branch: { repo: t.repoArg, branch: n.name, sha: n.sha, ...c, url: `https://${t.host}/${t.slug}/tree/${n.name.split('/').map(encodeURIComponent).join('/')}` } });
    }
    return out;
  }
}
