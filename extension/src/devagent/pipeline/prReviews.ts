//

import { commentsBlock, openThreads, reviewNotes } from '../../cockpit/addressPlan.js';
import { safetyPass } from '../../research/safety.js';
import type { ResearchBlock } from '../../research/sources.js';

export interface PrReviewPorts {
  /** The ticket's OPEN pull requests (`host/owner/name`, number, title). */
  search(key: string): Promise<{ repo: string; number: number; title: string }[]>;
  /** The person's login on that pull request's host. */
  me(repo: string): Promise<string>;
  /** `pulls/<n>/comments` and `pulls/<n>/reviews`, raw. */
  comments(repo: string, number: number): Promise<unknown[]>;
  reviews(repo: string, number: number): Promise<unknown[]>;
}

const short = (repo: string): string => repo.split('/').slice(-2).join('/');

/** One block per open pull request that has review comments waiting on the person; none when there are none (or GitHub cannot be read). */
export async function prReviewBlocks(key: string, ports: PrReviewPorts, trace: (line: string) => void = () => undefined): Promise<ResearchBlock[]> {
  const prs = await ports.search(key).catch(() => []);
  const blocks: ResearchBlock[] = [];
  for (const pr of prs) {
    try {
      const me = await ports.me(pr.repo).catch(() => '');
      const [inline, reviews] = await Promise.all([ports.comments(pr.repo, pr.number), ports.reviews(pr.repo, pr.number)]);
      const threads = openThreads(inline, me);
      const notes = reviewNotes(reviews, me);
      if (!threads.length && !notes.length) continue;
      const asked = notes.filter((n) => n.state === 'CHANGES_REQUESTED').length;
      const safe = safetyPass(commentsBlock(threads, notes));
      blocks.push({
        source: 'pr-reviews',
        title: `${short(pr.repo)}#${pr.number} ${pr.title}: ${threads.length + notes.length} review comment(s) waiting${asked ? `, ${asked} asking for changes` : ''}`,
        text: safe.text,
        ref: `${short(pr.repo)}#${pr.number}`,
        flags: safe.flags,
      });
    } catch (err) {
      trace(`[jobs-research] the reviews of ${short(pr.repo)}#${pr.number} could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return blocks;
}
