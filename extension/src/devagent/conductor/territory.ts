// The "plan territory" structural hardline. A writer or session of a sub-plan gets ONLY that sub-plan's toolset (the catalogue tools resolved by CODE from
// the capabilities the plan declared, `withToolsets`). A call outside it is refused here, in code, and recorded. There is no refusal branch to route through
// `hardlines.check`, so Warn cannot reach it (registry: STRUCTURAL id `plan-territory`).

import type { SubPlan } from '../pipeline/planContract.js';

export const PLAN_TERRITORY_ID = 'plan-territory';

export interface TerritoryRefusal {
  subPlan: string;
  tool: string;
  reason: string;
}

export interface Territory {
  readonly subPlan: string;
  /** The tool ids this sub-plan may use. */
  readonly tools: readonly string[];
  /** Is `tool` inside the territory? A refusal is recorded. */
  allows(tool: string): boolean;
  /** Runs `fn` only when `tool` is inside the territory; otherwise throws `TerritoryError` after recording it. */
  use<T>(tool: string, fn: () => Promise<T> | T): Promise<T>;
  refusals(): readonly TerritoryRefusal[];
}

export class TerritoryError extends Error {
  constructor(readonly refusal: TerritoryRefusal) {
    super(refusal.reason);
    this.name = 'TerritoryError';
  }
}

/** The territory of a sub-plan: exactly the tools of its stored toolset. A sub-plan with no toolset (the plan was never resolved) has NO tools: fail closed. */
export function territoryOf(sub: SubPlan, record?: (line: string) => void): Territory {
  const tools = [...new Set((sub.toolset?.tools ?? []).map((t) => t.id))];
  const refused: TerritoryRefusal[] = [];
  const refuse = (tool: string): TerritoryRefusal => {
    const r = { subPlan: sub.id, tool, reason: `${PLAN_TERRITORY_ID}: sub-plan ${sub.id} may use ${tools.length ? tools.join(', ') : 'no tools'}; ${tool} is outside its toolset, so it was refused` };
    refused.push(r);
    record?.(`[jobs-devagent] ${r.reason}`);
    return r;
  };
  const allows = (tool: string): boolean => (tools.includes(tool) ? true : (refuse(tool), false));
  return {
    subPlan: sub.id,
    tools,
    allows,
    async use(tool, fn) {
      if (!tools.includes(tool)) throw new TerritoryError(refuse(tool));
      return fn();
    },
    refusals: () => refused,
  };
}
