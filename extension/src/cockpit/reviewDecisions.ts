//

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PendingItem } from '../decide/types.js';
import type { PrListing } from '../viewers/types.js';

const REVIEW_ID = /^[^:]+:(?:review|recheck):(.+)#(\d+):[^:]*$/;

export interface ReviewDecisionRef {
  id: string;
  repo: string;
  number: number;
  raisedAt: number;
}

const tail = (repo: string): string => repo.toLowerCase().split('/').slice(-2).join('/');

/** The pull request a review-post decision is about, or undefined for any other decision. */
export function reviewDecisionOf(p: Pick<PendingItem, 'id' | 'raisedAt'>): ReviewDecisionRef | undefined {
  const m = REVIEW_ID.exec(p.id);
  return m ? { id: p.id, repo: m[1]!, number: Number(m[2]), raisedAt: p.raisedAt } : undefined;
}

/**
 * Which review-post decisions are stale, and why: a newer one exists for the same pull request (it was drafted again), my review is on the pull
 * request since it was raised (posted from the chat or GitHub), or the pull request is no longer open (its repository was read and it is not
 * listed). `keep` holds the decisions a draft in memory still posts from: never stale.
 */
export function staleReviewDecisions(pending: readonly Pick<PendingItem, 'id' | 'raisedAt'>[], listing: PrListing | undefined, keep: ReadonlySet<string> = new Set()): { id: string; why: string }[] {
  const refs = pending.map(reviewDecisionOf).filter((r): r is ReviewDecisionRef => r !== undefined);
  const out: { id: string; why: string }[] = [];
  const rows = (listing?.groups ?? []).flatMap((g) => g.rows);
  const readRepos = new Set((listing?.groups ?? []).filter((g) => !g.error && !g.rateLimited).map((g) => tail(g.repo)));
  for (const r of refs) {
    if (keep.has(r.id)) continue;
    const same = (x: ReviewDecisionRef): boolean => tail(x.repo) === tail(r.repo) && x.number === r.number;
    if (refs.some((x) => x !== r && same(x) && (x.raisedAt > r.raisedAt || (x.raisedAt === r.raisedAt && x.id > r.id)))) {
      out.push({ id: r.id, why: 'superseded: the pull request was drafted again' });
      continue;
    }
    if (!listing) continue;
    const row = rows.find((x) => tail(x.repo) === tail(r.repo) && x.number === r.number);
    if (!row) {
      if (readRepos.has(tail(r.repo))) out.push({ id: r.id, why: 'the pull request is no longer open' });
      continue;
    }
    const mine = row.myActivityAt ? Date.parse(row.myActivityAt) : NaN;
    if (Number.isFinite(mine) && mine > r.raisedAt) out.push({ id: r.id, why: 'your review is on the pull request since this draft' });
  }
  return out;
}

/** a draft the sidecar keeps on disk (`<storage>/review-drafts/<hash>.json`) for its pending decision. */
export interface StoredDraft {
  decisionId: string;
  repo: string;
  number: number;
  key: string;
  body: string;
  createdAt: number;
  posted: boolean;
}

/** The drafts the sidecar stored; anything unreadable is left out. */
export function readStoredDrafts(storagePath: string): StoredDraft[] {
  const dir = path.join(storagePath, 'review-drafts');
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  return names.flatMap((n): StoredDraft[] => {
    try {
      const o = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as Record<string, unknown>;
      const number = Number(o.number);
      if (typeof o.decisionId !== 'string' || typeof o.repo !== 'string' || typeof o.body !== 'string' || !Number.isInteger(number)) return [];
      return [{ decisionId: o.decisionId, repo: o.repo, number, key: typeof o.key === 'string' ? o.key : '', body: o.body, createdAt: Number(o.createdAt) || 0, posted: o.posted === true }];
    } catch {
      return [];
    }
  });
}

/**
 */
export function draftsToRestore(pending: readonly Pick<PendingItem, 'id' | 'raisedAt'>[], stored: readonly StoredDraft[], held: (repo: string, number: number) => boolean): StoredDraft[] {
  const byId = new Map(stored.filter((d) => !d.posted).map((d) => [d.decisionId, d]));
  const newest = new Map<string, { at: number; d: StoredDraft }>();
  for (const p of pending) {
    const ref = reviewDecisionOf(p);
    const d = ref ? byId.get(p.id) : undefined;
    if (!ref || !d) continue;
    const k = `${tail(ref.repo)}#${ref.number}`;
    const cur = newest.get(k);
    if (!cur || p.raisedAt > cur.at) newest.set(k, { at: p.raisedAt, d });
  }
  return [...newest.values()].map((v) => v.d).filter((d) => !held(d.repo, d.number));
}

/** The criteria counts a drafted review states in its first lines ("4 criteria checked against the diff: 1 met, 2 not met, 1 unclear."). */
export function countsOf(body: string): { met: number; unmet: number; unclear: number } | undefined {
  const m = /(\d+) criteria checked against the diff: (\d+) met, (\d+) not met, (\d+) unclear/.exec(body);
  return m ? { met: Number(m[2]), unmet: Number(m[3]), unclear: Number(m[4]) } : undefined;
}
