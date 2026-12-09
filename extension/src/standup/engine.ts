// C6 standup engine (the design notes Stage C): "standup summary and Jira
// worklog, each entry approved".
//
// Three steps, deliberately separate:
//  1. `standup()` asks the sidecar for the summary (`standup/summary`, built
//     from the local record, 0 model requests) and shows it. It posts nothing.
//  2. `logWork()` asks the sidecar to draft one worklog entry per ticket
//     (`standup/propose`), which raises ONE approval popup per entry. It
//     cannot post: it has no reference to the poster.
//  3. `postApproved()` asks the sidecar which drafts the human approved
//     (`standup/authorized`, read from the decision ledger) and posts exactly
//     those entries, one at a time. This is the only call to `poster.post`;
//     with no approval there is nothing to post.
//
// The sidecar owns every decision (the kill switch, the approval check, the
// not-twice rule); this file fetches and relays.

import { windowFor } from './window.js';
import { WORKLOG_DECISION_KIND } from './ports.js';
import type {
  ApprovedWorklog,
  AuthorizedAnswer,
  PeriodKind,
  ProposeAnswer,
  StandupDegradedGate,
  StandupSidecar,
  StandupUi,
  SummaryAnswer,
  WorklogWriter,
} from './ports.js';

export interface StandupEngineDeps {
  sidecar: StandupSidecar;
  degraded: () => StandupDegradedGate | undefined;
  ui: StandupUi;
  storagePath: string;
  writer: WorklogWriter;
  now: () => Date;
}

export type LogResult =
  | { kind: 'refused'; reason: string }
  | { kind: 'cancelled' }
  | { kind: 'awaiting_approval'; drafts: number }
  | { kind: 'nothing_to_log'; message: string }
  | { kind: 'error'; message: string };

export interface PostOutcome {
  decisionId: string;
  key: string;
  posted: boolean;
  error?: string;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class StandupEngine {
  private sweeping: Promise<PostOutcome[]> | undefined;

  constructor(private readonly deps: StandupEngineDeps) {}

  /** `J.O.B.S: Standup`. Shows the summary; posts nothing. */
  async standup(kind?: PeriodKind): Promise<SummaryAnswer | undefined> {
    const { sidecar, ui, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (refusal) {
      ui.warn(refusal);
      return undefined;
    }
    const period = kind ?? (await ui.pickPeriod('J.O.B.S: Standup'));
    if (!period) return undefined;
    const w = windowFor(period, this.deps.now());
    try {
      const answer = await sidecar.request<SummaryAnswer>('standup/summary', { storagePath, sinceMs: w.sinceMs, untilMs: w.untilMs, label: w.label });
      ui.showMarkdown(answer.text);
      return answer;
    } catch (err) {
      ui.error(`J.O.B.S: the standup failed. ${message(err)}`);
      return undefined;
    }
  }

  /** `J.O.B.S: Log work`. Drafts the entries and raises the approval popups. Posts nothing itself. */
  async logWork(kind?: PeriodKind): Promise<LogResult> {
    const { sidecar, ui, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar', 'mcp']);
    if (refusal) return { kind: 'refused', reason: refusal };
    const period = kind ?? (await ui.pickPeriod('J.O.B.S: Log work'));
    if (!period) return { kind: 'cancelled' };
    const w = windowFor(period, this.deps.now());
    try {
      // Entries approved earlier but never posted (e.g. the token prompt was dismissed) go first.
      await this.postApproved();
      const answer = await sidecar.request<ProposeAnswer>('standup/propose', { storagePath, sinceMs: w.sinceMs, untilMs: w.untilMs, label: w.label });
      if (answer.status === 'awaiting_approval' && answer.drafts.length > 0) {
        // A popup labelled as anything but a worklog would be audited and calibrated as the wrong decision.
        const mislabeled = answer.drafts.filter((d) => d.decision?.kind !== undefined && d.decision.kind !== WORKLOG_DECISION_KIND);
        if (mislabeled.length > 0) {
          const text = `The sidecar raised ${mislabeled.length} worklog popup(s) with the wrong decision kind (${mislabeled[0].decision?.kind}); update J.O.B.S.`;
          ui.error(`J.O.B.S: ${text}`);
          return { kind: 'error', message: text };
        }
        ui.approvalWaiting();
        return { kind: 'awaiting_approval', drafts: answer.drafts.length };
      }
      if (answer.status === 'refused') {
        return { kind: 'refused', reason: answer.message ?? 'The sidecar refused to draft worklog entries.' };
      }
      const text =
        answer.alreadyPosted && answer.alreadyPosted.length > 0
          ? `Everything recorded for ${w.label} was already logged (${answer.alreadyPosted.join(', ')}).`
          : (answer.message ?? 'Nothing to log for that period.');
      ui.info(`J.O.B.S: ${text}`);
      return { kind: 'nothing_to_log', message: text };
    } catch (err) {
      ui.error(`J.O.B.S: Log work failed. ${message(err)}`);
      return { kind: 'error', message: message(err) };
    }
  }

  /** Post every entry whose popup was answered "log". Returns what was attempted. */
  postApproved(): Promise<PostOutcome[]> {
    this.sweeping ??= this.sweep().finally(() => {
      this.sweeping = undefined;
    });
    return this.sweeping;
  }

  private async sweep(): Promise<PostOutcome[]> {
    const { sidecar, ui, storagePath } = this.deps;
    const refusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (refusal) return [];
    let answer: AuthorizedAnswer;
    try {
      answer = await sidecar.request<AuthorizedAnswer>('standup/authorized', { storagePath });
    } catch (err) {
      ui.error(`J.O.B.S: could not check which worklog entries were approved. ${message(err)}`);
      return [];
    }
    const outcomes: PostOutcome[] = [];
    for (const item of answer.authorized) {
      const approved = item as unknown as ApprovedWorklog;
      try {
        await this.deps.writer.write(approved);
        await sidecar.request('standup/posted', { storagePath, decisionId: item.decisionId });
        outcomes.push({ decisionId: item.decisionId, key: item.key, posted: true });
        ui.info(`J.O.B.S: logged ${item.timeSpent} on ${item.key} in Jira.`);
      } catch (err) {
        outcomes.push({ decisionId: item.decisionId, key: item.key, posted: false, error: message(err) });
        ui.error(`J.O.B.S: could not log ${item.timeSpent} on ${item.key}. ${message(err)}`);
      }
    }
    return outcomes;
  }
}
