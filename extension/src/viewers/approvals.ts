// The viewers' one door to a human approval. Every human-in-the-loop write (a review post, a Jira assign and
// transition, the ticket-match confirm, the PO-handoff ticket create) asks here and nowhere else, and a write can only be
// built from the `Approved` this returns. This file never shows a modal of its own.
//
// The decision whether to ask is H1's approval port (`autonomy/approvals.ts`): it asks, or answers for the person in
// autonomous mode and records that it did, with every guard left outside it. `fromApprovalPort` is the production
// adapter over it. `fromConfirm` (the plain "ask, true only on yes" path every pipeline UI already has) stays for tests
// and as the fallback when no port is supplied. The one thing the port does not know is `jobs.adhoc.autoConfirmTicket`,
// the opt-in allow-all for the ticket match, so that is applied here, for that one kind, and traced.

import type { ApprovalAction, ApprovalPort } from '../autonomy/approvals.js';

export type WriteKind = 'review-post' | 'recheck-post' | 'jira-assign-start' | 'ticket-match' | 'po-handoff-create' | 'backlog-comment' | 'backlog-text';

export interface ApprovalRequest {
  kind: WriteKind;
  /** The first line of the prompt. */
  title: string;
  /** What exactly will be written. */
  detail: string;
  approveLabel: string;
  /** A guard on this very write: always asked, autonomy never answers it. */
  guard?: string;
  /** several ways to say yes (a review's verdict), J.O.B.S's proposal first: autonomous mode posts the first; the person picks any. */
  choices?: readonly { label: string; value: string }[];
}

declare const approvedBrand: unique symbol;

/** Proof that a person (or the autonomous switch) approved exactly this request. Only `ViewerApprovals.request` makes one. */
export interface Approved {
  readonly [approvedBrand]: true;
  readonly kind: WriteKind;
  readonly title: string;
  /** True when no prompt was shown (an opt-in allow-all, or autonomous mode): the trace says so. */
  readonly automatic: boolean;
  /** The choice approved (`ApprovalRequest.choices`), when there were choices. */
  readonly choice?: string;
}

export interface ViewerApprovals {
  /** Resolves to the approval, or `undefined` when declined or dismissed. */
  request(req: ApprovalRequest): Promise<Approved | undefined>;
  /** True when a write of this kind would run without a prompt (an opt-in allow-all, or autonomous mode). Never asks. */
  automatic?(kind: WriteKind): boolean;
}

/** The existing ask: true only on an explicit yes. */
export type ConfirmFn = (title: string, detail: string, approveLabel: string) => Promise<boolean>;
/** a modal with one button per choice: the index picked, undefined when none. */
export type ChooseFn = (title: string, detail: string, labels: readonly string[]) => Promise<number | undefined>;

export interface LegacyOptions {
  confirm: ConfirmFn;
  choose?: ChooseFn;
  /** `jobs.adhoc.autoConfirmTicket`: the ticket-match confirm runs without asking. Opt-in, off by default. */
  autoConfirmTicket?: () => boolean;
  trace?: (line: string) => void;
}

function make(req: ApprovalRequest, automatic: boolean, choice?: string): Approved {
  return { kind: req.kind, title: req.title, automatic, ...(choice !== undefined ? { choice } : {}) } as Approved;
}

/**
 * The person already answered this write on a J.O.B.S question (the refinement's Approve: "Post it"): their pick is the consent, so the write is
 * not asked again. Only for a write whose exact text that question showed.
 */
export function answeredOnQuestion(trace?: (line: string) => void): ViewerApprovals {
  return {
    async request(req) {
      trace?.(`[jobs-viewers] approval ${req.kind}: approved on its J.O.B.S question - ${req.title}`);
      return make(req, false);
    },
  };
}

/** The existing approval path as a viewer port. */
export function fromConfirm(opts: LegacyOptions): ViewerApprovals {
  return {
    automatic: (kind) => kind === 'ticket-match' && opts.autoConfirmTicket?.() === true,
    async request(req) {
      if (req.kind === 'ticket-match' && opts.autoConfirmTicket?.()) {
        opts.trace?.(`[jobs-viewers] approval ${req.kind}: automatic (jobs.adhoc.autoConfirmTicket is on) - ${req.title}`);
        return make(req, true);
      }
      if (req.choices?.length && opts.choose) {
        const i = await opts.choose(req.title, req.detail, req.choices.map((c) => c.label));
        const picked = i === undefined ? undefined : req.choices[i];
        opts.trace?.(`[jobs-viewers] approval ${req.kind}: ${picked ? `approved (${picked.value})` : 'declined'} - ${req.title}`);
        return picked ? make(req, false, picked.value) : undefined;
      }
      const yes = await opts.confirm(req.title, req.detail, req.choices?.[0]?.label ?? req.approveLabel);
      opts.trace?.(`[jobs-viewers] approval ${req.kind}: ${yes ? 'approved' : 'declined'} - ${req.title}`);
      return yes ? make(req, false, req.choices?.[0]?.value) : undefined;
    },
  };
}

/** The H1 action each kind of viewer write is asked as. Assign and transition are ONE question ("Assign to me and start"). */
export const ACTION_OF: Readonly<Record<WriteKind, ApprovalAction>> = {
  'review-post': 'review-post',
  'recheck-post': 'review-post',
  'jira-assign-start': 'jira-assign',
  'ticket-match': 'ticket-match',
  'po-handoff-create': 'po-handoff',
  'backlog-comment': 'jira-write',
  'backlog-text': 'jira-write',
};

export interface PortOptions {
  /** `jobs.adhoc.autoConfirmTicket`: the ticket-match confirm runs without asking. Opt-in, off by default. */
  autoConfirmTicket?: () => boolean;
  trace?: (line: string) => void;
}

/** The production adapter over H1's approval port. Autonomous mode is decided inside the port, never here. */
export function fromApprovalPort(port: ApprovalPort, opts: PortOptions = {}): ViewerApprovals {
  return {
    automatic: (kind) => port.covers(ACTION_OF[kind]) || (kind === 'ticket-match' && opts.autoConfirmTicket?.() === true),
    async request(req) {
      if (req.kind === 'ticket-match' && opts.autoConfirmTicket?.()) {
        opts.trace?.(`[jobs-viewers] approval ${req.kind}: automatic (jobs.adhoc.autoConfirmTicket is on) - ${req.title}`);
        return make(req, true);
      }
      const decision = await port.request({ action: ACTION_OF[req.kind], title: req.title, detail: req.detail, label: req.approveLabel, ...(req.guard ? { guard: req.guard } : {}), ...(req.choices ? { choices: req.choices } : {}) });
      opts.trace?.(`[jobs-viewers] approval ${req.kind}: ${decision.approved ? `approved${decision.choice ? ` (${decision.choice})` : ''}` : 'declined'} (${decision.how}) - ${req.title}`);
      return decision.approved ? make(req, decision.how !== 'asked', decision.choice) : undefined;
    },
  };
}

/** Use H1's port when there is one, else the plain ask. */
export function createViewerApprovals(opts: LegacyOptions & { port?: ApprovalPort }): ViewerApprovals {
  return opts.port ? fromApprovalPort(opts.port, { ...(opts.autoConfirmTicket ? { autoConfirmTicket: opts.autoConfirmTicket } : {}), ...(opts.trace ? { trace: opts.trace } : {}) }) : fromConfirm(opts);
}
