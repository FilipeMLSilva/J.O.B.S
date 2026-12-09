// GitHub lists only the checks
// that have reported on the head commit. A check the base branch REQUIRES that has not started yet (a workflow not triggered, waiting for
// approval, or queued elsewhere) is absent from that list, so "4 of 4 passed" read as passing while 5 required checks had never run. Every
// required check that has not reported is added as waiting (`conclusion: null`, `expected: true`), so the PR reads as pending, never passing.
// Pure; vscode-free.

export interface CheckLike {
  name: string;
  conclusion: string | null;
  /** A required check of the base branch that has not reported yet. */
  expected?: boolean;
}

/** The checks as reported, plus one waiting entry per required check that is not among them (matched by name, case-insensitively). */
export function withRequiredChecks<T extends CheckLike>(checks: readonly T[], required: readonly string[] | undefined): (T | CheckLike)[] {
  if (!required?.length) return [...checks];
  const seen = new Set(checks.map((c) => c.name.trim().toLowerCase()));
  const missing = [...new Set(required.map((r) => r.trim()).filter(Boolean))].filter((r) => !seen.has(r.toLowerCase()));
  return [...checks, ...missing.map((name) => ({ name, conclusion: null, expected: true }))];
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The required check names from a GraphQL `baseRef{branchProtectionRule{requiredStatusCheckContexts}}`. */
export function requiredFromGraphql(baseRef: unknown): string[] {
  const list = obj(obj(baseRef).branchProtectionRule).requiredStatusCheckContexts;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
}

/** The required check names from REST: `repos/{slug}/rules/branches/{branch}` (rulesets) and `.../branches/{branch}/protection/required_status_checks`. */
export function requiredFromRest(rules: unknown, protection: unknown): string[] {
  const fromRules = arr(rules)
    .filter((r) => str(r.type) === 'required_status_checks')
    .flatMap((r) => arr(obj(r.parameters).required_status_checks).map((c) => str(c.context)));
  const p = obj(protection);
  const fromProtection = [...(Array.isArray(p.contexts) ? p.contexts.map(str) : []), ...arr(p.checks).map((c) => str(c.context))];
  return [...new Set([...fromRules, ...fromProtection].filter(Boolean))];
}
