// Conditional reads for the PRs Viewer: remembers each path's ETag and body, sends `If-None-Match` the next time, and on a
// 304 hands back the remembered body. A 304 costs nothing against GitHub's rate limit, so a Refresh with nothing new is free,
// and the page is exactly what it was. The memory lives as long as the window; a 200 replaces it.

import type { Conditional, GhApiPort, GhResponse } from '../inbox/ghApi.js';

export interface ConditionalStats {
  /** Requests answered 304 (free). */
  notModified: number;
  /** Requests answered with a body. */
  fetched: number;
}

export function conditionalApi(inner: GhApiPort, stats: ConditionalStats = { notModified: 0, fetched: 0 }): GhApiPort & { stats: ConditionalStats } {
  const memory = new Map<string, { etag: string; response: GhResponse }>();
  return {
    stats,
    async get(path: string, cond?: Conditional): Promise<GhResponse> {
      const known = memory.get(path);
      const res = await inner.get(path, known && !cond?.etag ? { ...cond, etag: known.etag } : cond);
      if (res.status === 304) {
        if (known) {
          stats.notModified++;
          return known.response;
        }
        // A 304 for a path we hold nothing for cannot be shown: ask again without a condition.
        const fresh = await inner.get(path);
        stats.fetched++;
        const tag = fresh.headers['etag'];
        if (tag && fresh.status === 200) memory.set(path, { etag: tag, response: fresh });
        return fresh;
      }
      stats.fetched++;
      const etag = res.headers['etag'];
      if (etag && res.status === 200) memory.set(path, { etag, response: res });
      else memory.delete(path);
      return res;
    },
  };
}
