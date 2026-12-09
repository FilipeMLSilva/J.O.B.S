// Refine a new backlog ticket in PO mode, and keep what it finds. `vscode`-free; the editor wires it in register.ts, the headless
// CLI in headless/src/viewers.ts, and the sandbox drives it through the CLI.
//
//   1. queue   While a decision is pending or a task runs, nothing happens: the refine says what it waits for and continues by
//              itself (the h16 queue, `viewers/modeQueue.ts`). It never interrupts Dev work.
//   2. check   It switches to PO mode through the unchanged `mode/set`, runs the existing PO story checker on the ticket's text
//              (`po/refineStart`: the detector, the model's proposals, the docs) and stores what it found against the ticket:
//              the ambiguities and the missing acceptance criteria. The session stays open, so "Refine story" resumes it.
//   3. back    It returns to the mode it found, whatever happened.
//   4. write   Jira gets a comment listing the open questions, and (once they are answered) the refined text, only through the
//              approval port: autonomous mode decides inside the port, and each write happens in PO mode (`viewers/handoffBegin`
//              checks the persisted mode, the kill switch and the secret scan first).
//
// A failure, or a fallback (no model answered, so the deterministic rules alone ran), writes a sanitised report with closed words.

import type { BudgetLimits } from '../budget/ports.js';
import { budgetParams } from '../live/budgetParams.js';
import { contextParams } from '../live/contextParams.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';
import { runResearch } from '../research/step.js';
import type { ResearchSource } from '../research/sources.js';
import type { Approved, ViewerApprovals } from '../viewers/approvals.js';
import type { BacklogJira } from '../viewers/jira.js';
import { ModeQueue, queuedMessage, type PendingDecision, type QueueSidecar } from '../viewers/modeQueue.js';
import type { BacklogStore } from './store.js';
import { techRefinementComment, type TechRefinement } from './techRefine.js';
import { badgeOf, markRefined, openCount, type Ambiguity, type BacklogRecord, type Badge } from './types.js';

export interface RefineTicketSource {
  getTicket(key: string): Promise<{ title: string; description?: string }>;
}

export interface BacklogRefinerDeps {
  sidecar: QueueSidecar;
  storagePath: string;
  store: BacklogStore;
  tickets: RefineTicketSource;
  approvals: ViewerApprovals;
  jira: BacklogJira;
  /** The Refine by Devs label (labels mode; undefined in statuses mode): the technical refinement takes it off once posted. */
  refineLabel?: () => string | undefined;
  trace: (line: string) => void;
  breakage?: (action: string, stage: string) => Promise<string | undefined>;
  /** Tells the person what happened (a follow-up toast in the editor, a line in the terminal). */
  announce: (key: string, text: string, tone: 'info' | 'good_news' | 'needs_you') => void;
  workspaceRoot?: () => string | undefined;
  budget?: () => BudgetLimits;
  maxContextChars?: () => number | undefined;
  /** The refine profile's research (comments, links, sub-tasks, archive, docs). `sources` is called once per refine. Absent or
   * empty: the old behaviour. The fenced text goes to `po/refineStart` as `research`, never into `storyText`. */
  research?: { sources: () => readonly ResearchSource[] };
  /** Said when the refine starts to wait for the lock. */
  onQueued?: (message: string) => void;
  now?: () => number;
  /** Test seams for the wait. */
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  maxWaitMs?: number;
}

export type RefineOutcome =
  | { status: 'refined'; key: string; open: number; ambiguities: number; missingAccs: number; fallback?: string; comment: 'posted' | 'declined' | 'failed' | 'none'; badge: Badge }
  | { status: 'queued' | 'refused' | 'error'; message: string };

export type WriteOutcome = { status: 'written'; key: string; /** What else happened (the Refine by Devs label taken off, or not). */ note?: string } | { status: 'declined' | 'nothing' | 'queued' | 'refused' | 'error'; message: string };

interface ModeAnswer {
  ok?: boolean;
  mode?: string;
  message?: string;
}

interface SnapshotQuestion {
  id: string;
  prompt: string;
  kind: string;
  answered: boolean;
}

interface Snapshot {
  status: 'open' | 'done' | 'missing';
  questions?: SnapshotQuestion[];
  storyText?: string;
}

interface StartState {
  status: 'awaiting_answer' | 'complete' | 'refused';
  sessionId?: string;
  reason?: string;
  modelAnswers?: number;
  budgetStop?: { reason?: string } | null;
}

const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const ACC_KIND = 'acceptance_criteria';
const toAmbiguity = ({ id, prompt, kind }: SnapshotQuestion): Ambiguity => ({ id, prompt, kind });

/** The comment that lists the open questions. No ticket text beyond the checker's own prompts. */
export function questionsComment(record: Pick<BacklogRecord, 'ambiguities' | 'missingAccs'>): string {
  const line = (a: Ambiguity): string => `- ${a.prompt}`;
  const parts = ['Questions to settle before development (found by the J.O.B.S backlog refinement):'];
  if (record.ambiguities.length > 0) parts.push('', 'Ambiguities:', ...record.ambiguities.map(line));
  if (record.missingAccs.length > 0) parts.push('', 'Missing acceptance criteria:', ...record.missingAccs.map(line));
  return parts.join('\n');
}

/** Re-reads a ticket's checker session and stores how many questions are still open (none once the session is finished). Best effort: on any failure the record stays as it was. */
export async function syncRecord(store: BacklogStore, sidecar: QueueSidecar, storagePath: string, key: string, now: () => number = Date.now): Promise<BacklogRecord | undefined> {
  const record = store.get(key);
  if (!record?.sessionId || openCount(record) === 0) return record;
  try {
    const snap = await sidecar.request<Snapshot>('po/refineSnapshot', { storagePath, sessionId: record.sessionId });
    if (snap.status === 'missing') return record; // a discarded session: keep what was last known
    const open = snap.status === 'open' ? (snap.questions ?? []).filter((q) => !q.answered) : [];
    const next: BacklogRecord = {
      ...record,
      ambiguities: open.filter((q) => q.kind !== ACC_KIND).map(toAmbiguity),
      missingAccs: open.filter((q) => q.kind === ACC_KIND).map(toAmbiguity),
      ...(open.length === 0 ? { resolvedAt: now() } : {}),
    };
    store.put(next);
    return next;
  } catch {
    return record;
  }
}

type PoWindow<T> = { result: T } | { blocked: { status: 'queued' | 'refused' | 'error'; message: string } };

export class BacklogRefiner {
  private readonly busy = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly deps: BacklogRefinerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** What the Ticket Viewer shows for a ticket. */
  badge(key: string): Badge {
    return badgeOf(this.deps.store.get(key));
  }

  private queue(who: string, waitMs?: number): ModeQueue {
    const { sidecar, storagePath, trace, onQueued, sleep, pollMs } = this.deps;
    const maxWaitMs = waitMs ?? this.deps.maxWaitMs;
    return new ModeQueue({ sidecar, storagePath, trace, label: 'backlog-refine', who, waitForTasks: true, now: this.now, ...(onQueued ? { onQueued } : {}), ...(sleep ? { sleep } : {}), ...(pollMs !== undefined ? { pollMs } : {}), ...(maxWaitMs !== undefined ? { maxWaitMs } : {}) });
  }

  private async report(action: 'backlog-refine' | 'backlog-write', stage: 'scan' | 'write' | 'approval'): Promise<string> {
    const path = await this.deps.breakage?.(action, stage).catch(() => undefined);
    return path ? ` A breakage report was written to ${path}.` : '';
  }

  /**
   * Runs `work` in PO mode: waits for the lock, switches, runs, and returns to the mode it found whatever happened. Returns the
   * work's result, or `{ blocked }` when the lock never opened or the switch was refused (nothing ran, nothing was written).
   */
  private async inPoMode<T>(who: string, work: () => Promise<T>, waitMs?: number): Promise<PoWindow<T>> {
    const { sidecar, storagePath, trace } = this.deps;
    const left: PendingDecision[] = await this.queue(who, waitMs).wait();
    if (left.length > 0) {
      trace('[jobs-viewers] backlog-refine: gave up waiting, nothing written');
      return { blocked: { status: 'queued', message: `Still ${queuedMessage(left)} Nothing ran and the mode did not change. Refine it again once that is done.` } };
    }
    let before: string | undefined;
    try {
      before = (await sidecar.request<ModeAnswer>('mode/init', { storagePath })).mode;
      if (before !== 'po') {
        const switched = await sidecar.request<ModeAnswer>('mode/set', { mode: 'po' });
        if (!switched.ok) return { blocked: { status: 'refused', message: `The switch to PO mode was refused, so nothing ran: ${switched.message ?? 'the mode lock holds'}` } };
      }
    } catch (err) {
      return { blocked: { status: 'error', message: `Could not switch to PO mode: ${msg(err)}${await this.report('backlog-refine', 'approval')}` } };
    }
    try {
      return { result: await work() };
    } finally {
      if (before !== 'po') {
        try {
          const back = await sidecar.request<ModeAnswer>('mode/set', { mode: before ?? 'dev' });
          if (!back.ok) throw new Error(back.message ?? 'refused');
        } catch (err) {
          trace(`[jobs-viewers] backlog-refine: COULD NOT RETURN TO ${(before ?? 'dev').toUpperCase()} MODE - ${msg(err)}`);
          this.deps.announce('', `J.O.B.S could not return to ${before ?? 'Dev'} mode (${msg(err)}). Switch with "J.O.B.S: Switch Mode (Dev/PO)".`, 'needs_you');
          await this.report('backlog-refine', 'approval');
        }
      }
    }
  }

  /** Reads the session's questions and stores the counts. A finished session means everything is answered. */
  sync(key: string): Promise<BacklogRecord | undefined> {
    return syncRecord(this.deps.store, this.deps.sidecar, this.deps.storagePath, key, this.now);
  }

  /**
   * "Answer the open questions": waits for the lock, switches to PO mode and STAYS there, so "Refine story" can resume the ticket's
   * open session. Leaving PO mode is the person's switch, as it is for any PO session.
   */
  async openPoSession(): Promise<{ ok: true } | { ok: false; message: string }> {
    const { sidecar, storagePath } = this.deps;
    const left = await this.queue('Answer the open questions').wait();
    if (left.length > 0) return { ok: false, message: `Still ${queuedMessage(left)} Nothing changed.` };
    try {
      const mode = (await sidecar.request<ModeAnswer>('mode/init', { storagePath })).mode;
      if (mode === 'po') return { ok: true };
      const switched = await sidecar.request<ModeAnswer>('mode/set', { mode: 'po' });
      return switched.ok ? { ok: true } : { ok: false, message: `The switch to PO mode was refused: ${switched.message ?? 'the mode lock holds'}` };
    } catch (err) {
      return { ok: false, message: `Could not switch to PO mode: ${msg(err)}` };
    }
  }

  /** The refine profile's research text for one ticket; '' when none is wired or nothing was found. Never throws. */
  private async researchText(key: string, title: string, description: string): Promise<string> {
    const research = this.deps.research;
    if (!research) return '';
    return (await runResearch({ profile: 'refine', sources: research.sources, trace: this.deps.trace }, { key, title, description })).text;
  }

  /**
   * The ambiguity finder for the "Double-check before starting" pass (Stage A). It REUSES the refine-first result when the ticket already
   * has one (its still-open questions, after a sync); otherwise it runs the same PO story checker once, reads its questions and discards the
   * session. It writes nothing (no record, no Jira comment) and never waits long: `undefined` means "could not run now" (work is pending, the
   * mode switch was refused, the checker failed), and the double-check carries on without it.
   */
  async findAmbiguities(key: string, storyText: string, waitMs = 15_000): Promise<{ prompt: string; kind: string }[] | undefined> {
    const { sidecar, storagePath, store, trace } = this.deps;
    const known = store.get(key);
    if (known) {
      const synced = (await this.sync(key)) ?? known;
      return [...synced.ambiguities, ...synced.missingAccs].map((a) => ({ prompt: a.prompt, kind: a.kind }));
    }
    const [firstLine = key, ...rest] = storyText.split('\n');
    const researchText = await this.researchText(key, firstLine, rest.join('\n'));
    const ran = await this.inPoMode(
      'Double-check',
      async () => {
        try {
          const state = await sidecar.request<StartState>('po/refineStart', {
            storagePath,
            storyText,
            ...(researchText ? { research: researchText } : {}),
            workspaceRoot: this.deps.workspaceRoot?.(),
            ...budgetParams(this.deps.budget),
            ...contextParams(this.deps.maxContextChars),
          });
          if (state.status === 'refused' || !state.sessionId) return undefined;
          const snap = await sidecar.request<Snapshot>('po/refineSnapshot', { storagePath, sessionId: state.sessionId }).catch(() => undefined);
          await sidecar.request('po/refineDiscard', { storagePath, sessionId: state.sessionId }).catch(() => undefined);
          if (!snap || snap.status === 'missing') return undefined;
          return (snap.status === 'open' ? (snap.questions ?? []) : []).filter((q) => !q.answered).map((q) => ({ prompt: q.prompt, kind: q.kind }));
        } catch (err) {
          trace(`[jobs-viewers] double-check ${key}: the story checker failed - ${msg(err)}`);
          return undefined;
        }
      },
      waitMs,
    );
    return 'blocked' in ran ? undefined : ran.result;
  }

  /** "Post questions to Jira...": the double-check's questions as a comment, ONLY through the approval port (the same gate as the refine-first comment). */
  async postDoubleCheckQuestions(key: string, text: string): Promise<WriteOutcome> {
    const trimmed = text.trim();
    if (!trimmed) return { status: 'nothing', message: `There are no open questions to post on ${key}.` };
    return this.write(
      key,
      'backlog-comment',
      { title: `Comment the double-check's questions on ${key}`, detail: `${trimmed}

Posted as a comment on ${key}, marked "Written by J.O.B.S". Nothing is written until you approve.`, label: 'Post the comment' },
      trimmed,
      (approved, runId) => this.deps.jira.comment(approved, key, trimmed, runId),
    );
  }

  /**
   * The developers' technical refinement (Dev mode's Refine), posted as ONE comment after the person approves it on J.O.B.S's own card.
   * Once it is on the ticket, the ticket counts as refined here (it leaves Needs refinement); declined, nothing changes.
   */
  async postTechnicalRefinement(t: TechRefinement, opts: { approvals?: ViewerApprovals } = {}): Promise<WriteOutcome> {
    const text = techRefinementComment(t);
    // The developers' part is done: the Refine by Devs label comes off under the same yes
    const label = this.deps.jira.removeLabel ? this.deps.refineLabel?.()?.trim() : undefined;
    let untagged = false;
    const out = await this.write(
      t.key,
      'backlog-comment',
      {
        approvals: opts.approvals,
        title: `Post the technical refinement on ${t.key}`,
        detail: `${text}\n\nPosted as a comment on ${t.key}, marked "Written by J.O.B.S"${label ? `, and the ${label} label comes off (the product owner is told it is refined and marks it Ready)` : ''}. Nothing is written until you approve.`,
        label: 'Post the refinement',
      },
      text,
      async (approved, runId) => {
        await this.deps.jira.comment(approved, t.key, text, runId);
        if (!label) return;
        try {
          await this.deps.jira.removeLabel!(approved, t.key, label, runId);
          untagged = true;
        } catch (err) {
          // the comment is posted: a label that could not come off is said, never a failed refinement
          this.deps.trace(`[jobs-viewers] tech-refine ${t.key}: posted, but the ${label} label could not be removed - ${msg(err)}`);
        }
      },
    );
    if (out.status === 'written' && label) return { ...out, note: untagged ? `The ${label} label is off: the product owner sees it as Refined and marks it Ready.` : `The ${label} label could not be removed: take it off in Jira.` };
    if (out.status === 'written') {
      try {
        this.deps.store.put(markRefined(this.deps.store.get(t.key), t.key, this.now()));
      } catch (err) {
        this.deps.trace(`[jobs-viewers] tech-refine ${t.key}: posted, but could not be marked refined - ${msg(err)}`);
      }
    }
    return out;
  }

  async refine(key: string): Promise<RefineOutcome> {
    const { sidecar, storagePath, store, trace } = this.deps;
    if (!TICKET_KEY_RE.test(key)) return { status: 'refused', message: `'${key}' is not a ticket key like ABC-123.` };
    if (this.busy.has(key)) return { status: 'refused', message: `${key} is already being refined.` };
    this.busy.add(key);
    try {
      let ticket: { title: string; description?: string };
      try {
        ticket = await this.deps.tickets.getTicket(key);
      } catch (err) {
        trace(`[jobs-viewers] backlog-refine ${key}: could not read the ticket - ${msg(err)}`);
        const text = `Could not read ${key}: ${msg(err)}${await this.report('backlog-refine', 'scan')}`;
        this.deps.announce(key, text, 'needs_you');
        return { status: 'error', message: text };
      }
      const storyText = `${ticket.title}\n\n${ticket.description ?? ''}`.trim();
      const researchText = await this.researchText(key, ticket.title, ticket.description ?? '');
      const ran = await this.inPoMode('Refine in PO mode', async (): Promise<{ record: BacklogRecord } | { error: string }> => {
        const previous = store.get(key)?.sessionId;
        if (previous) await sidecar.request('po/refineDiscard', { storagePath, sessionId: previous }).catch(() => undefined);
        let state: StartState;
        try {
          state = await sidecar.request<StartState>('po/refineStart', {
            storagePath,
            storyText,
            ...(researchText ? { research: researchText } : {}),
            workspaceRoot: this.deps.workspaceRoot?.(),
            ...budgetParams(this.deps.budget),
            ...contextParams(this.deps.maxContextChars),
          });
        } catch (err) {
          return { error: `The story checker failed: ${msg(err)}` };
        }
        if (state.status === 'refused' || !state.sessionId) return { error: `The story checker was refused: ${state.reason ?? 'no reason given'}` };
        const snap = await sidecar.request<Snapshot>('po/refineSnapshot', { storagePath, sessionId: state.sessionId }).catch(() => undefined);
        if (snap?.status !== 'open' && state.status !== 'complete') return { error: 'The checker started but its questions could not be read.' };
        const open = (snap?.questions ?? []).filter((q) => !q.answered);
        const fallback = state.budgetStop ? "the budget stopped the checker's model step" : (state.modelAnswers ?? 0) === 0 ? 'no model answered, so only the deterministic rules ran' : undefined;
        const prior = store.get(key);
        const record: BacklogRecord = {
          key,
          sessionId: state.sessionId,
          refinedAt: this.now(),
          ambiguities: open.filter((q) => q.kind !== ACC_KIND).map(toAmbiguity),
          missingAccs: open.filter((q) => q.kind === ACC_KIND).map(toAmbiguity),
          ...(open.length === 0 ? { resolvedAt: this.now() } : {}),
          ...(fallback ? { fallback } : {}),
          startChoices: prior?.startChoices ?? [],
          writes: prior?.writes ?? [],
        };
        try {
          store.put(record);
        } catch (err) {
          return { error: `The result could not be saved: ${msg(err)}` };
        }
        return { record };
      });
      if ('blocked' in ran) {
        this.deps.announce(key, ran.blocked.message, ran.blocked.status === 'queued' ? 'info' : 'needs_you');
        return ran.blocked;
      }
      if ('error' in ran.result) {
        trace(`[jobs-viewers] backlog-refine ${key}: failed - ${ran.result.error}`);
        const text = `${ran.result.error}${await this.report('backlog-refine', 'scan')}`;
        this.deps.announce(key, `${key} could not be refined: ${text}`, 'needs_you');
        return { status: 'error', message: text };
      }
      const record = ran.result.record;
      if (record.fallback) {
        trace(`[jobs-viewers] backlog-refine ${key}: fell back - ${record.fallback}`);
        await this.report('backlog-refine', 'scan'); // every fallback reports (the resilience rule)
      }
      trace(`[jobs-viewers] backlog-refine ${key}: ${record.ambiguities.length} ambiguities, ${record.missingAccs.length} missing acceptance criteria`);
      let comment: 'posted' | 'declined' | 'failed' | 'none' = 'none';
      if (openCount(record) > 0) comment = await this.postQuestions(record);
      const badge = badgeOf(store.get(key));
      this.deps.announce(
        key,
        openCount(record) === 0 ? `${key} is refined: the checker found nothing open.` : `${key}: ${badge.label}${record.fallback ? " (the checker's rules only)" : ''}. Resolve them with "Refine story" before development.`,
        openCount(record) === 0 ? 'good_news' : 'needs_you',
      );
      return { status: 'refined', key, open: openCount(record), ambiguities: record.ambiguities.length, missingAccs: record.missingAccs.length, ...(record.fallback ? { fallback: record.fallback } : {}), comment, badge };
    } finally {
      this.busy.delete(key);
    }
  }

  /** One Jira write inside the PO window: the approval first, then `handoffBegin`'s checks, the write, `handoffEnd`. */
  private async write(key: string, purpose: 'backlog-comment' | 'backlog-text', request: { title: string; detail: string; label: string; approvals?: ViewerApprovals | undefined }, text: string, call: (approved: Approved, runId: string) => Promise<void>): Promise<WriteOutcome> {
    const { sidecar, storagePath, trace } = this.deps;
    const approval = await (request.approvals ?? this.deps.approvals).request({ kind: purpose, title: request.title, detail: request.detail, approveLabel: request.label });
    if (!approval) {
      trace(`[jobs-viewers] ${purpose} ${key}: declined, nothing written`);
      return { status: 'declined', message: 'Declined. Nothing was written to Jira.' };
    }
    const projectKey = key.split('-')[0]!;
    const ran = await this.inPoMode('The Jira write', async (): Promise<WriteOutcome> => {
      let handoffId: string | undefined;
      try {
        const begun = await sidecar.request<{ status: string; message?: string; handoffId?: string }>('viewers/handoffBegin', { storagePath, projectKey, summary: key, description: text, purpose });
        if (begun.status !== 'go' || !begun.handoffId) return { status: 'refused', message: begun.message ?? 'The write was refused, so nothing was written.' };
        handoffId = begun.handoffId;
        const runId = `${purpose}-${key.toLowerCase()}-${this.now().toString(36)}`;
        await call(approval, runId);
        await sidecar.request('viewers/handoffEnd', { storagePath, handoffId, ok: true, issueKey: key });
        handoffId = undefined;
        trace(`[jobs-viewers] ${purpose} ${key}: written${approval.automatic ? ' (autonomous)' : ''} - run ${runId}`);
        return { status: 'written', key };
      } catch (err) {
        if (handoffId) await sidecar.request('viewers/handoffEnd', { storagePath, handoffId, ok: false }).catch(() => undefined);
        trace(`[jobs-viewers] ${purpose} ${key}: failed - ${msg(err)}`);
        return { status: 'error', message: `The Jira write failed: ${msg(err)}${await this.report('backlog-write', 'write')}` };
      }
    });
    const outcome: WriteOutcome = 'blocked' in ran ? ran.blocked : ran.result;
    const record = this.deps.store.get(key);
    if (record) {
      try {
        this.deps.store.put({ ...record, writes: [...record.writes, { at: this.now(), kind: purpose === 'backlog-comment' ? 'comment' : 'text', ok: outcome.status === 'written', how: approval.automatic ? 'autonomous' : 'asked' }] });
      } catch {
        // The write happened; only its note is lost.
      }
    }
    return outcome;
  }

  private async postQuestions(record: BacklogRecord): Promise<'posted' | 'declined' | 'failed'> {
    const text = questionsComment(record);
    const n = openCount(record);
    const out = await this.write(
      record.key,
      'backlog-comment',
      { title: `Comment the ${n} open question${n === 1 ? '' : 's'} on ${record.key}`, detail: `${text}\n\nPosted as a comment on ${record.key}, marked "Written by J.O.B.S". Nothing is written until you approve.`, label: 'Post the comment' },
      text,
      (approved, runId) => this.deps.jira.comment(approved, record.key, text, runId),
    );
    if (out.status === 'declined') return 'declined';
    if (out.status !== 'written') {
      this.deps.announce(record.key, `${record.key}: the comment was not posted. ${out.message}`, 'needs_you');
      return 'failed';
    }
    return 'posted';
  }

  /** Writes the refined story back to the ticket once every question is answered. Approval first; PO mode; marked. */
  async writeRefined(key: string): Promise<WriteOutcome> {
    const record = await this.sync(key);
    if (!record?.sessionId) return { status: 'nothing', message: `${key} has not been refined yet, so there is no refined text to write.` };
    const n = openCount(record);
    if (n > 0) return { status: 'nothing', message: `${key} still has ${n} open question${n === 1 ? '' : 's'}. Answer them with "Refine story" first.` };
    const snap = await this.deps.sidecar.request<Snapshot>('po/refineSnapshot', { storagePath: this.deps.storagePath, sessionId: record.sessionId }).catch(() => undefined);
    const text = snap?.status === 'done' ? snap.storyText?.trim() : undefined;
    if (!text) return { status: 'nothing', message: `The refined story for ${key} is not available: finish the refinement session first.` };
    return this.write(
      key,
      'backlog-text',
      { title: `Replace the description of ${key} with the refined story`, detail: `${text}\n\nThis replaces the ticket's description, marked "Written by J.O.B.S". Nothing is written until you approve.`, label: 'Write the refined story' },
      text,
      (approved, runId) => this.deps.jira.updateDescription(approved, key, text, runId),
    );
  }
}
