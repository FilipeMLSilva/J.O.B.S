// `J.O.B.S: Show plan`: list the stored plans, pick one, render it. Plans are
// changed only by the pipeline through plan/apply; this view never edits.

import { listItemDetail, planMarkdown } from './format.js';
import type { PlanListItem, PlanPayload, PlanSidecar, PlanUi } from './ports.js';

export interface PlanEngineOptions {
  sidecar: PlanSidecar;
  ui: PlanUi;
  storagePath: string;
}

export class PlanEngine {
  constructor(private readonly options: PlanEngineOptions) {}

  /** Returns the markdown shown, or undefined when nothing was shown. Never throws. */
  async showPlan(ticketId?: string): Promise<string | undefined> {
    const { sidecar, ui, storagePath } = this.options;
    try {
      let id = ticketId;
      if (id === undefined) {
        const { plans } = await sidecar.request<{ plans: PlanListItem[] }>('plan/list', { storagePath });
        if (plans.length === 0) {
          ui.info('J.O.B.S: no plans yet. A plan is created when a ticket is run.');
          return undefined;
        }
        id = await ui.pick(
          'Show plan for which ticket?',
          plans.map((p) => ({ id: p.ticketId, label: p.ticketId, detail: listItemDetail(p) })),
        );
        if (id === undefined) return undefined;
      }
      const { plan } = await sidecar.request<{ plan: PlanPayload }>('plan/get', { storagePath, ticketId: id });
      const markdown = planMarkdown(id, plan);
      await ui.showMarkdown(`Plan ${id}`, markdown);
      return markdown;
    } catch (err) {
      ui.info(`J.O.B.S: could not show the plan: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }
}
