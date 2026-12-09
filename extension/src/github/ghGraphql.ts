// The PR listing through `gh api graphql`: ONE query per repo (paged), instead of about five REST calls per PR.
// `gh` stays the transport (its process overhead is small next to the network round trip), behind the read-only allow-list in
// live/allowList.ts, which admits only the listing document. The host travels in `--hostname`. Read-only.

import { RateLimitError } from '../inbox/feedTypes.js';
import type { CommandRunner } from '../live/ports.js';
import { mapPrNode } from './client.js';
import { OPEN_PRS_QUERY, REVIEW_THREADS_QUERY } from './queries.js';
import type { GitHubPort, OpenPr, RepoRefLite } from './types.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export class GhGraphqlPort implements GitHubPort {
  constructor(
    private readonly runner: CommandRunner,
    private readonly cwd: string | undefined,
    private readonly maxPages = 6,
  ) {}

  async whoami(host: string): Promise<string> {
    const r = await this.runner.run('gh', ['api', '--hostname', host, 'user', '--jq', '.login'], { cwd: this.cwd });
    const login = r.stdout.trim();
    if (r.code !== 0 || !login) throw new Error(`gh api user failed on ${host}: ${r.stderr.trim().slice(0, 200) || `exit ${r.code}`}`);
    return login;
  }

  /** Unresolved threads on the pages after the first, for one pull request. A page that cannot be read stops the count (never throws). */
  private async moreUnresolved(host: string, id: string, cursor: string): Promise<number> {
    let unresolved = 0;
    let after: string | null = cursor || null;
    for (let page = 0; page < 20 && after; page++) {
      try {
        const args = ['api', 'graphql', '--hostname', host, '-f', `query=${REVIEW_THREADS_QUERY}`, '-F', `id=${id}`, ...(after ? ['-F', `after=${after}`] : [])];
        const r = await this.runner.run('gh', args, { cwd: this.cwd });
        const conn = obj(obj(obj(obj(JSON.parse(r.stdout)).data).node).reviewThreads);
        unresolved += arr(conn.nodes).filter((t) => t.isResolved !== true).length;
        const info = obj(conn.pageInfo);
        after = info.hasNextPage === true && str(info.endCursor) ? str(info.endCursor) : null;
      } catch {
        break;
      }
    }
    return unresolved;
  }

  async listOpenPrs(repo: RepoRefLite): Promise<{ viewer: string; prs: OpenPr[] }> {
    const [owner, name] = repo.slug.split('/');
    const prs: OpenPr[] = [];
    let viewer = '';
    let after: string | undefined;
    for (let page = 0; page < this.maxPages; page++) {
      const args = ['api', 'graphql', '--hostname', repo.host, '-f', `query=${OPEN_PRS_QUERY}`, '-F', `owner=${owner}`, '-F', `name=${name}`, ...(after ? ['-F', `after=${after}`] : [])];
      const r = await this.runner.run('gh', args, { cwd: this.cwd });
      let parsed: Json;
      try {
        parsed = obj(JSON.parse(r.stdout));
      } catch {
        const text = `${r.stderr} ${r.stdout}`;
        if (/rate limit|abuse|secondary/i.test(text)) throw new RateLimitError(`GraphQL: ${text.trim().slice(0, 200)}`, undefined, 429);
        throw new Error(`gh api graphql failed on ${repo.host}: ${r.stderr.trim().slice(0, 300) || `exit ${r.code}`}`);
      }
      const data = obj(parsed.data);
      if (!data.repository) {
        const why = arr(parsed.errors).map((e) => str(e.message)).filter(Boolean).join('; ');
        if (arr(parsed.errors).some((e) => str(e.type) === 'RATE_LIMITED')) throw new RateLimitError(`GraphQL: ${why.slice(0, 200) || 'rate limit'}`, undefined, 429);
        throw new Error(`${repo.host}/${repo.slug}: ${why || 'the repository was not found or is not visible to this credential'}`);
      }
      viewer = str(obj(data.viewer).login) || viewer;
      const conn = obj(obj(data.repository).pullRequests);
      for (const n of arr(conn.nodes)) {
        if (!(Number.isInteger(Number(n.number)) && Number(n.number) > 0)) continue;
        const pr = mapPrNode(n, viewer);
        // More than 100 review threads: the rest are read page by page, so "Comments to address" counts every unresolved thread.
        const more = obj(obj(n.reviewThreads).pageInfo);
        if (more.hasNextPage === true && str(n.id)) pr.unresolvedThreads += await this.moreUnresolved(repo.host, str(n.id), str(more.endCursor));
        prs.push(pr);
      }
      const info = obj(conn.pageInfo);
      if (info.hasNextPage !== true || !str(info.endCursor)) break;
      after = str(info.endCursor);
    }
    return { viewer, prs };
  }
}
