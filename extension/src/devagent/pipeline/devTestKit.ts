// A small kit for the Developer slot's tests: a plan with resolved toolsets, built the way the Planner's accepted plan is (`withToolsets`).
import { createsOf, resolvedSubPlans } from './developer.js';
import { withToolsets, type PlanCreate, type StructuredPlan, type SubPlan } from './planContract.js';

export function planForTest(capabilities: string[], creates: PlanCreate[] = [], over: Partial<StructuredPlan> = {}): StructuredPlan {
  return withToolsets({ plan: 'p', items: [{ id: 'i1', files: [{ path: 'src/a.ts' }], criterion: 1 }], criteriaMapping: [{ criterion: 1, items: ['i1'] }], capabilities, risks: [], ...(creates.length ? { creates } : {}), ...over });
}
export const effectiveSubPlan = (p: StructuredPlan): SubPlan => resolvedSubPlans(p)[0]!;
export const createsFor = (p: StructuredPlan): ReturnType<typeof createsOf> => createsOf(p, effectiveSubPlan(p));
