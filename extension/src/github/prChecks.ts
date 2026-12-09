// GitHub's `commits/<sha>/check-runs` lists EVERY
// run on the head commit, including a workflow started by hand (`workflow_dispatch`), on a timer or by an outside dispatch. Those are not the pull
// request's checks (GitHub's own PR view, the GraphQL `statusCheckRollup`, leaves them out). Their check suites are found through the commit's workflow
// runs (`actions/runs?head_sha=`) and dropped. A read that fails drops nothing. Pure apart from the one GET it is given.

type Json = Record<string, unknown>;

/** The workflow-run events that are not run for the pull request. */
export const NOT_FOR_THE_PR: ReadonlySet<string> = new Set(['workflow_dispatch', 'schedule', 'repository_dispatch']);

const obj = (v: unknown): Json => (v && typeof v === 'object' ? (v as Json) : {});
const arr = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : []);

/** The check suites of the commit's workflow runs that were not started for the pull request, from an `actions/runs` body. */
export function suitesNotForThePr(runsBody: unknown): Set<number> {
  const out = new Set<number>();
  for (const r of arr(obj(runsBody).workflow_runs)) {
    const id = Number(r.check_suite_id);
    if (Number.isInteger(id) && NOT_FOR_THE_PR.has(String(r.event))) out.add(id);
  }
  return out;
}

/** The check runs of a `check-runs` body that belong to the pull request. */
export function prCheckRuns(checkRunsBody: unknown, outside: ReadonlySet<number>): Json[] {
  const runs = arr(obj(checkRunsBody).check_runs);
  return outside.size ? runs.filter((c) => !outside.has(Number(obj(c.check_suite).id))) : runs;
}

/** The same `check-runs` body with only the pull request's runs (for callers that read the body as GitHub gives it). */
export function prCheckRunsBody(checkRunsBody: unknown, outside: ReadonlySet<number>): unknown {
  return outside.size ? { ...obj(checkRunsBody), check_runs: prCheckRuns(checkRunsBody, outside) } : checkRunsBody;
}

/** Reads the head commit's workflow runs once; a failed read is "none to drop". */
export async function readSuitesNotForThePr(get: (path: string) => Promise<{ body: unknown }>, slug: string, sha: string): Promise<Set<number>> {
  if (!sha) return new Set();
  try {
    return suitesNotForThePr((await get(`repos/${slug}/actions/runs?head_sha=${sha}&per_page=100`)).body);
  } catch {
    return new Set();
  }
}
