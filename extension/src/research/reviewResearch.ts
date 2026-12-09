// The `review` profile for the Review dispatch and the Review agent's handoff context. The criteria block comes from the SAME
// assembly as the pipeline's checker and the cockpit's Criteria tab (acceptance/assemble.ts via `criteria`). With no sources the function
// returns '' and the caller keeps its old request. Never throws. `vscode`-free.

import { criteriaBlock } from './profiles.js';
import type { ResearchSource, ResearchTicket } from './sources.js';
import { runResearch } from './step.js';

export interface ReviewResearchDeps {
  /** Called once per use. */
  sources: () => readonly ResearchSource[];
  /** The ticket's criteria lines from Stage A's assembly; `origin` says where they came from ("as written on the ticket", "confirmed by you", ...). */
  criteria?: (ticketKey: string) => Promise<{ lines: string[]; origin: string } | undefined>;
  trace: (line: string) => void;
}

export function reviewResearch(deps: ReviewResearchDeps): (ticket: ResearchTicket) => Promise<string> {
  return async (ticket) => {
    try {
      const list = deps.sources();
      if (list.length === 0) return '';
      const out = await runResearch(
        {
          profile: 'review',
          sources: () => list,
          extraBlocks: async () => {
            const c = await deps.criteria?.(ticket.key).catch(() => undefined);
            return c ? criteriaBlock(c.lines, c.origin) : [];
          },
          trace: deps.trace,
        },
        ticket,
      );
      return out.text;
    } catch {
      return '';
    }
  };
}
