// The PO hand-off: creating a Jira ticket for ad-hoc work is the ONE PO-mode write a Dev session may need. The Dev/PO mode
// lock stays intact; this is how the write happens inside it:
//
//   0. a decision that is still pending QUEUES the hand-off (see "Why it queues" below): it says what it is waiting for and
//      continues by itself once that decision is answered;
//   1. the approval port is asked once ("po-handoff"): a person says yes, or autonomous mode answers for them;
//   2. the session switches to PO mode through the unchanged `mode/set` (which refuses while a task runs or a decision is
//      pending, so a hand-off can never cut across other work);
//   3. `viewers/handoffBegin` checks the persisted mode really allows CreateStory, the kill switch, the input's shape and the
//      secret scan, and logs the start (a hash, never the text);
//   4. the ticket is created through the provenance-marked Jira writer, which accepts only a `po-handoff-create` approval;
//   5. `viewers/handoffEnd` logs the outcome, and the session returns to Dev mode whatever happened.
//
// Why it queues, and does not proceed even when the pending decision belongs to another ticket: the lock is about MODE, and it is
// global on purpose. `mode/set` counts every pending decision (the sidecar reads the store fresh from disk), because a Dev-mode
// decision was drafted under Dev rules and the person answers it expecting Dev rules. Letting the hand-off through for "another
// ticket" would mean teaching the lock about tickets, which weakens the one rule that keeps PO writes out of a Dev session. Waiting
// costs the person nothing but an answer they owe anyway, and the wait is bounded and never writes: no approval is asked, no mode
// is changed, until the store is empty. The approval is asked AFTER the wait, so it is always the last thing before the write.
//
// A failure at any step writes nothing further, asks for a sanitised breakage report, and still returns to Dev.

import type { ViewerApprovals } from './approvals.js';
import { withCriteriaSection, type CriteriaPlacement, type ViewerJira } from './jira.js';
import { ModeQueue, QUEUE_MAX_WAIT_MS, QUEUE_POLL_MS, queuedMessage, type PendingDecision } from './modeQueue.js';

export interface HandoffSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/**
 */
export interface TicketDraft {
  title: string;
  story: string;
  criteria: string[];
  /** The need behind the work, in the person's terms: the problem, who has it, what happens without the change. */
  why?: string;
  /** What changes, as someone using it would see it. */
  what?: string[];
  /** Foreseen edge cases and open points for refinement. */
  edgeCases?: string[];
  /** Where the work lives so far (one plain line, like "acme/app"). */
  repo?: string;
}

const list = (items: readonly string[] | undefined): string => (items ?? []).map((s) => `- ${s.trim()}`).join('\n');

/**
 * The description without the criteria: the story under What, then Why, What changes and the edge cases, each only when there is one.
 * The story has its own "## What" heading, as Why has (the description readers already take it).
 */
export function ticketBody(draft: TicketDraft): string {
  const parts = draft.story.trim() ? [`## What\n${draft.story.trim()}`] : [];
  if (draft.why?.trim()) parts.push(`## Why\n${draft.why.trim()}`);
  if (draft.what?.length) parts.push(`## What changes\n${list(draft.what)}`);
  if (draft.edgeCases?.length) parts.push(`## Edge cases to settle in refinement\n${list(draft.edgeCases)}`);
  if (draft.repo?.trim()) parts.push(`## Where the work is\nStarted as ad-hoc work in ${draft.repo.trim()}.`);
  return `${parts.join('\n\n')}\n`;
}

/** The whole text, criteria included as the section the review reads: what the approval shows and the secret scan checks. */
export function ticketDescription(draft: TicketDraft): string {
  return withCriteriaSection(ticketBody(draft), draft.criteria);
}

export type HandoffOutcome = { status: 'created'; key: string; criteria?: CriteriaPlacement } | { status: 'declined' | 'refused' | 'error' | 'queued'; message: string };

/** How long a queued hand-off waits for the decision(s) to be answered, and how often it looks (the shared queue's defaults). */
export const HANDOFF_QUEUE_POLL_MS = QUEUE_POLL_MS;
export const HANDOFF_QUEUE_MAX_WAIT_MS = QUEUE_MAX_WAIT_MS;
export { queuedMessage };

interface ModeAnswer {
  ok?: boolean;
  mode?: string;
  message?: string;
}

export class PoHandoff {
  constructor(
    private readonly deps: {
      sidecar: HandoffSidecar;
      storagePath: string;
      approvals: ViewerApprovals;
      jira: ViewerJira;
      trace: (line: string) => void;
      breakage?: (action: string, stage: string) => Promise<string | undefined>;
      now?: () => number;
      /** Said when the hand-off starts to wait for a pending decision (the editor shows it, the terminal prints it). */
      onQueued?: (message: string) => void;
      /** Test seams for the wait. */
      sleep?: (ms: number) => Promise<void>;
      pollMs?: number;
      maxWaitMs?: number;
    },
  ) {}

  private async fail(stage: string, message: string): Promise<HandoffOutcome> {
    const report = await this.deps.breakage?.('po-handoff-create', stage).catch(() => undefined);
    return { status: 'error', message: `${message}${report ? ` A breakage report was written to ${report}.` : ''}` };
  }

  /** Waits (bounded) until no decision is pending, through the shared mode-lock queue. Returns the decisions still pending when it gave up, or [] when it may go on. */
  private waitForDecisions(): Promise<PendingDecision[]> {
    const { sidecar, storagePath, trace, onQueued, sleep, pollMs, maxWaitMs, now } = this.deps;
    return new ModeQueue({ sidecar, storagePath, trace, label: 'po-handoff-create', who: 'Create ticket', ...(onQueued ? { onQueued } : {}), ...(sleep ? { sleep } : {}), ...(pollMs ? { pollMs } : {}), ...(maxWaitMs ? { maxWaitMs } : {}), ...(now ? { now } : {}) }).wait();
  }

  /**
   */
  async createTicket(projectKey: string, draft: TicketDraft, opts: { byPerson?: boolean } = {}): Promise<HandoffOutcome> {
    const { sidecar, storagePath } = this.deps;
    const description = ticketDescription(draft);
    const byPerson = opts.byPerson === true ? { byPerson: true } : {};
    const stillPending = opts.byPerson ? [] : await this.waitForDecisions();
    if (stillPending.length > 0) {
      this.deps.trace('[jobs-viewers] po-handoff-create: gave up waiting, nothing written');
      return { status: 'queued', message: `Still ${queuedMessage(stillPending)} Nothing was written and the mode did not change. Answer it, then choose Create ticket again.` };
    }
    const approval = await this.deps.approvals.request({
      kind: 'po-handoff-create',
      title: `Create the ticket "${draft.title}" in ${projectKey}`,
      detail: `Creating a ticket is a PO-mode action. J.O.B.S switches to PO mode for this one write, then returns to Dev mode.\n\nTitle: ${draft.title}\n\n${description}\nThe acceptance criteria go into the ticket's Acceptance Criteria field when Jira has one, else into the description as above.\nMarked "Written by J.O.B.S". Nothing is written until you approve.`,
      approveLabel: 'Create the ticket',
    });
    if (!approval) {
      this.deps.trace('[jobs-viewers] po-handoff-create: declined, nothing written');
      return { status: 'declined', message: 'Declined. No ticket was created and the mode did not change.' };
    }
    let before: string | undefined;
    try {
      before = (await sidecar.request<ModeAnswer>('mode/init', { storagePath })).mode;
      if (before !== 'po') {
        const switched = await sidecar.request<ModeAnswer>('mode/set', { mode: 'po', ...byPerson });
        if (!switched.ok) return { status: 'refused', message: `The switch to PO mode was refused, so nothing was written: ${switched.message ?? 'the mode lock holds'}` };
      }
    } catch (err) {
      return this.fail('approval', `Could not switch to PO mode: ${err instanceof Error ? err.message : String(err)}`);
    }
    let outcome: HandoffOutcome;
    let handoffId: string | undefined;
    try {
      const begun = await sidecar.request<{ status: string; message?: string; handoffId?: string }>('viewers/handoffBegin', { storagePath, projectKey, summary: draft.title, description });
      if (begun.status !== 'go' || !begun.handoffId) {
        outcome = { status: 'refused', message: begun.message ?? 'The hand-off was refused, so nothing was written.' };
      } else {
        handoffId = begun.handoffId;
        const runId = `viewer-handoff-${(this.deps.now ?? Date.now)().toString(36)}`;
        const placed: { at?: CriteriaPlacement } = {};
        const key = await this.deps.jira.create(approval, { projectKey, summary: draft.title, description: ticketBody(draft), criteria: draft.criteria, onPlaced: (w) => (placed.at = w) }, runId);
        await sidecar.request('viewers/handoffEnd', { storagePath, handoffId, ok: true, ...(key ? { issueKey: key } : {}) });
        handoffId = undefined;
        outcome = key ? { status: 'created', key, ...(placed.at ? { criteria: placed.at } : {}) } : await this.fail('create', 'Jira accepted the write but did not say the new ticket key. Check Jira for it.');
        if (key) this.deps.trace(`[jobs-viewers] po-handoff-create: created ${key} in ${projectKey}${approval.automatic ? ' (autonomous)' : ''} - run ${runId}`);
        if (key && placed.at) this.deps.trace(`[jobs-viewers] po-handoff-create: acceptance criteria ${placed.at.in === 'field' ? `in the field ${placed.at.field}` : `in the description: ${placed.at.why}`}`);
      }
    } catch (err) {
      if (handoffId) await sidecar.request('viewers/handoffEnd', { storagePath, handoffId, ok: false }).catch(() => undefined);
      this.deps.trace(`[jobs-viewers] po-handoff-create: failed - ${err instanceof Error ? err.message : String(err)}`);
      outcome = await this.fail('create', `The ticket was not created: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Back to Dev, whatever happened.
    if (before !== 'po') {
      try {
        const back = await sidecar.request<ModeAnswer>('mode/set', { mode: before ?? 'dev', ...byPerson });
        if (!back.ok) throw new Error(back.message ?? 'refused');
      } catch (err) {
        this.deps.trace(`[jobs-viewers] po-handoff-create: COULD NOT RETURN TO DEV MODE - ${err instanceof Error ? err.message : String(err)}`);
        const report = await this.deps.breakage?.('po-handoff-create', 'approval').catch(() => undefined);
        return { status: 'error', message: `The ticket step finished but J.O.B.S could not return to Dev mode (${err instanceof Error ? err.message : String(err)}). Switch mode with "J.O.B.S: Switch Mode (Dev/PO)".${report ? ` A breakage report was written to ${report}.` : ''}` };
      }
    }
    return outcome;
  }
}
