// No full real-window suite by accident. Full suites run in CI (.github/workflows/e2e.yml); locally a run must be targeted
// (--only F07,F09, or a single --part / --parts entry), or the person asks for everything with --full.
// Pure helpers (isTargeted, fullRunRefusal) so the rule is unit-tested; guardFullRun is the one call each e2e entry script makes first.

export const REFUSAL =
  'Full suites run in CI when a version is published (Actions > e2e). Locally run a targeted set with --only F07,F09, or pass --full to run everything here.';

const valueOf = (args, name) => {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length && !String(args[i + 1]).startsWith('--') ? String(args[i + 1]) : '';
};
const list = (v) => v.split(',').map((s) => s.trim()).filter(Boolean);

/** True when the argument set names a bounded piece of work: `--only X`, a single `--part X` (not `all`), or a single entry in `--parts`. */
export function isTargeted(args) {
  if (list(valueOf(args, '--only')).length > 0) return true;
  const part = valueOf(args, '--part');
  if (part && part !== 'all') return true;
  if (list(valueOf(args, '--parts')).length === 1) return true;
  return false;
}

/** The refusal text when this run is a FULL run that is not allowed here, else ''. CI (the CI env var set) and --full allow it. */
export function fullRunRefusal(args, env = process.env) {
  if (env.CI || args.includes('--full')) return '';
  if (isTargeted(args)) return '';
  return REFUSAL;
}

/** Called first by each e2e entry script: prints the refusal and exits 2 when a full run is not allowed. */
export function guardFullRun(args = process.argv.slice(2), env = process.env, exit = process.exit) {
  const why = fullRunRefusal(args, env);
  if (!why) return;
  console.error(why);
  exit(2);
}
