// `J.O.B.S: Refine story` (the design notes P4 + P5), the extension side:
// free of `vscode` so it is unit-tested with fakes; panel.ts is the
// production wiring. This class decides nothing about stories. It checks
// the things that must refuse the command *before* anything is asked
// (degraded, Dev mode, kill switch), then drives the sidecar's
// `po/refine*` methods: start or resume a session, show each stop through
// the popup, send the answer, and show the finished story. The sidecar
// re-checks mode and kill switch itself; these checks exist so the refusal
// is immediate and worded for the user.
//
// A dismissed stop leaves the session on disk in the sidecar: running the
// command again offers to resume it, which is also what a VS Code kill
// mid-stop looks like.

import { budgetParams } from '../live/budgetParams.js';
import { contextParams } from '../live/contextParams.js';
import type { BudgetLimits } from '../budget/ports.js';
import type { ExecMode } from '../wizard/types.js';
import type { DegradedGate, PoSidecar, PoUi } from './ports.js';
import type { OpenSession, PoComplete, PoState } from './types.js';
import type { PoStatePort, RefinePhaseId } from './actions/types.js';

/** The finished story's own sections (its structure, never chat text): the edge cases and the acceptance criteria it carries. */
export const storyHas = {
  edge: (t: string): boolean => /^\s*(?:#{1,6}\s*|\*{1,2})?edge cases?(?:\s|:|$)/im.test(t),
  accs: (t: string): boolean => /^\s*(?:#{1,6}\s*|\*{1,2})?(?:acceptance criteria|accs?)(?:\s|:|$)/im.test(t) || /^\s*[-*]?\s*\**given(?:\s|:|$)/im.test(t),
};

export interface RefineEngineDeps {
  sidecar: PoSidecar;
  degraded: () => DegradedGate | undefined;
  ui: PoUi;
  storagePath: string;
  workspaceRoot: () => string | undefined;
  /** `jobs.budget.*`, read per start (D5). */
  budget?: () => BudgetLimits;
  /** `jobs.context.maxChars` (D7), read per start. */
  maxContextChars?: () => number | undefined;
  /** Where the refinement's phases are reported (a ticket's Progress tab reads them). Used only when `refineStory` is given the ticket's key. */
  phases?: Pick<PoStatePort, 'noteRefinePhase'>;
}

export type RefineResult =
  | { kind: 'refused'; reason: string }
  | { kind: 'cancelled' }
  | { kind: 'paused'; sessionId: string }
  | { kind: 'complete'; result: PoComplete }
  | { kind: 'error'; message: string };

export class RefineEngine {
  private active = false;

  constructor(private readonly deps: RefineEngineDeps) {}

  get running(): boolean {
    return this.active;
  }

  /** The phases of the ticket being refined, `undefined` while no ticket is named (a story typed in has no ticket to hang rows on). */
  private key: string | undefined;

  private note(id: RefinePhaseId, status: 'running' | 'done' | 'failed', detail?: string): void {
    if (this.key && this.deps.phases) {
      try {
        this.deps.phases.noteRefinePhase(this.key, id, status, detail);
      } catch {
        // a phase that cannot be recorded never stops the refinement
      }
    }
  }

  async refineStory(opts: { key?: string } = {}): Promise<RefineResult> {
    const { sidecar } = this.deps;

    if (this.active) {
      return this.refuse('A story refinement is already in progress.');
    }

    const degradedRefusal = this.deps.degraded()?.refusalFor(['sidecar']);
    if (degradedRefusal) {
      return this.refuse(degradedRefusal);
    }

    this.active = true;
    // set only once this call is the running one: a refused concurrent call must not replace the running refinement's key
    this.key = opts.key?.trim().toUpperCase() || undefined;
    try {
      let mode: ExecMode;
      try {
        // `mode/init`: idempotent, and what opens the sidecar's mode store.
        mode = (await sidecar.request<{ mode: ExecMode }>('mode/init', { storagePath: this.deps.storagePath })).mode;
      } catch (err) {
        return this.refuse(`J.O.B.S could not confirm its mode, so nothing was started — ${errorText(err)}`);
      }
      if (mode !== 'po') {
        return this.refuse(
          'Refine story is a PO-mode command and J.O.B.S is in Dev mode, so nothing was started. Switch mode with "J.O.B.S: Switch Mode (Dev/PO)".',
        );
      }

      try {
        const stopped = (await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped;
        if (stopped) {
          return this.refuse('J.O.B.S is stopped (kill switch on), so nothing was started. Use "J.O.B.S: Resume" first.');
        }
      } catch (err) {
        return this.refuse(`J.O.B.S could not read the kill switch, so nothing was started — ${errorText(err)}`);
      }

      let begun: { state: PoState } | RefineResult;
      try {
        begun = await this.beginOrResume();
      } catch (err) {
        this.note('read', 'failed', errorText(err).slice(0, 120));
        return this.fail(err);
      }
      if ('kind' in begun) return begun;
      this.note('read', 'done');
      return await this.drive(begun.state);
    } finally {
      this.active = false;
      this.key = undefined;
    }
  }

  /** Offer to resume an unfinished session, otherwise start one from story text. */
  private async beginOrResume(): Promise<{ state: PoState } | RefineResult> {
    const { ui, sidecar, storagePath } = this.deps;

    const open = (await sidecar.request<{ sessions: OpenSession[] }>('po/refineList', { storagePath })).sessions;
    if (open.length > 0) {
      const choice = await ui.chooseResume(open);
      if (!choice) return { kind: 'cancelled' };
      if (choice.kind === 'resume') {
        this.note('read', 'running');
        const state = await sidecar.request<PoState>('po/refineNext', { storagePath, sessionId: choice.sessionId });
        return { state };
      }
    }

    const storyText = (await ui.pickStory())?.trim();
    if (!storyText) return { kind: 'cancelled' };
    this.note('read', 'running');
    const state = await sidecar.request<PoState>('po/refineStart', {
      storagePath,
      storyText,
      workspaceRoot: this.deps.workspaceRoot(),
      ...budgetParams(this.deps.budget),
      ...contextParams(this.deps.maxContextChars),
    });
    return { state };
  }

  private async drive(first: PoState): Promise<RefineResult> {
    const { ui, sidecar, storagePath } = this.deps;
    let state = first;
    try {
      for (;;) {
        if (state.status === 'refused') {
          return this.refuse(state.reason);
        }
        if (state.status === 'complete') {
          this.note('draft', 'done', `${state.progress.total} question${state.progress.total === 1 ? '' : 's'} answered`);
          // the finished story carries its own sections: a phase is done only when its section is there
          if (storyHas.edge(state.storyText)) this.note('edge', 'done');
          if (storyHas.accs(state.storyText)) this.note('accs', 'done');
          ui.showResult(state);
          return { kind: 'complete', result: state };
        }
        this.note('draft', 'running', `question ${state.progress.answered + 1} of ${state.progress.total}`);
        const answer = await ui.askQuestion(state.question, state.progress);
        if (!answer) {
          // honest, and no new status: the draft is waiting on the person, not running
          this.note('draft', 'running', `paused at question ${state.progress.answered + 1} of ${state.progress.total}`);
          ui.info(
            `J.O.B.S: paused at question ${state.progress.answered + 1} of ${state.progress.total}. Run "J.O.B.S: Refine story" again to resume.`,
          );
          return { kind: 'paused', sessionId: state.sessionId };
        }
        state = await sidecar.request<PoState>('po/refineAnswer', {
          storagePath,
          sessionId: state.sessionId,
          questionId: state.question.id,
          answer,
        });
      }
    } catch (err) {
      this.note('draft', 'failed', errorText(err).slice(0, 120));
      return this.fail(err);
    }
  }

  private refuse(reason: string): RefineResult {
    this.deps.ui.warn(reason);
    return { kind: 'refused', reason };
  }

  private fail(err: unknown): RefineResult {
    const message = errorText(err);
    this.deps.ui.error(`J.O.B.S: story refinement failed — ${message}`);
    return { kind: 'error', message };
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
