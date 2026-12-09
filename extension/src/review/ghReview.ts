// The production ports for PR review, through `gh`. The only place a review
// is written to GitHub. The body always passes through `markWrite`, so the
// provenance marker ("Written by J.O.B.S - run <id>") is on every post.
// Caveat 1: a review concludes with a verdict the person approved (Approve or
// Request changes), stored on the sidecar's draft record (`review/verdict`)
// before the approval is recorded and carried by `review/authorized`; without
// one it is a plain comment. The allow-list takes exactly these
// three `gh pr review` shapes, and `gh pr merge` stays refused outright.

import { assertRepo } from '../live/allowList.js';
import type { CommandRunner } from '../live/ports.js';
import { assertRunId, markWrite } from '../provenance/index.js';
import { prDiffArgs } from '../github/gh.js';
import type { ApprovedReview, PrDiffPort, ReviewPoster } from './ports.js';

function failed(what: string, stderr: string): Error {
  return new Error(`${what} failed: ${stderr.trim().slice(0, 300)}`);
}

export class GhPrDiff implements PrDiffPort {
  constructor(
    private readonly runner: CommandRunner,
    private readonly cwd: string | undefined,
  ) {}

  async diff(repo: string, number: number): Promise<string> {
    const result = await this.runner.run('gh', prDiffArgs(assertRepo(repo), number), { cwd: this.cwd });
    if (result.code !== 0) throw failed('gh pr diff', result.stderr);
    return result.stdout;
  }
}

export type ReviewVerdict = 'approve' | 'request-changes' | 'comment';

const VERDICT_FLAG: Readonly<Record<ReviewVerdict, string>> = { approve: '--approve', 'request-changes': '--request-changes', comment: '--comment' };
const VERDICT_WORD: Readonly<Record<ReviewVerdict, string>> = { approve: 'Approve', 'request-changes': 'Request changes', comment: 'Comment' };

/** GitHub refuses a verdict on the author's own pull request (422 "Can not approve your own pull request" / "request changes on your own"). */
export function isOwnPrVerdictRefusal(stderr: string): boolean {
  return /can ?not (approve|request changes on) your own pull request|review cannot be requested from pull request author/i.test(stderr);
}

export class GhReviewPoster implements ReviewPoster {
  constructor(
    private readonly runner: CommandRunner,
    private readonly cwd: string | undefined,
  ) {}

  async post(review: ApprovedReview): Promise<void> {
    const verdict: ReviewVerdict = review.verdict ?? 'comment';
    const noText = review.bare === true && verdict === 'approve';
    const body = noText ? '' : review.body;
    const run = (flag: string, text: string) =>
      this.runner.run('gh', ['pr', 'review', String(review.number), '--repo', assertRepo(review.repo), flag, '--body', markWrite(text, assertRunId(review.runId))], { cwd: this.cwd });
    const result = await run(VERDICT_FLAG[verdict], body);
    if (result.code === 0) return;
    // Your own pull request: GitHub takes no verdict there, so the review goes up as a comment that says which verdict was meant.
    if (verdict !== 'comment' && isOwnPrVerdictRefusal(result.stderr)) {
      const again = await run('--comment', `**Verdict: ${VERDICT_WORD[verdict]}** (posted as a comment: GitHub does not take a verdict on your own pull request)${body ? `\n\n${body}` : ''}`);
      if (again.code === 0) return;
      throw failed('gh pr review', again.stderr);
    }
    throw failed('gh pr review', result.stderr);
  }
}
