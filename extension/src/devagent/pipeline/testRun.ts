// The Tests step runs EVERY suite setup mapped for the repo (`jobs.checks.repos`), in full, each one's `build` first. A failure
// is sorted: the tests failed (the writer fixes them) or the suite could not run here (no simulator, no device, a tool missing: the person decides).
// The Checks step does not run again a suite that passed here on the same change (`changeFingerprint`).
// `vscode`-free.

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { baselineLine, judgeAgainstBase } from './testBaseline.js';
import { scopedE2e, scopePorts } from './e2eScope.js';
import { failureOf, fullRunOf, gitSync, MAX_TEST_OUTPUT, onlyObsoleteSnapshots, packageManagerOf, ranNoTests, suiteTimeoutMs, updatesSnapshots, withoutSnapshotUpdate, systemProbe, type CheckRunner } from './checks.js';
import { installMissing, programOfCommand, unavailableReason, type SuiteProbe } from './suiteUnavailable.js';
import { checkCommandRefusal, type SuiteConfig } from './checkTools.js';
import { commandRefusal, fsInspectEnv, readScripts } from './scriptSafety.js';

export { programOfCommand, systemProbe, unavailableReason, type SuiteProbe };

/** A device build (an app build for a simulator or a phone) takes longer than a unit run, so it gets at least this long. Constants only. */
export const DEVICE_BUILD_TIMEOUT_MS = 30 * 60_000;

/** How long each part of one suite may take: the build of a device suite gets the longer limit, everything else the caller's. */
export function suiteTimeouts(s: Pick<SuiteConfig, 'device' | 'timeoutSeconds'>, timeoutMs: number): { build: number; run: number } {
  const run = suiteTimeoutMs(s) ?? timeoutMs;
  return { build: s.device === true ? Math.max(run, DEVICE_BUILD_TIMEOUT_MS) : run, run };
}

export type SuiteStatus = 'passed' | 'failed' | 'unavailable' | 'refused';

export interface SuiteOutcome {
  kind: SuiteConfig['kind'];
  command: string;
  framework?: string;
  status: SuiteStatus;
  /** One line: what happened. */
  detail: string;
  /** `failed`: the failing part of the output (the failing suite's own error first). `unavailable`: what was missing. */
  excerpt?: string;
  /** `passed` / `failed`: the end of the output, for the validator to read what actually ran. */
  tail?: string;
  /** `jest -u` and the like: a snapshot mismatch cannot fail it. */
  updating?: string;
  /** `unavailable` because it hit the time limit (not a missing tool). */
  timedOut?: boolean;
  /** `unavailable` because the run itself was stopped (the kill switch): the run ends, it never goes on without the suite. */
  stopped?: boolean;
}

/** Files no test suite runs: CI workflows and actions, docs, images, repo metadata. */
const NOT_RUN_BY_SUITES = /^\.github\/|^\.gitlab-ci\.yml$|^\.circleci\/|^\.husky\/|(^|\/)docs?\/|\.(md|mdx|txt|rst|adoc|png|jpe?g|gif|svg|ico|webp)$|(^|\/)(LICENSE|CODEOWNERS|\.gitignore|\.editorconfig|\.gitattributes)$/i;

/** A change whose every file is one no suite runs needs no suite run. */
export const noSuiteCovers = (files: readonly string[]): boolean => files.length > 0 && files.every((f) => NOT_RUN_BY_SUITES.test(f.replace(/\\/g, '/').replace(/^\.\//, '')));

const tailLines = (s: string, max = 2500): string => (s.length <= max ? s : `... ${s.slice(-max)}`);

/** Runs every suite, in full, in order, each one's `build` first. Never stops early: the writer and the validator see the whole picture. */
export async function runTestSuites(
  suites: readonly SuiteConfig[],
  root: string,
  runner: CheckRunner,
  timeoutMs: number,
  opts: { at?: string; trace?: (line: string) => void; probe?: SuiteProbe; parallel?: boolean; /** Compare a failing unit or integration suite with the base branch, test by test. */ baseline?: boolean; /** The change's files and the ticket, for an E2E suite's `scope`. */ changed?: readonly string[]; ticketKey?: string; /** The ticket's words: a failing test they name counts even when the base fails it too. */ ticketText?: string } = {},
): Promise<SuiteOutcome[]> {
  const at = opts.at ? ` in ${opts.at}` : '';
  const pkg = readScripts(await fsp.readFile(join(root, 'package.json'), 'utf8').catch(() => undefined));
  const inspectEnv = fsInspectEnv(root);
  const probe = opts.probe ?? systemProbe;
  const runOne = async (s: SuiteConfig): Promise<SuiteOutcome> => {
    const base = { kind: s.kind, command: s.command, ...(s.framework ? { framework: s.framework } : {}) };
    // A build the policy refused when the suite was saved is named here, and the suite does not run without its build.
    if (s.refusedBuild) {
      return { ...base, status: 'refused', detail: `${s.kind} \`${s.command}\`${at}: its build \`${s.refusedBuild.command}\` was refused (${s.refusedBuild.why}), so the suite was not run` };
    }
    // The F1a inspector over the checkout's real files, as the Checks step uses (not the package-scripts-only form).
    const refusal = [s.build, s.command].filter((c): c is string => !!c).map((c) => ({ c, why: checkCommandRefusal(c) ?? commandRefusal(c, inspectEnv) })).find((x) => x.why);
    if (refusal) {
      return { ...base, status: 'refused', detail: `\`${refusal.c}\`${at}: refused (${refusal.why})` };
    }
    const limits = suiteTimeouts(s, timeoutMs);
    if (s.build) {
      opts.trace?.(`[jobs-devagent] tests ${s.kind} build${at}: ${s.build}`);
      const b = await runner.run(s.build, root, limits.build, MAX_TEST_OUTPUT);
      if (b.timedOut) {
        return { ...base, status: 'unavailable', timedOut: true, detail: `the build \`${s.build}\`${at} did not finish within ${Math.round(limits.build / 1000)} s (the time limit: raise \`timeout.checks.ms\` or the suite's \`timeoutSeconds\`)`, excerpt: tailLines(b.output, 1500) };
      }
      if (b.code !== 0) {
        const missing = b.timedOut ? undefined : await unavailableReason(b.output, b.code, programOfCommand(s.build), probe);
        return missing
          ? { ...base, status: 'unavailable', detail: `the build \`${s.build}\`${at} could not run: ${missing}`, excerpt: tailLines(b.output, 1500) }
          : { ...base, status: 'failed', detail: `the build \`${s.build}\`${at} ${b.timedOut ? `did not finish within ${Math.round(limits.build / 1000)} s` : `exited with code ${b.code}`}`, excerpt: failureOf(b.output), tail: tailLines(b.output) };
      }
    }
    // An E2E suite with a scope runs only the scenarios the change touches (e2eScope.ts); a refused scoped command runs the whole suite
    const scoped = s.kind === 'e2e' && s.scope && opts.changed ? await scopedE2e(s.scope, opts.changed, opts.ticketKey, scopePorts(root, gitSync)) : undefined;
    const narrowed = scoped && !checkCommandRefusal(scoped.command) && !commandRefusal(scoped.command, inspectEnv) ? scoped : undefined;
    if (narrowed) opts.trace?.(`[jobs-devagent] tests e2e${at}: only the scenarios of ${narrowed.why}: \`${narrowed.command}\``);
    // A suite that would update snapshots runs without the update when it can (checks.ts withoutSnapshotUpdate)
    const plain = narrowed ? narrowed.command : updatesSnapshots(s.command, pkg) ? withoutSnapshotUpdate(s.command, pkg, await packageManagerOf(root)) : undefined;
    // A script that runs only uncommitted files' tests (`jest -o`) runs the whole suite here
    const full = fullRunOf(plain ?? s.command, pkg);
    const command = full ?? plain ?? s.command;
    opts.trace?.(`[jobs-devagent] tests ${s.kind}${at}: ${command}${full ? ' (the script runs only the tests of uncommitted files, so J.O.B.S runs them all)' : ''}${plain ? ` (instead of \`${s.command}\`, which updates snapshots)` : ''}`);
    const updating = plain ? undefined : updatesSnapshots(s.command, pkg);
    const r = await runner.run(command, root, limits.run, MAX_TEST_OUTPUT);
    const extra = updating ? { updating } : {};
    // The kill switch and a deleted worktree are not test failures: no writer round may be spent on them
    if (r.stopped) return { ...base, ...extra, status: 'unavailable', stopped: true, detail: `${s.kind} \`${command}\`${at} was stopped by the kill switch`, excerpt: tailLines(r.output, 500) };
    if (r.missingCwd) return { ...base, ...extra, status: 'unavailable', detail: `${s.kind} \`${command}\`${at} could not run: the worktree folder is missing`, excerpt: tailLines(r.output, 500) };
    if (r.code !== 0 && r.code !== null && !r.timedOut && onlyObsoleteSnapshots(r.output)) {
      return { ...base, ...extra, status: 'passed', detail: `${s.kind} \`${s.command}\`${at}: passed (it exited ${r.code} only for obsolete snapshot files, a warning)`, tail: tailLines(r.output) };
    }
    if (r.code === 0 && !r.timedOut && ranNoTests(r.output)) {
      return { ...base, ...extra, status: 'unavailable', detail: `${s.kind} \`${command}\`${at} ran no test at all, so it proves nothing (not a pass)`, excerpt: tailLines(r.output, 1500) };
    }
    if (r.code === 0 && !r.timedOut) {
      return { ...base, ...extra, status: 'passed', detail: `${s.kind} \`${s.command}\`${at}: passed`, tail: tailLines(r.output) };
    }
    // A suite stopped at the time
    // limit is an environment limit, not a test failure. It goes to the person's "could not run here" question, never to a writer round.
    if (r.timedOut) {
      return { ...base, ...extra, status: 'unavailable', timedOut: true, detail: `${s.kind} \`${s.command}\`${at} did not finish within ${Math.round(limits.run / 1000)} s (the time limit: raise the \`timeout.checks.ms\` tunable or this suite's \`timeoutSeconds\` in jobs.checks.repos, or run it in CI)`, excerpt: failureOf(r.output), tail: tailLines(r.output) };
    }
    const missing = installMissing(root, r.output) ?? (await unavailableReason(r.output, r.code, programOfCommand(s.command), probe));
    if (missing) {
      return { ...base, ...extra, status: 'unavailable', detail: `${s.kind} \`${s.command}\`${at} could not run: ${missing}`, excerpt: tailLines(r.output, 1500) };
    }
    const how = r.timedOut ? `did not finish within ${Math.round(limits.run / 1000)} s and was stopped (raise \`timeout.checks.ms\` or the suite's \`timeoutSeconds\`)` : `exited with code ${r.code}`;
    // Only the failures the base branch does not have count against the change
    if (opts.baseline && s.kind !== 'e2e' && !r.timedOut) {
      const v = await judgeAgainstBase(gitSync, root, command, r.output, (c, cwd) => runner.run(c, cwd, limits.run, MAX_TEST_OUTPUT), opts.ticketText);
      opts.trace?.(`[jobs-devagent] tests ${s.kind}${at}: ${baselineLine(v)}`);
      if (v.kind === 'inherited') return { ...base, ...extra, status: 'passed', detail: `${s.kind} \`${s.command}\`${at}: passed against the base branch (${baselineLine(v)})`, tail: tailLines(r.output) };
      if (v.kind === 'new') return { ...base, ...extra, status: 'failed', detail: `${s.kind} \`${s.command}\`${at} ${how}: ${baselineLine(v)}`, excerpt: `${baselineLine(v, 30)}\n\n${failureOf(r.output)}`, tail: tailLines(r.output) };
    }
    return { ...base, ...extra, status: 'failed', detail: `${s.kind} \`${s.command}\`${at} ${how}`, excerpt: failureOf(r.output), tail: tailLines(r.output) };
  };
  // The E2E suites and the others run side by side (each group in order);
  // the outcomes keep the suites' order
  const e2e = suites.map((s, i) => [s, i] as const).filter(([s]) => s.kind === 'e2e');
  const rest = suites.map((s, i) => [s, i] as const).filter(([s]) => s.kind !== 'e2e');
  const out: SuiteOutcome[] = new Array(suites.length);
  if (opts.parallel && e2e.length && rest.length) {
    opts.trace?.(`[jobs-devagent] tests${at}: the E2E suite${e2e.length === 1 ? '' : 's'} and the other suites run side by side`);
    await Promise.all([e2e, rest].map(async (group) => {
      for (const [s, i] of group) out[i] = await runOne(s);
    }));
  } else for (const [i, s] of suites.entries()) out[i] = await runOne(s);
  return out;
}

/**
 * The worktree as it is now, as one hash: the change's files (path and content) and, with `worktree`, every other path git reports changed or untracked
 * (a lockfile, a config, a file another step wrote). The Checks step skips the suites that passed on this same state; a "go on without" decision
 * holds only for it (N4).
 */
export async function changeFingerprint(root: string, files: readonly string[], worktree: readonly string[] = []): Promise<string> {
  const h = createHash('sha1');
  for (const f of [...new Set([...files, ...worktree])].sort()) {
    h.update(`${f}\0`);
    h.update(await fsp.readFile(join(root, f)).catch(() => Buffer.from('\0gone')));
    h.update('\0');
  }
  return h.digest('hex');
}

/** What the writer is given when suites failed: each failing suite's command and its error, nothing else. */
export function testsFixTask(failed: readonly SuiteOutcome[], repoField: boolean): string {
  return [
    `The test suites of the repository were run in full after your tests were written, and ${failed.length === 1 ? 'one failed' : `${failed.length} failed`}. Your change is in the worktree (not committed yet).`,
    'Fix the cause: a test you wrote that is wrong (a wrong path, selector, import or expectation) is fixed; a file that has to go is a delete edit ({"path": "<file>", "delete": true}; deleting a TEST file asks the person first); a real failure of the change is fixed in the code. Do not skip, disable or weaken a test to make it pass, and do not update snapshots by hand to hide a difference.' +
      (repoField ? ' Give each edit its "repo" field.' : ''),
    ...failed.map((f, i) => `${i + 1}. ${f.detail}\n${f.excerpt ?? ''}`.trim()),
  ].join('\n\n');
}
