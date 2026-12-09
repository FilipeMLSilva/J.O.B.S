// C2 PR review engine (the design notes): "diff vs acceptance criteria, one
// batched draft review, posted only on approval".
//
// Two steps, deliberately separate:
//  1. `review()` reads the ticket and the diff, asks the sidecar for ONE
//     batched draft (`review/draft`, which asks the model once) and raises the
//     A7 popup. It cannot post: it has no reference to the poster.
//  2. `postApproved()` asks the sidecar which drafts the human approved
//     (`review/authorized`, read from the decision ledger) and posts exactly
//     those bodies. This is the only call to `poster.post`; with no approval
//     event there is nothing to post. Each draft is claimed (`review/claim`)
//     before the post, so two engines sweeping at once post it once.
//
// The sidecar owns every decision (mode lock, kill switch, secrets, criteria,
// the approval check); this file fetches and relays.

import type { BudgetLimits } from '../budget/ports.js';
import { budgetParams } from '../live/budgetParams.js';
import { contextParams } from '../live/contextParams.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';
import type { TicketSourcePort } from '../live/ports.js';
import { checkoutContext, type CheckoutReader } from './checkout.js';
import type { IntegrationEvidence } from './integration.js';
import { acceptanceFor } from '../devagent/pipeline/session.js';
import type { ApprovedReview, PrDiffPort, ReviewPoster } from './ports.js';

export interface ReviewSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

export interface ReviewDegradedGate {
  refusalFor(needs: ('sidecar' | 'mcp')[]): string | undefined;
}

export interface ReviewUi {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  /** A draft is waiting on the approval popup: point at it. */
  approvalWaiting(): void;
}

export interface ReviewEngineDeps {
  sidecar: ReviewSidecar;
  degraded: () => ReviewDegradedGate | undefined;
  ui: ReviewUi;
  storagePath: string;
  tickets: TicketSourcePort;
  diffs: PrDiffPort;
  poster: ReviewPoster;
  /** `jobs.budget.*` (D5), read per draft; sent so the sidecar's budget guard enforces them. */
  budget?: () => BudgetLimits;
  /** `jobs.context.maxChars` (D7), read per draft; sent as `maxContextChars` so the sidecar caps the model input. */
  maxContextChars?: () => number | undefined;
  /** J6: read-only access to the checkout(s); the draft is shown their path(s) and the current text of the files the diff touches. */
  checkout?: CheckoutReader;
  /** The criteria service (`criteriaFor`), so the draft path reviews against the same `acceptanceFor` criteria as Self-Review and the Criteria tab. */
  criteria?: (key: string) => Promise<{ lines: string[] }>;
  /** The `review` research profile as fenced text for the draft prompt ('' = none). Sent as `research`; never inside the ticket text or the diff. */
  research?: (ticket: { key: string; title: string; description: string }) => Promise<string>;
  /**
   */
  integration?: (pr: { repo: string; number: number; key: string; diff: string }) => Promise<IntegrationEvidence>;
}

export type ReviewResult =
  | { kind: 'refused'; reason: string }
  /** `body`: the drafted text the popup is about, for a viewer that shows the draft beside its approval. */
  | { kind: 'awaiting_approval'; decisionId: string; body?: string; counts?: CriteriaCounts }
  /** `draftOnly`: the text and nothing else. No decision, no stored draft, nothing to post. */
  | { kind: 'draft'; body: string }
  | { kind: 'nothing_drafted'; status: string; message: string }
  | { kind: 'error'; message: string };

export interface PostOutcome {
  decisionId: string;
  posted: boolean;
  error?: string;
}

interface DraftAnswer {
  status: string;
  body?: string;
  message?: string;
  decisionId?: string;
  /** The criteria the draft checked: met, not met, unclear (a staged review). */
  counts?: CriteriaCounts;
}

/** how the drafted review judged the ticket's criteria; J.O.B.S's proposed verdict comes from it. */
export interface CriteriaCounts {
  met: number;
  unmet: number;
  unclear: number;
}

interface AuthorizedAnswer {
  authorized: { decisionId: string; repo: string; number: number; body: string; runId: string; verdict?: ApprovedReview['verdict']; bare?: boolean }[];
  waiting: number;
  refused?: string;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const NOT_DRAFTED: Record<string, string> = {
  no_criteria: 'The ticket has no acceptance criteria, so there is nothing to review the diff against.',
  empty_diff: 'The pull request has no diff.',
  blocked: 'A probable secret is in the diff, so it was not sent to the model.',
  model_unavailable: 'The model is not available right now.',
  unreadable: 'The model answered in a way that could not be read. Nothing was drafted.',
  already_posted: 'This exact review was already posted.',
  budget_stopped: 'The model-request budget stopped the draft. Raise jobs.budget.* to go on.',
};

export class ReviewEngine {
  private sweeping: Promise<PostOutcome[]> | undefined;
  /** How many sweeps this engine has started (a fresh sweep waits for one numbered after its call). */
  private sweepSeq = 0;

  constructor(private readonly deps: ReviewEngineDeps) {}

  /** Draft one batched review for a PR and raise the approval popup. Posts nothing.
   * With `draftOnly` (E1, the agent-mode tool) nothing is raised either: the sidecar
   * stores no draft and creates no decision, and the text comes back as `kind: 'draft'`. */
  /** `ticket`: a pull request with no ticket is reviewed against criteria implied by itself (review/implicitCriteria.ts). */
  async review(target: { repo: string; number: number; key: string; ticket?: { title: string; description: string } }, opts: { draftOnly?: boolean } = {}): Promise<ReviewResult> {
    const { sidecar, ui, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar', 'mcp']);
    if (refusal) return { kind: 'refused', reason: refusal };
    if (!target.ticket && (!TICKET_KEY_RE.test(target.key) || target.key === 'TASK-0000')) {
      return { kind: 'refused', reason: `${target.key} is not a real ticket, so there are no acceptance criteria to review against.` };
    }
    try {
      const ticket = target.ticket ?? (await this.deps.tickets.getTicket(target.key));
      const diff = await this.deps.diffs.diff(target.repo, target.number);
      // No ticket: nothing in Jira to research.
      const research = target.ticket ? '' : ((await this.deps.research?.({ key: target.key, title: ticket.title, description: ticket.description }).catch(() => '')) ?? '');
      // the pull request's head in a temporary worktree; without it (or when it fails) the workspace checkout as before.
      const evidence = this.deps.integration ? await this.deps.integration({ repo: target.repo, number: target.number, key: target.key, diff }).catch(() => undefined) : undefined;
      const context = evidence
        ? { checkoutRoots: evidence.checkoutRoots, checkoutFiles: evidence.checkoutFiles, integration: evidence.integration }
        : this.deps.checkout
          ? await checkoutContext(this.deps.checkout, diff)
          : {};
      // The same assembly as the pipeline and the in-depth review; none found: the sidecar reads the ticket text as before.
      const criteria = await acceptanceFor({ ...(this.deps.criteria ? { criteria: this.deps.criteria } : {}) }, target.key, ticket, { titleFallback: false });
      const answer = await sidecar.request<DraftAnswer>('review/draft', {
        storagePath,
        key: target.key,
        repo: target.repo,
        prNumber: target.number,
        prTitle: `[${target.key}] ${ticket.title}`,
        ticketTitle: ticket.title,
        ticketDescription: ticket.description,
        diff,
        ...(research ? { research } : {}),
        ...(criteria.length > 0 ? { criteria } : {}),
        ...(opts.draftOnly ? { draftOnly: true } : {}),
        ...context,
        ...budgetParams(this.deps.budget),
        ...contextParams(this.deps.maxContextChars),
      });
      if (opts.draftOnly && answer.status === 'draft_only' && answer.body) {
        return { kind: 'draft', body: answer.body };
      }
      if (!opts.draftOnly && answer.status === 'awaiting_approval' && answer.decisionId) {
        ui.approvalWaiting();
        return { kind: 'awaiting_approval', decisionId: answer.decisionId, ...(answer.body ? { body: answer.body } : {}), ...(answer.counts ? { counts: answer.counts } : {}) };
      }
      if (answer.status === 'refused') {
        return { kind: 'refused', reason: answer.message ?? 'The sidecar refused to draft a review.' };
      }
      const text = NOT_DRAFTED[answer.status] ?? answer.message ?? 'No review was drafted.';
      ui.warn(text);
      return { kind: 'nothing_drafted', status: answer.status, message: text };
    } catch (err) {
      ui.error(`J.O.B.S: the review failed. ${message(err)}`);
      return { kind: 'error', message: message(err) };
    }
  }

  /** Post every draft whose popup was answered "post". Returns what was posted.
   * `fresh`: a sweep that starts after this call, never one already in flight. */
  postApproved(opts: { fresh?: boolean } = {}): Promise<PostOutcome[]> {
    if (opts.fresh) return this.freshSweep();
    if (!this.sweeping) {
      this.sweepSeq++;
      this.sweeping = this.sweep().finally(() => {
        this.sweeping = undefined;
      });
    }
    return this.sweeping;
  }

  private async freshSweep(): Promise<PostOutcome[]> {
    const after = this.sweepSeq;
    for (;;) {
      const sweep = this.postApproved();
      if (this.sweepSeq > after) return sweep;
      await sweep.catch(() => undefined);
    }
  }

  private async sweep(): Promise<PostOutcome[]> {
    const { sidecar, ui, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (refusal) return [];
    let answer: AuthorizedAnswer;
    try {
      answer = await sidecar.request<AuthorizedAnswer>('review/authorized', { storagePath });
    } catch (err) {
      ui.error(`J.O.B.S: could not check which reviews were approved. ${message(err)}`);
      return [];
    }
    const outcomes: PostOutcome[] = [];
    for (const item of answer.authorized) {
      const approved = item as unknown as ApprovedReview;
      const decisionId = item.decisionId;
      let claim: { status?: string } | undefined;
      try {
        claim = await sidecar.request<{ status?: string }>('review/claim', { storagePath, decisionId });
      } catch (err) {
        outcomes.push({ decisionId, posted: false, error: `could not claim the review for posting. ${message(err)}` });
        ui.error(`J.O.B.S: could not post the review on ${item.repo}#${item.number}. ${message(err)}`);
        continue;
      }
      if (claim?.status !== 'claimed') continue;
      try {
        await this.deps.poster.post(approved);
      } catch (err) {
        await sidecar.request('review/release', { storagePath, decisionId }).catch(() => undefined);
        outcomes.push({ decisionId, posted: false, error: message(err) });
        ui.error(`J.O.B.S: could not post the review on ${item.repo}#${item.number}. ${message(err)}`);
        continue;
      }
      // It is on GitHub now. A failed record keeps the claim, so nothing posts it again until the claim goes stale.
      await sidecar.request('review/posted', { storagePath, decisionId }).catch((err) => ui.warn(`J.O.B.S: the review on ${item.repo}#${item.number} was posted but could not be recorded. ${message(err)}`));
      outcomes.push({ decisionId, posted: true });
      ui.info(`J.O.B.S: posted the review on ${item.repo}#${item.number}${item.verdict && item.verdict !== 'comment' ? ` (${item.verdict})` : ' as a comment'}.`);
    }
    return outcomes;
  }
}
