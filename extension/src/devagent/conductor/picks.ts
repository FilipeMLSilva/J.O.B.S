// The person's own per-step model or agent pick REPLACES the Planner's choice for a sub-plan (rule recorded in B8a, applied here).
// Pure: the pick source is a port (the 2.5.1 Agents screen will fill it); the lines are what the run's Activity says.

import { DEFAULT_PICK, effectiveSubPlans, type StructuredPlan, type SubPlan } from '../pipeline/planContract.js';

/** What the person has set for a step, per sub-plan. `undefined` or blank: no pick, the Planner's choice stands. */
export interface StepPicks {
  agent?(sub: SubPlan): string | undefined;
  model?(sub: SubPlan): string | undefined;
}

const clean = (v: string | undefined): string | undefined => (v !== undefined && v.trim() !== '' ? v.trim() : undefined);

/** The plan's sub-plans (a plan with none is ONE sub-plan) with the person's picks applied, and one Activity line per replaced choice. */
export function resolvePicks(plan: StructuredPlan, picks: StepPicks | undefined): { subs: SubPlan[]; lines: string[] } {
  const lines: string[] = [];
  const subs = effectiveSubPlans(plan).map((s) => {
    let out = s;
    for (const kind of ['agent', 'model'] as const) {
      const want = clean(picks?.[kind]?.(s));
      if (want === undefined || want === s[kind]) continue;
      lines.push(`sub-plan ${s.id}: your ${kind} pick ${want} replaces the Planner's ${s[kind] === DEFAULT_PICK ? 'default' : s[kind]}`);
      out = { ...out, [kind]: want };
    }
    return out;
  });
  return { subs, lines };
}

/** The sub-plans with the picks applied (a plan with none is one sub-plan "main"). */
export const pickOf = (plan: StructuredPlan, picks: StepPicks | undefined): SubPlan[] => resolvePicks(plan, picks).subs;

/** The plan as stored, with the picks applied: a plan with no sub-plans is left as it is (the conductor resolves its one sub-plan with `pickOf`). */
export function applyPersonPicks(plan: StructuredPlan, picks: StepPicks | undefined): { plan: StructuredPlan; lines: string[] } {
  const { subs, lines } = resolvePicks(plan, picks);
  return { plan: plan.subPlans ? { ...plan, subPlans: subs } : plan, lines };
}
