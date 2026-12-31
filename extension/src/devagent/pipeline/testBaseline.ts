// A failing test suite is compared, test by test, with the same command at the merge-base of HEAD and the default branch.
// The base run is made once per repository, command and base commit (cached), in a throwaway worktree (typecheckBase.ts runAtBase). Only failures the
// base does not have count against the change; the ones it has are said as "already failing on the base". Pure parsing plus that one port; no `vscode`.

import { baseShaOf, runAtBase, type GitFn, type RunInDir } from './typecheckBase.js';

/** How the runners that print no `FAIL <file>` line name a failing test. */
const TITLED: readonly RegExp[] = [
  /^\s*✖ (.+?) \([\d.]+ ?m?s\)$/, // node:test, spec reporter
  /^\s*not ok \d+ (?:- )?(.+?)(?: # (?:time|duration).*)?$/, // TAP
  /^\s+\d+\) (.+?)$/, // Mocha, Playwright
  /^\d+\) (\S+::\S+.*)$/, // PHPUnit
  /^rspec (\S+ # .+)$/,
  /^test (\S+) \.\.\. FAILED$/, // Cargo
  /^(\S.* > .+) FAILED$/, // Gradle
  /^\s+Failed (\S.*?) \[[^\]]+\]$/, // .NET
  /^Test Case '(.+?)' failed \(/, // Xcode
  /^✘? ?Test (.+?) failed after /, // Swift Testing
];

/**
 * The failing tests a run names, as stable ids: Jest/Vitest `file › suite › test` (or `file: suite failed to run`), pytest `file::test`, Go `TestName`,
 * and, for the runners without a file on the line, the title alone: node:test, TAP, Mocha, Playwright, PHPUnit, RSpec, Cargo, Gradle, .NET and Xcode.
 * Empty when the output names none (then no comparison is made).
 */
export function failingTestIds(output: string): string[] {
  const ids = new Set<string>();
  let file = '';
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
    const fail = /^\s*FAIL\s+(\S+)/.exec(line);
    if (fail) {
      file = fail[1]!;
      // Vitest names the test on the same line: `FAIL  src/a.test.ts > suite > test`
      const rest = line.slice(line.indexOf(file) + file.length).replace(/^\s*>\s*/, '').trim();
      if (rest) ids.add(`${file} › ${rest.replace(/\s*>\s*/g, ' › ')}`);
      continue;
    }
    const bullet = /^\s*●\s+(.+?)\s*$/.exec(line);
    if (bullet && file) {
      ids.add(/^Test suite failed to run$/i.test(bullet[1]!) ? `${file}: the suite failed to run` : `${file} › ${bullet[1]}`);
      continue;
    }
    const py = /^FAILED\s+(\S+::\S+)/.exec(line);
    if (py) ids.add(py[1]!);
    const go = /^\s*--- FAIL:\s+(\S+)/.exec(line);
    if (go) ids.add(go[1]!);
    for (const re of TITLED) {
      const hit = re.exec(line);
      if (hit) {
        // a line number moves with the change, the test does not
        ids.add(hit[1]!.replace(/:\d+(?::\d+)?(?= |$)/g, '').replace(/[\s─]+$/, ''));
        break;
      }
    }
  }
  return [...ids].sort();
}

/** How many failing tests the run's own totals line reports (Jest/Vitest `Tests: 5 failed`, pytest `5 failed, 9 passed in 2s`, and the like); undefined when it prints none. */
export function claimedFailures(output: string): number | undefined {
  let last: number | undefined;
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
    const hit =
      /^\s*Tests:?\s+(\d+) failed\b/.exec(line) ??
      /^=+ .*?\b(\d+) failed\b.* in [\d.]+m?s/.exec(line) ??
      /^(?:ℹ|#) fail (\d+)$/.exec(line) ?? // node:test
      /^\s+(\d+) (?:failing|failed)$/.exec(line) ?? // Mocha, Playwright
      /^test result: FAILED\. \d+ passed; (\d+) failed/.exec(line) ??
      /^\d+ tests? completed, (\d+) failed/.exec(line) ?? // Gradle
      /^Failed!\s+- Failed:\s+(\d+)/.exec(line) ?? // .NET
      /^\d+ examples?, (\d+) failures?/.exec(line); // RSpec
    if (hit) last = Number(hit[1]);
  }
  return last;
}

/**
 * True when the ticket itself names this failing test: by its title, its file, or its pytest or Go name. Such a failure is the work, so "it already fails on the
 * base" does not excuse it. Every other failure the base has stays uncounted, a failing test in a file the change touches included.
 */
export function ticketNames(id: string, ticket: string): boolean {
  const text = ticket.replace(/\s+/g, ' ').toLowerCase();
  if (!text.trim()) return false;
  const [where = '', ...titles] = id.split(' › ');
  const file = where.replace(/: the suite failed to run$/, '').split('::')[0]!.split(/[\\/]/).pop()!;
  const title = (titles.length ? titles[titles.length - 1]! : id.includes('::') ? id.split('::').pop()! : '').toLowerCase();
  // A file or bare test name is matched whole; a title only when it is long enough not to be an everyday word.
  const whole = (name: string): boolean => name.length > 3 && new RegExp(`(^|[^\\w.-])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w-])`).test(text);
  return whole(file) || (title.includes(' ') ? title.length >= 8 && text.includes(title.replace(/\s+/g, ' ')) : title.length >= 8 && whole(title));
}

export type BaselineVerdict =
  /** Every failing test also fails on the base: the change adds none. */
  | { kind: 'inherited'; existing: string[]; base: string }
  /** These failures count against the change: it adds them, or (`named`) the base has them too but the ticket names them as the work. The base has the rest. */
  | { kind: 'new'; added: string[]; existing: string[]; base: string; named?: string[] }
  /** No comparison could be made: the head names no test, or the base could not run. */
  | { kind: 'unknown'; why: string };

const cache = new Map<string, Promise<{ ids: string[]; claimed: number | undefined } | { unavailable: string }>>();

/** Clears the per-base cache (tests). */
export function clearBaselineCache(): void {
  cache.clear();
}

/** The failing tests of `command` at the base, once per root, command and base commit. */
async function baseFailures(git: GitFn, root: string, command: string, run: RunInDir): Promise<{ ids: string[]; claimed: number | undefined; sha?: string } | { unavailable: string }> {
  const sha = baseShaOf(git, root);
  if (!sha) return { unavailable: 'no default branch to compare with' };
  const key = `${root}\n${command}\n${sha}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = runAtBase(git, root, command, run, {}, 'test suite').then((r) => {
      if ('unavailable' in r) return r;
      if (r.timedOut) return { unavailable: 'the suite did not finish at the base' };
      return { ids: failingTestIds(r.output), claimed: claimedFailures(r.output) };
    });
    cache.set(key, pending);
  }
  const out = await pending;
  return 'ids' in out ? { ...out, sha } : out;
}

/**
 * Compares a failing run's tests with the base's. `ticket` is the ticket's own words: a failure it names is never excused. A run that reports more failing
 * tests than it names is excused only when the base reports at least as many: an unnamed failure could be a new one.
 */
export async function judgeAgainstBase(git: GitFn, root: string, command: string, headOutput: string, run: RunInDir, ticket = ''): Promise<BaselineVerdict> {
  const head = failingTestIds(headOutput);
  if (!head.length) return { kind: 'unknown', why: 'the run names no failing test to compare' };
  const base = await baseFailures(git, root, command, run);
  if ('unavailable' in base) return { kind: 'unknown', why: base.unavailable };
  const had = new Set(base.ids);
  const added = head.filter((id) => !had.has(id));
  const named = head.filter((id) => had.has(id) && ticketNames(id, ticket));
  const existing = head.filter((id) => had.has(id) && !named.includes(id));
  const at = base.sha ? base.sha.slice(0, 9) : 'the base';
  if (added.length || named.length) return { kind: 'new', added, existing, base: at, ...(named.length ? { named } : {}) };
  const claimed = claimedFailures(headOutput);
  const tests = head.filter((id) => !id.endsWith(': the suite failed to run')).length;
  if (claimed !== undefined && claimed > tests && claimed > (base.claimed ?? base.ids.length)) {
    return { kind: 'unknown', why: `the run reports ${claimed} failing tests and names ${tests}; the base reports ${base.claimed ?? base.ids.length}, so an unnamed one may be new` };
  }
  return { kind: 'inherited', existing, base: at };
}

/** One line for a verdict, for the summary and the writer. */
export function baselineLine(v: BaselineVerdict, max = 8): string {
  const list = (xs: readonly string[]): string => xs.slice(0, max).join('; ') + (xs.length > max ? ` and ${xs.length - max} more` : '');
  if (v.kind === 'inherited') return `every failing test also fails on the base branch (${v.base}), so the change adds none: ${list(v.existing)}`;
  const named = v.kind === 'new' && v.named?.length ? `${v.named.length} failing test(s) the ticket asks to fix still fail: ${list(v.named)}` : '';
  if (v.kind === 'new') return `${[v.added.length ? `${v.added.length} failing test(s) the change adds: ${list(v.added)}` : '', named].filter(Boolean).join('; ')}${v.existing.length ? ` (and ${v.existing.length} already failing on the base branch, ${v.base}, not counted)` : ''}`;
  return `not compared with the base branch (${v.why})`;
}
