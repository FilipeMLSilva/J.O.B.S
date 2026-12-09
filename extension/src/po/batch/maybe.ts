// "Maybe SHOP-44": a possible existing Jira ticket for a line, found by a READ-ONLY text search in the batch's project (or named by the person: "maybe
// SHOP-44"). It is only ever shown, as a Gap with the default "new ticket"; this file never links, closes, comments on or marks anything (hardline 3), and it
// only calls `search` and `issue`. A search that fails finds nothing: a missing hint costs a duplicate the person can still see, never a write.

import type { JiraPort } from '../../jira/types.js';
import { lineKey } from './split.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export interface PossibleExisting {
  key: string;
  summary: string;
}

/** The words that carry a line's meaning: longer than three letters, not filler. */
const STOP = new Set(['with', 'that', 'this', 'from', 'when', 'after', 'before', 'into', 'does', 'doesn', 'shows', 'page', 'item', 'items', 'not', 'the', 'and', 'for']);
const wordsOf = (text: string): string[] => [...new Set(lineKey(text).split(' ').filter((w) => w.length > 3 && !STOP.has(w)))];

/** How much two texts share: shared significant words over the smaller set (0..1). */
export function overlap(a: string, b: string): number {
  const x = wordsOf(a);
  const y = new Set(wordsOf(b));
  if (x.length === 0 || y.size === 0) return 0;
  const shared = x.filter((w) => y.has(w)).length;
  return shared / Math.min(x.length, y.size);
}

/** At least this much of the smaller word set must be shared for a found ticket to be called "maybe the same". */
export const MAYBE_THRESHOLD = 0.6;

export interface MaybeDeps {
  jira: Pick<JiraPort, 'search' | 'issue'>;
}

/** The possible existing ticket for one line: the person's own key (read, to show its summary) else the best text-search hit in the project. */
export async function findPossible(d: MaybeDeps, project: string, line: string, hinted?: string): Promise<PossibleExisting | undefined> {
  if (hinted) {
    try {
      const raw = await d.jira.issue(hinted, ['summary']);
      return { key: String(raw.key ?? hinted), summary: str(obj(raw.fields).summary) };
    } catch {
      return { key: hinted, summary: '' }; // the person named it: it stays a Gap, even when it could not be read
    }
  }
  const ws = wordsOf(line).slice(0, 6);
  if (ws.length < 2) return undefined;
  try {
    const page = await d.jira.search({ jql: `project = ${project} AND statusCategory != Done AND text ~ "${ws.join(' ').replace(/["\\]/g, ' ')}" ORDER BY updated DESC`, fields: ['summary'], maxResults: 5 });
    let best: (PossibleExisting & { score: number }) | undefined;
    for (const i of page.issues) {
      const summary = str(obj(i.fields).summary);
      const score = overlap(line, summary);
      if (score >= MAYBE_THRESHOLD && (!best || score > best.score)) best = { key: String(i.key), summary, score };
    }
    return best ? { key: best.key, summary: best.summary } : undefined;
  } catch {
    return undefined;
  }
}
