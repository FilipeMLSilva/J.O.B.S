// The Checks step ran `yarn run build` as the typecheck. In that repository `build` is the manual release: it stashes
// the worktree, bumps the version and starts fastlane. It stopped on a missing config file; with the file present it would have bumped the version
// and started a build. Two rules, for every check command that runs a package.json script:
//   - the typecheck is a script NAMED like one (`typecheck`, `type-check`, `tsc`, `check-types`), or `npx tsc --noEmit` when the repository has a
//     tsconfig.json and its own tsc installed (npx then never downloads); never `build` or any other script (`typecheckFor`);
//   - a script that stashes, commits, pushes or resets git, bumps a version, publishes, releases or runs fastlane is never run as a check, nor is a
//     check whose script calls one (`scriptRefusal`).
// The refusal is in scriptInspect.ts and fails closed. No `vscode` import.

import { programOf, wordsOf, type PackageScripts } from './scriptInspect.js';

export const TYPECHECK_SCRIPTS: readonly string[] = ['typecheck', 'type-check', 'tsc', 'check-types', 'types:check', 'typecheck:all'];

const RUNNERS = /^(npm|pnpm|yarn|bun)$/;

export { commandRefusal, fsInspectEnv, readScripts, scriptRefusal, type InspectEnv, type PackageScripts } from './scriptInspect.js';

/** The package script a typecheck command runs (`yarn run build`, `yarn build`, `npm test`, `CI=1 yarn build`), or undefined. */
export function scriptOf(command: string, pkg: PackageScripts): string | undefined {
  const w = wordsOf(command.trim());
  while (w.length && /^[A-Za-z_]\w*=/.test(w[0]!)) w.shift();
  if (!RUNNERS.test(programOf(w[0] ?? ''))) return undefined;
  const name = w[1] === 'run' || w[1] === 'run-script' ? w[2] : w[1];
  return name && Object.prototype.hasOwnProperty.call(pkg.scripts, name) ? name : undefined;
}

export type TypecheckChoice = { command: string; note?: string } | { skip: string };

/**
 * The typecheck to run in a JavaScript checkout. A given command that runs a script NOT named like a typecheck (the generic `build`, which in some
 * repositories is the release) is replaced: a typecheck-named script, else the local `tsc --noEmit` when there is a tsconfig.json and a local tsc,
 * else nothing. Any other given command (not a package script: `cargo build`, `tsc --noEmit`, a typecheck script) stays.
 */
export function typecheckFor(given: string | undefined, pkg: PackageScripts | undefined, has: { tsconfig: boolean; localTsc: boolean }, pm = 'npm'): TypecheckChoice | undefined {
  if (!pkg) return given ? { command: given } : undefined;
  const script = given ? scriptOf(given, pkg) : undefined;
  if (given && (!script || TYPECHECK_SCRIPTS.includes(script))) return { command: given };
  const why = script ? `'${script}' is not a typecheck script, so it is not run as one` : '';
  const named = TYPECHECK_SCRIPTS.find((s) => Object.prototype.hasOwnProperty.call(pkg.scripts, s));
  if (named) return { command: `${pm} run ${named}`, ...(why ? { note: `${why}; the '${named}' script is` } : {}) };
  if (has.tsconfig && has.localTsc) return { command: 'npx tsc --noEmit', ...(why ? { note: `${why}; tsc --noEmit is` } : {}) };
  if (!given) return undefined;
  return { skip: `typecheck: ${why}, and there is no typecheck script and no local tsc with a tsconfig.json, so it is skipped` };
}
