// E6 / M1 (the design notes Stage E): record which J.O.B.S tools and commands
// are used, in what context, and what the person corrected. Free of `vscode`.
//
// What leaves here is a tool id, a mode, the workspace folder (hashed and never
// stored by the sidecar: jobs-record's UsageEvent keeps only a salted hash), a
// request kind from a closed list, an outcome and a correction from a closed
// list. No prompt text, no tool input and no result text is ever read.
//
// Everything here is best effort: recording must never slow down, fail or
// change a tool call, so every error is swallowed.

export interface LearnSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** The kind of request each LM tool serves (closed list; matches jobs-record's `KINDS`). */
export const TOOL_KINDS: Readonly<Record<string, string>> = {
  jobs_reviewDraft: 'pr_review',
  jobs_storyCheck: 'story_check',
  jobs_planTicket: 'ticket_plan',
  jobs_secretScan: 'secret_scan',
  jobs_docsSearch: 'docs_search',
  jobs_inbox: 'inbox',
  jobs_archiveSearch: 'archive_search',
};

export type Correction = 'undo' | 'other_answer' | 'rejected_draft';

export interface UsageHost {
  /** `jobs.learn.enabled`. */
  enabled(): boolean;
  /** The first workspace folder, or undefined. Sent to the sidecar, which hashes it. */
  repo(): string | undefined;
  now(): number;
  log?(message: string): void;
}

const TRACE = /^\[jobs-lmtools\] (jobs_\w+) (ok|refused|failed)$/;

/** Commands that are about learning itself are not usage worth learning from. */
const IGNORED_COMMANDS = /^jobs\.(learnedPreferences|pauseLearning|resumeLearning)$/;

export class UsageRecorder {
  private ready: Promise<void> | undefined;
  private decisionLabels = new Map<string, string[]>();

  constructor(
    private readonly sidecar: LearnSidecar,
    private readonly storagePath: string,
    private readonly host: UsageHost,
  ) {}

  private init(): Promise<void> {
    this.ready ??= this.sidecar.request('learn/init', { storagePath: this.storagePath }).then(() => undefined);
    return this.ready;
  }

  private async send(tool: string, kind: string, outcome: string, correction?: Correction): Promise<void> {
    if (!this.host.enabled()) return;
    try {
      await this.init();
      let mode = 'any';
      try {
        mode = (await this.sidecar.request<{ mode: string }>('mode/get', {})).mode;
      } catch {
        // Mode unknown: record it as "any" rather than not at all.
      }
      await this.sidecar.request('learn/record', {
        tool,
        mode,
        repo: this.host.repo(),
        kind,
        outcome,
        correction,
        at: this.host.now(),
      });
    } catch (err) {
      this.host.log?.(`[jobs-learn] not recorded: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** One line from `LmToolDeps.trace`: `[jobs-lmtools] jobs_x ok|refused|failed`. */
  noteToolTrace(line: string): Promise<void> {
    const m = TRACE.exec(line);
    if (!m) return Promise.resolve();
    return this.send(m[1]!, TOOL_KINDS[m[1]!] ?? 'other', m[2]!);
  }

  noteCommand(id: string): Promise<void> {
    if (!id.startsWith('jobs.') || IGNORED_COMMANDS.test(id)) return Promise.resolve();
    return this.send(id, 'command', 'ok');
  }

  noteCorrection(correction: Correction, tool = 'jobs.correction', kind = 'command'): Promise<void> {
    return this.send(tool, kind, correction === 'rejected_draft' ? 'declined' : 'ok', correction);
  }

  /**
   * Watches sidecar traffic for the person's corrections, without changing it:
   * `decision/undoLast` is an undo; an "Other" answer to a popup or to a PO
   * question is an "Other" answer; a Discard answer to a popup is a rejected
   * draft. The labels come from the popup's own option list, seen in
   * `decision/list`; nothing from the answer text is read.
   */
  observe(method: string, params: unknown, result: unknown): void {
    try {
      if (method === 'decision/list') {
        const pending = (result as { pending?: { id: string; payload?: { options?: { label: string }[] } }[] })?.pending ?? [];
        for (const p of pending) this.decisionLabels.set(p.id, (p.payload?.options ?? []).map((o) => o.label));
        return;
      }
      const p = (params ?? {}) as { id?: string; answer?: { kind?: string; option?: number } };
      if (method === 'decision/undoLast') {
        void this.noteCorrection('undo', 'jobs.undoLast');
      } else if (method === 'po/refineAnswer' && (params as { answer?: { kind?: string } })?.answer?.kind === 'other') {
        void this.noteCorrection('other_answer', 'jobs.refineStory');
      } else if (method === 'decision/answer' && p.answer) {
        if (p.answer.kind === 'other') {
          void this.noteCorrection('other_answer', 'jobs.answerDecision');
        } else if (p.answer.kind === 'chosen' && p.id && typeof p.answer.option === 'number') {
          const label = this.decisionLabels.get(p.id)?.[p.answer.option - 1] ?? '';
          if (/discard|reject/i.test(label)) void this.noteCorrection('rejected_draft', 'jobs_reviewDraft', 'pr_review');
        }
      }
    } catch {
      // Observing must never disturb the call it watches.
    }
  }
}

/** Wrap `sidecar.request` so the recorder sees traffic. Returns the same object. */
export function observeSidecar<T extends LearnSidecar>(sidecar: T, recorder: UsageRecorder): T {
  const original = sidecar.request.bind(sidecar) as LearnSidecar['request'];
  sidecar.request = (async (method: string, params: unknown) => {
    const result = await original(method, params);
    if (!method.startsWith('learn/')) recorder.observe(method, params, result);
    return result;
  }) as T['request'];
  return sidecar;
}
