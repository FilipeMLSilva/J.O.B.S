//

import { normalizeRepo } from '../repoRef.js';

export interface PrCandidate {
  /** `[HOST/]owner/name`, the form `gh --repo` takes. */
  repo: string;
  number: number;
  title: string;
  headRef?: string;
  body?: string;
  url?: string;
}

const KEY_SHAPE = /^[A-Z][A-Z0-9_]*-\d+$/;

/** True when the key stands alone in the text: `ABC-1` is in `[ABC-1] x` and `feature/ABC-1-y`, not in `ABC-12` or `XABC-1`. */
export function mentionsKey(key: string, text: string | undefined): boolean {
  if (!text || !KEY_SHAPE.test(key)) return false;
  const re = new RegExp(`(^|[^A-Za-z0-9_])${key.replace(/[-]/g, '\-')}(?![0-9])`, 'i');
  return re.test(text);
}

export function namesKey(key: string, c: Pick<PrCandidate, 'title' | 'headRef' | 'body'>): boolean {
  return mentionsKey(key, c.title) || mentionsKey(key, c.headRef) || mentionsKey(key, c.body);
}

const idOf = (c: Pick<PrCandidate, 'repo' | 'number'>): string => `${normalizeRepo(c.repo).toLowerCase()}#${c.number}`;

/**
 * Every PR that names the key: first the listing's (in its order), then the search hits not already there. Deduplicated across hosts by
 * host + repo + number. `search` hits are trusted to name the key (the search matched it), the listing rows are checked here.
 */
export function siblingPrs(key: string, pool: readonly PrCandidate[], search: readonly PrCandidate[] = []): PrCandidate[] {
  const seen = new Set<string>();
  const out: PrCandidate[] = [];
  for (const c of [...pool.filter((p) => namesKey(key, p)), ...search]) {
    const id = idOf(c);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(c);
  }
  return out;
}

/** a PR as people read it: `name#12` (the repo's own name, no host or owner). */
export function shortPrRef(repo: string, number: number): string {
  return `${repo.replace(/\/+$/, '').split('/').pop() ?? repo}#${number}`;
}

/** a list of PRs in one short line: the first `max`, then "and N more". */
export function shortPrList(prs: readonly { repo: string; number: number }[], max = 3): string {
  const names = prs.slice(0, max).map((p) => shortPrRef(p.repo, p.number));
  return prs.length > max ? `${names.join(', ')} and ${prs.length - max} more` : names.join(', ');
}

/** The longest handoff goal kept, in characters. A unified review's goal is its PR list: 2000 holds about 35 repos (the search returns up to 50 PRs). */
export const GOAL_MAX_CHARS = 2_000;

/**
 * The handoff goal of a unified review: every PR, grouped by repo in first-seen order, as `host/owner/name#1,2` space separated (a single PR stays
 * `host/owner/name#1`). PRs are added while the goal fits `maxChars` whole (a half reference would be wrong); the rest are left out.
 */
export function unifiedGoal(prs: readonly Pick<PrCandidate, 'repo' | 'number'>[], maxChars = GOAL_MAX_CHARS): string {
  const groups = new Map<string, number[]>();
  const render = (): string => [...groups].map(([repo, nums]) => `${repo}#${nums.join(',')}`).join(' ');
  let goal = '';
  for (const p of prs) {
    const repo = normalizeRepo(p.repo);
    const nums = groups.get(repo) ?? [];
    if (nums.includes(p.number)) continue;
    groups.set(repo, [...nums, p.number]);
    const next = render();
    if (next.length > maxChars) {
      if (nums.length) groups.set(repo, nums);
      else groups.delete(repo);
      break;
    }
    goal = next;
  }
  return goal;
}
