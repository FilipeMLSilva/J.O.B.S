// Is a failed command "could not run here" (a tool, a simulator, a browser is missing) or a real failure? A leaf module: checks.ts and testRun.ts both use it,
// so it imports neither. The probes that start processes live in checks.ts. `vscode`-free.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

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

/** Left in a `node_modules` a failed install half filled (worktree.ts), so the next run installs again instead of taking the folder for installed. */
export const INSTALL_FAILED_MARK = join('node_modules', '.jobs-install-failed');

/** The install of this checkout failed and the command stopped on a package it does not have: nothing is known about the change. */
export function installMissing(root: string, output: string): string | undefined {
  // a package, never a relative path: a file the change itself does not have stays its failure
  const m = /(?:Cannot find (?:module|package)|Could not resolve(?: module)?|ERR_MODULE_NOT_FOUND[^\n]*) ['"](?![./]|[A-Za-z]:)([^'"\n]+)['"]/.exec(output);
  return m && existsSync(join(root, INSTALL_FAILED_MARK)) ? `the install in this worktree failed, so the package ${m[1]} is not there` : undefined;
}

/** A line a test runner prints for a test that ran and failed (narrower than the writer's excerpt: a bare `Error:` is not one). */
const TEST_FAILED_LINE = /^\s*(FAIL\b|●|✕|✗|✖|×|not ok\b|--- FAIL|FAILED\b|AssertionError|\d+ (failing|failed)\b|Tests?:\s.*\d+ failed)/m;

/** The program a suite command starts, read past `npx` / `bunx` and leading `VAR=value` words. */
export function programOfCommand(command: string): string {
  const words = command.trim().split(/\s+/).filter((w) => !/^[A-Z_][A-Z0-9_]*=/.test(w));
  const base = (w: string | undefined): string => (w ?? '').replace(/^.*[\\/]/, '').replace(/\.(cmd|exe|bat)$/i, '').toLowerCase();
  const first = base(words[0]);
  if ((first === 'npx' || first === 'bunx') && words.length > 1) return base(words.slice(1).find((w) => !w.startsWith('-')));
  return first;
}

/** What is missing when the suite could not run here, proven by the exit code or a probe; undefined for a real test failure. */
export async function unavailableReason(output: string, code: number | null, program: string, probe: SuiteProbe): Promise<string | undefined> {
  if (code === 127 || code === 126 || code === 9009) {
    // the shell names what it could not start (`sh: 1: jest: not found`); without that line, the tool is the program the command starts
    const named = /(?:^|:\s*)([\w@./-]+): (?:command )?not found\s*$/m.exec(output)?.[1] ?? /'([^'\r\n]+)' is not recognized as an internal/.exec(output)?.[1];
    const tool = named ?? (/^(?:npm|yarn|pnpm|bun|make|sh|bash)$/.test(program) ? undefined : program);
    return `a tool the suite needs is not installed${tool ? `: ${tool}` : ''}`;
  }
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
