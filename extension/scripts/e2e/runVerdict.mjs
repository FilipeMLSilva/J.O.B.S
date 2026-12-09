// The verdict of a portfolio run. A run that executed 0 features proved nothing and must not be green. Pure helper (test/regression/e2e_run_verdict.test.ts).

/** The failure message when the run executed no feature at all, else ''. `rows` are the per-part results of e2e-all (each has `features`). */
export function zeroFeatureFailure(rows) {
  const n = rows.reduce((a, r) => a + r.features.length, 0);
  return n === 0 ? `E2E FAILED: the run executed 0 features across ${rows.length} part(s); a run that checked nothing is not a pass (see each part's run.log).` : '';
}

/** The process exit code of a portfolio run. */
export function exitCode({ fail, broken }, rows) {
  return fail || broken || zeroFeatureFailure(rows) ? 1 : 0;
}
