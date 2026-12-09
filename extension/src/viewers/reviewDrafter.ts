// The PRs Viewer's one road to a posted review. Review and Re-check each make a DRAFT that the sidecar stores and raises on
// its decision state (`review/draft` for a review, `review/stage` for a Re-check), exactly like the Inbox's Review button.
// A person (or the approval port, in autonomous mode) answers it; the answer is recorded in the decision ledger
// (`decision/answer`), and the text reaches GitHub only through `ReviewEngine.postApproved`, the review engine's one post
// site. This file posts nothing and holds no poster of its own.
//
// Milestone hooks are called as the engine reads the ticket and the diff, so the track shows what really happened.

import { ReviewEngine, type ReviewDegradedGate, type ReviewEngineDeps, type ReviewResult, type ReviewSidecar } from '../review/engine.js';
import type { ReviewPoster, PrDiffPort } from '../review/ports.js';
import type { CheckoutReader } from '../review/checkout.js';
import type { BudgetLimits } from '../budget/ports.js';
import type { TicketSourcePort } from '../live/ports.js';

export interface StageInput {
  /** The PR's ticket key, or a fixed label when it names none. */
  key: string;
  repo: string;
  number: number;
  body: string;
  notAddressed: number;
  partly: number;
}

export type StageResult = { kind: 'staged'; decisionId: string } | { kind: 'blocked' | 'refused' | 'error'; message: string };

export type PostResult = { posted: true } | { posted: false; message: string };

/** The verdict the person approved, stored on the draft record before the approval is recorded. */
export interface PostVerdictChoice {
  verdict: 'approve' | 'request-changes' | 'comment';
  /** "Approve w/out Comment" (approve only). */
  bare?: boolean;
}

export interface ReviewDrafter {
  draft(target: { repo: string; number: number; key: string; ticket?: { title: string; description: string } }, hooks?: { onTicket?: () => void; onDiff?: () => void }): Promise<ReviewResult>;
  /** A Re-check's text, stored and raised like a draft review. */
  stage(input: StageInput): Promise<StageResult>;
  /** The approval was given: record it in the decision ledger, then post through the review engine.
   * `posted: true` only once this decision's review is on GitHub (whoever posted it). */
  post(decisionId: string, verdict?: PostVerdictChoice): Promise<PostResult>;
  /** the person discarded the draft: its decision is answered "Discard the draft" (posts nothing). */
  discard?(decisionId: string): Promise<void>;
}

export interface EngineDrafterDeps {
  sidecar: ReviewSidecar;
  degraded?: () => ReviewDegradedGate | undefined;
  storagePath: string;
  tickets: TicketSourcePort;
  diffs: PrDiffPort;
  /** The review engine's own poster (`GhReviewPoster`): the only thing that writes to GitHub. */
  poster: ReviewPoster;
  budget?: () => BudgetLimits;
  maxContextChars?: () => number | undefined;
  checkout?: CheckoutReader;
  /** The `review` research profile (fenced text for the draft prompt). */
  research?: ReviewEngineDeps['research'];
  /** the integration review (the pull request's head in a temporary worktree). */
  integration?: ReviewEngineDeps['integration'];
  /** How long `post` waits for a post another poster holds (default 90 s), and how often it looks (default 500 ms). */
  postWait?: { maxWaitMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void> };
}

interface StageAnswer {
  status: string;
  decisionId?: string;
  message?: string;
}

interface DraftState {
  status: string;
  posted?: boolean;
  posting?: boolean;
  message?: string;
}

const NOT_POSTED = 'The review engine did not post it (the mode lock, the kill switch or a missing approval).';

export function engineReviewDrafter(deps: EngineDrafterDeps): ReviewDrafter {
  let hooks: { onTicket?: () => void; onDiff?: () => void } = {};
  const engine = new ReviewEngine({
    sidecar: deps.sidecar,
    degraded: deps.degraded ?? (() => undefined),
    // The viewer shows its own approval; the engine's "look at the decisions popup" nudge is not wanted here.
    ui: { info: () => undefined, warn: () => undefined, error: () => undefined, approvalWaiting: () => undefined },
    storagePath: deps.storagePath,
    tickets: {
      getTicket: async (key) => {
        const t = await deps.tickets.getTicket(key);
        hooks.onTicket?.();
        return t;
      },
    },
    diffs: {
      diff: async (repo, number) => {
        const d = await deps.diffs.diff(repo, number);
        hooks.onDiff?.();
        return d;
      },
    },
    poster: deps.poster,
    ...(deps.budget ? { budget: deps.budget } : {}),
    ...(deps.maxContextChars ? { maxContextChars: deps.maxContextChars } : {}),
    ...(deps.checkout ? { checkout: deps.checkout } : {}),
    ...(deps.research ? { research: deps.research } : {}),
    ...(deps.integration ? { integration: deps.integration } : {}),
  });
  return {
    async draft(target, h = {}) {
      hooks = h;
      try {
        return await engine.review(target);
      } finally {
        hooks = {};
      }
    },
    async stage(input) {
      try {
        const a = await deps.sidecar.request<StageAnswer>('review/stage', { storagePath: deps.storagePath, key: input.key, repo: input.repo, prNumber: input.number, body: input.body, notAddressed: input.notAddressed, partly: input.partly });
        if (a.status === 'awaiting_approval' && a.decisionId) return { kind: 'staged', decisionId: a.decisionId };
        return { kind: a.status === 'blocked' ? 'blocked' : a.status === 'refused' ? 'refused' : 'error', message: a.message ?? `The draft was not staged (${a.status}).` };
      } catch (err) {
        return { kind: 'error', message: err instanceof Error ? err.message : String(err) };
      }
    },
    async discard(decisionId) {
      // Option 3 of the review popup is "Discard the draft": it authorises nothing (jobs-pipeline review/approval.rs).
      await deps.sidecar.request('decision/answer', { id: decisionId, answer: { kind: 'chosen', option: 3, why: 'discarded in the cockpit' } });
    },
    async post(decisionId, verdict) {
      try {
        if (verdict) {
          const v = await deps.sidecar.request<{ status: string; message?: string }>('review/verdict', { storagePath: deps.storagePath, decisionId, verdict: verdict.verdict, bare: verdict.bare === true });
          if (v?.status !== 'recorded') return { posted: false, message: `The verdict could not be stored with the draft (${v?.message ?? v?.status ?? 'no answer'}), so nothing was approved or posted.` };
        }
        // Option 1 of the review popup is "Post this draft as a comment review": the ledger row is the approval event.
        await deps.sidecar.request('decision/answer', { id: decisionId, answer: { kind: 'chosen', option: 1 } });
        const maxWaitMs = deps.postWait?.maxWaitMs ?? 90_000;
        const pollMs = deps.postWait?.pollMs ?? 500;
        const sleep = deps.postWait?.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
        const deadline = Date.now() + maxWaitMs;
        let held = false;
        for (;;) {
          const mine = (await engine.postApproved({ fresh: true })).find((o) => o.decisionId === decisionId);
          if (mine) return mine.posted ? { posted: true } : { posted: false, message: mine.error ?? NOT_POSTED };
          const state = await deps.sidecar.request<DraftState>('review/draftState', { storagePath: deps.storagePath, decisionId });
          if (state?.posted) return { posted: true };
          if (state?.posting) held = true;
          // Neither posted nor held by anyone, and never held: a sweep after the approval did not take it, so it is not authorised.
          else if (!held) return { posted: false, message: NOT_POSTED };
          if (Date.now() >= deadline) return { posted: false, message: `Another poster ${state?.posting ? 'is still posting' : 'took'} this review and it was not confirmed as posted within ${Math.round(maxWaitMs / 1000)} s. Check the pull request before trying again: it may be on GitHub already.` };
          await sleep(pollMs);
        }
      } catch (err) {
        return { posted: false, message: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
