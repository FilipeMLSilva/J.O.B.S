// C9: `jobs.localDecisions.enabled` as a run-request param, the same way
// `live/budgetParams.ts` sends the budget limits. The sidecar's gate reads
// `localDecisions.enabled` (default off), so an off or absent setting sends
// nothing at all and every decision asks exactly as before.

export interface LocalDecisionParams {
  localDecisions?: { enabled: true };
}

export function localDecisionParams(read?: () => boolean): LocalDecisionParams {
  if (!read || read() !== true) return {};
  return { localDecisions: { enabled: true } };
}
