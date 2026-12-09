// `J.O.B.S: Local decisions`: read-only view of the local decision model's
// per-kind status. It retrains from the ledger first (rlcd/retrain) so the
// numbers are current. The on/off switch is the `jobs.localDecisions.enabled`
// setting; this view never changes it.

import { statusMarkdown } from './format.js';
import type { RlcdSettings, RlcdSidecar, RlcdStatus, RlcdUi, UndoResult } from './ports.js';

export interface RlcdEngineOptions {
  sidecar: RlcdSidecar;
  ui: RlcdUi;
  settings: RlcdSettings;
  storagePath: string;
}

export class RlcdEngine {
  constructor(private readonly options: RlcdEngineOptions) {}

  /** Returns the markdown shown, or undefined when nothing was shown. Never throws. */
  async show(): Promise<string | undefined> {
    const { sidecar, ui, settings, storagePath } = this.options;
    try {
      const enabled = settings.enabled();
      const status = await sidecar.request<RlcdStatus>('rlcd/retrain', { storagePath, enabled });
      const markdown = statusMarkdown({ ...status, enabled });
      await ui.showMarkdown('Local decisions', markdown);
      if (status.lastAutomatic) {
        ui.info(`The latest automatic decision (${status.lastAutomatic.ticketId}) can be taken back.`, {
          label: 'Undo last automatic decision',
          run: () => {
            this.undoLast().catch(() => undefined);
          },
        });
      }
      return markdown;
    } catch (err) {
      ui.info(`J.O.B.S: could not read local decision status: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /**
   * `J.O.B.S: Undo last automatic decision`: the sidecar writes an
   * `outcome: "undone"` ledger row (C9 trains on it as a wrong pick) and puts
   * the popup back when the run can still use it. Never throws.
   */
  async undoLast(): Promise<UndoResult | undefined> {
    const { sidecar, ui, storagePath } = this.options;
    try {
      // Idempotent: opens the decision stores if this session has not yet.
      await sidecar.request('decision/init', { storagePath });
      const result = await sidecar.request<UndoResult>('decision/undoLast', {});
      ui.info(result.message);
      if (result.undone && result.reRaised) await ui.refreshDecisions();
      return result;
    } catch (err) {
      ui.info(`J.O.B.S: could not undo the last automatic decision: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
