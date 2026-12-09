//the Tests step runs EVERY suite setup mapped for the repo (`jobs.checks.repos`), in full, each one's `build` first. A failure
// is sorted: the tests failed (the writer fixes them) or the suite could not run here (no simulator, no device, a tool missing: the person decides).
// The Checks step does not run again a suite that passed here on the same change (`changeFingerprint`).
// `vscode`-free.

import { createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { failureOf, fullRunOf, MAX_TEST_OUTPUT, probeRun, ranNoTests, updatesSnapshots, type CheckRunner } from './checks.js';
import { checkCommandRefusal, type SuiteConfig } from './checkTools.js';
import { commandRefusal, fsInspectEnv, readScripts } from './scriptSafety.js';

/** A device build (an app build for a simulator or a phone) takes longer than a unit run, so it gets at least this long. Constants only. */
export const DEVICE_BUILD_TIMEOUT_MS = 30 * 60_000;

/** How long each part of one suite may take: the build of a device suite gets the longer limit, everything else the caller's. */
export function suiteTimeouts(s: Pick<SuiteConfig, 'device'>, timeoutMs: number): { build: number; run: number } {
  return { build: s.device === true ? Math.max(timeoutMs, DEVICE_BUILD_TIMEOUT_MS) : timeoutMs, run: timeoutMs };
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
}

/**
 * "could not run here" is decided from STRUCTURED signals, never from a regex over the whole output:
 *  1. the exit code (127 / 126 / 9009: the shell could not start the program);
 *  2. a probe for a missing tool (`which` / `where`) for the suite's own program;
 *  3. a probe for a missing device or simulator (`xcrun simctl list devices booted`, `adb devices`);
 *  4. the runner's OWN known error (a Detox runtime error, a Playwright or Cypress browser that is not installed), only when no test ran and failed.
 * The output only says WHICH probe to make; it never decides alone. A failing test whose log mentions a device is a failed test.
 */
export interface SuiteProbe {
  /** The program is on the PATH. */
  tool(program: string): Promise<boolean>;
  /** Booted simulators (`ios`) or connected devices (`android`); undefined when the probing tool itself is missing. */
  devices(kind: 'ios' | 'android'): Promise<number | undefined>;
}

/** The real probes of this machine. Never throws, never shows a window. */
export const systemProbe: SuiteProbe = {
  async tool(program) {
    if (!/^[\w.-]+$/.test(program)) return false;
    return (await probeRun(process.platform === 'win32' ? 'where' : 'which', [program])).ok;
  },
  async devices(kind) {
    if (kind === 'ios') {
      const r = await probeRun('xcrun', ['simctl', 'list', 'devices', 'booted']);
      return r.ok ? r.out.split(/\r?\n/).filter((l) => /\(Booted\)/.test(l)).length : undefined;
    }
    const r = await probeRun('adb', ['devices']);
    return r.ok ? r.out.split(/\r?\n/).slice(1).filter((l) => /\tdevice\b/.test(l)).length : undefined;
  },
};

type Hint = { kind: 'tool' | 'ios' | 'android' | 'device' | 'runner'; what: string };
/** Which probe to make: the output names the problem, the probe proves it. */
const HINTS: { re: RegExp; hint: Hint }[] = [
  { re: /command not found|is not recognized as an internal or external command|: not found\b|ENOENT[^\n]*spawn/i, hint: { kind: 'tool', what: 'a tool the suite needs is not installed' } },
  { re: /xcrun: error|xcodebuild: error: Unable to find a destination|Unable to boot (the )?(device|simulator)|No (available|matching) simulators?|Failed to find (a )?(device|simulator)|simctl[^\n]*(error|failed)|CoreSimulatorService/i, hint: { kind: 'ios', what: 'no iOS simulator is available' } },
  { re: /adb: (device|no devices|command)|no devices\/emulators found|No emulators found|error: device (offline|not found|unauthorized)|ANDROID_(SDK_ROOT|HOME) is not set|SDK location not found/i, hint: { kind: 'android', what: 'no Android emulator or device is available' } },
  { re: /No (supported|connected) devices?|Unable to locate a development device|No devices found|maestro[^\n]*(no devices|not connected)|Appium[^\n]*(could not|unable to) (start|connect)|ECONNREFUSED[^\n]*4723/i, hint: { kind: 'device', what: 'no device is connected' } },
  { re: /DetoxRuntimeError[^\n]*(simulator|device|emulator|applesimutils|binary)|applesimutils[^\n]*(not found|not installed)|Failed to find .*\.app|app binary (was )?not found/i, hint: { kind: 'runner', what: 'Detox could not reach a device or the app build' } },
  { re: /Cannot connect to the Docker daemon|docker: (command )?not found|Is the docker daemon running/i, hint: { kind: 'runner', what: 'Docker is not running' } },
  // An Electron app that cannot start (Cypress's "bad option", its module API's "Could not find Cypress test run results") is not a missing install
  { re: /Cypress[^\n]*: bad option:|Could not find Cypress test run results|Cypress failed to start/i, hint: { kind: 'runner', what: 'the Cypress app could not start' } },
  { re: /Executable doesn't exist at[^\n]*(ms-playwright|chromium|firefox|webkit)|Please run the following command to download new browsers|Cypress (binary|verification)[^\n]*(missing|failed)|No version of Cypress is installed|Could not find Cypress/i, hint: { kind: 'runner', what: 'the test browser is not installed' } },
];

/** A line a test runner prints for a test that ran and failed (narrower than the writer's excerpt: a bare `Error:` is not one). */
const TEST_FAILED_LINE = /^\s*(FAIL\b|●|✕|✗|×|not ok\b|--- FAIL|FAILED\b|AssertionError|\d+ (failing|failed)\b|Tests?:\s.*\d+ failed)/m;

/** The program a suite command starts, read past `npx` / `bunx` and leading `VAR=value` words. */
export function programOfCommand(command: string): string {
  const words = command.trim().split(/\s+/).filter((w) => !/^[A-Z_][A-Z0-9_]*=/.test(w));
  const base = (w: string | undefined): string => (w ?? '').replace(/^.*[\\/]/, '').replace(/\.(cmd|exe|bat)$/i, '').toLowerCase();
  const first = base(words[0]);
  if ((first === 'npx' || first === 'bunx') && words.length > 1) return base(words.slice(1).find((w) => !w.startsWith('-')));
  return first;
}

/** What is missing when the suite could not run here, proven by the exit code or a probe; undefined for a real test failure. */
export async function unavailableReason(output: string, code: number | null, program: string, probe: SuiteProbe = systemProbe): Promise<string | undefined> {
  if (code === 127 || code === 126 || code === 9009) return 'a tool the suite needs is not installed';
  if (TEST_FAILED_LINE.test(output)) return undefined;
  const hit = HINTS.find((h) => h.re.test(output));
  if (!hit) return undefined;
  const m = hit.re.exec(output);
  const said = m ? ` (${m[0].trim().slice(0, 120)})` : '';
  try {
    switch (hit.hint.kind) {
      case 'tool': {
        // The program the output names, then the suite's own
        const named = /^(?:(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh: (?:line \d+: |\d+: )?)?([\w.+-]+): (?:command )?not found\b|command not found: ([\w.+-]+)/m.exec(output)?.slice(1).find(Boolean);
        for (const p of [named, program].filter((x): x is string => !!x)) if (!(await probe.tool(p))) return `${hit.hint.what}: ${p}${said}`;
        return undefined;
      }
      case 'ios': {
        const n = await probe.devices('ios');
        return n === undefined || n === 0 ? `${hit.hint.what}${said}` : undefined;
      }
      case 'android': {
        const n = await probe.devices('android');
        return n === undefined || n === 0 ? `${hit.hint.what}${said}` : undefined;
      }
      case 'device': {
        const [i, a] = [await probe.devices('ios'), await probe.devices('android')];
        return (i ?? 0) === 0 && (a ?? 0) === 0 ? `${hit.hint.what}${said}` : undefined;
      }
      case 'runner':
        return `${hit.hint.what}${said}`;
    }
  } catch {
    return undefined;
  }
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
  opts: { at?: string; trace?: (line: string) => void; probe?: SuiteProbe; parallel?: boolean } = {},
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
      if (b.code !== 0 || b.timedOut) {
        const missing = b.timedOut ? undefined : await unavailableReason(b.output, b.code, programOfCommand(s.build), probe);
        return missing
          ? { ...base, status: 'unavailable', detail: `the build \`${s.build}\`${at} could not run: ${missing}`, excerpt: tailLines(b.output, 1500) }
          : { ...base, status: 'failed', detail: `the build \`${s.build}\`${at} ${b.timedOut ? `did not finish within ${Math.round(limits.build / 1000)} s` : `exited with code ${b.code}`}`, excerpt: failureOf(b.output), tail: tailLines(b.output) };
      }
    }
    // A script that runs only uncommitted files' tests (`jest -o`) runs the whole suite here
    const full = fullRunOf(s.command, pkg);
    const command = full ?? s.command;
    opts.trace?.(`[jobs-devagent] tests ${s.kind}${at}: ${command}${full ? ' (the script runs only the tests of uncommitted files, so J.O.B.S runs them all)' : ''}`);
    const updating = updatesSnapshots(s.command, pkg);
    const r = await runner.run(command, root, limits.run, MAX_TEST_OUTPUT);
    const extra = updating ? { updating } : {};
    if (r.code === 0 && !r.timedOut && ranNoTests(r.output)) {
      return { ...base, ...extra, status: 'unavailable', detail: `${s.kind} \`${command}\`${at} ran no test at all, so it proves nothing (not a pass)`, excerpt: tailLines(r.output, 1500) };
    }
    if (r.code === 0 && !r.timedOut) {
      return { ...base, ...extra, status: 'passed', detail: `${s.kind} \`${s.command}\`${at}: passed`, tail: tailLines(r.output) };
    }
    const missing = r.timedOut ? undefined : await unavailableReason(r.output, r.code, programOfCommand(s.command), probe);
    if (missing) {
      return { ...base, ...extra, status: 'unavailable', detail: `${s.kind} \`${s.command}\`${at} could not run: ${missing}`, excerpt: tailLines(r.output, 1500) };
    }
    const how = r.timedOut ? `did not finish within ${Math.round(limits.run / 1000)} s and was stopped` : `exited with code ${r.code}`;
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
 * holds only for it.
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
