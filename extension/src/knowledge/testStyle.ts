// How ONE repository
// writes the tests of one suite: where its specs live, how they are named, and a few existing specs that show its style. Setup maps it once
// (saved with the repo's checks, `jobs.checks.repos`); the Tests step's writer follows it. Pure: it reads a file list. No `vscode` import.

import { isTestPath } from './languages.js';

/** Where a framework's specs live when its name says (the e2e frameworks of knowledge/e2e.ts); unit suites take the other tests. */
const ROOTS: Readonly<Record<string, readonly string[]>> = {
  Detox: ['e2e'],
  Cypress: ['cypress'],
  Playwright: ['e2e', 'tests', 'playwright'],
  WebdriverIO: ['test', 'e2e', 'specs', 'features'],
  TestCafe: ['tests', 'e2e'],
  Nightwatch: ['nightwatch', 'tests', 'test'],
  CodeceptJS: ['tests', 'e2e'],
  Protractor: ['e2e'],
  Appium: ['e2e', 'tests', 'test'],
  Maestro: ['.maestro'],
  Espresso: ['androidTest'],
  Kaspresso: ['androidTest'],
  'UI Automator': ['androidTest'],
  'Compose UI test': ['androidTest'],
  XCUITest: ['UITests'],
  EarlGrey: ['UITests'],
  'Flutter integration_test': ['integration_test'],
  Patrol: ['patrol_test', 'integration_test'],
  'Robot Framework': ['tests', 'robot', 'atest'],
  Karate: ['src/test'],
  'Serenity BDD': ['src/test'],
  Capybara: ['spec/system', 'spec/features', 'features'],
  'Laravel Dusk': ['tests/Browser'],
  Codeception: ['tests'],
  Behat: ['features'],
};

const E2E_DIRS = ['e2e', 'cypress', 'playwright', '.maestro', 'integration_test', 'patrol_test', 'androidTest', 'features', 'UITests'];

export interface TestStyle {
  /** Where the specs live and how they are named, in words. */
  specs: string;
  /** Up to three existing specs of the dominant group, spread over it. */
  examples: string[];
  /** How many test files the suite has. */
  count: number;
}

const segs = (p: string): string[] => p.split('/');
const inRoot = (p: string, root: string): boolean => p.startsWith(`${root}/`) || p.includes(`/${root}/`) || segs(p).some((s) => s.endsWith(root) && root === 'UITests');

/** The naming of one test file as a pattern: `*.spec.tsx`, `*_test.go`, `*Test.kt`, `test_*.py`, `*.feature`. */
export function namingOf(file: string): string {
  const name = segs(file).at(-1) ?? file;
  const m = /\.(test|spec|e2e|e2e-spec|cy|steps|step|stories)\.([a-z0-9]+)$/i.exec(name);
  if (m) return `*.${m[1]}.${m[2]}`;
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
  const stem = name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : name;
  const suffix = /(UITests|Tests|Test|Spec|IT|_test|_tests|_spec|_SUITE)$/.exec(stem);
  if (suffix) return `*${suffix[1]}.${ext}`;
  const prefix = /^(test_|test-|t)/.exec(stem);
  if (prefix && prefix[1] !== 't') return `${prefix[1]}*.${ext}`;
  return `*.${ext}`;
}

/** Where a test file sits: its test folder (`e2e/tests/features`), or "beside the source" / "in __tests__ folders" when tests sit with the code. */
function placeOf(file: string, all: ReadonlySet<string>): string {
  const parts = segs(file);
  const dirs = parts.slice(0, -1);
  if (dirs.includes('__tests__')) return '__tests__ folders beside the source';
  const name = parts.at(-1)!;
  const base = name.replace(/\.(test|spec)\.([a-z0-9]+)$/i, '.$2').replace(/(Test|Tests|Spec|_test|_spec)\.([a-z0-9]+)$/, '.$2');
  if (base !== name && all.has([...dirs, base].join('/'))) return 'beside the source file they test';
  // The folder up to the deepest test-ish segment, at most three levels: `e2e/tests/features`, `src/test/kotlin`, `tests`.
  const cut = dirs.slice(0, 3);
  return cut.length ? `${cut.join('/')}/` : 'the repository root';
}

/**
 * The style of one suite of a repository: its test files (by the framework's folder for an end-to-end suite, else every other test), grouped
 * by where they sit and how they are named; the description names the main groups, the examples come from the largest one.
 */
export function mapTestStyle(files: readonly string[], suite: { kind: string; framework?: string }): TestStyle | undefined {
  const all = new Set(files);
  const roots = suite.framework ? ROOTS[suite.framework] : undefined;
  const isE2e = suite.kind === 'e2e';
  const mine = files.filter((f) => {
    if (/(^|\/)__snapshots__\//.test(f) || f.endsWith('.snap') || /(^|\/)[^/]*\.config\.[a-z]+$|(^|\/)(tsconfig|jsconfig|babel\.config|\.babelrc)[^/]*$/.test(f)) return false;
    if (isE2e) {
      if (roots) return roots.some((r) => inRoot(f, r)) && (isTestPath(f) || /\.(feature|ya?ml|robot)$/.test(f) || /\.(steps?|e2e|cy)\.[a-z]+$/.test(f));
      return segs(f).some((s) => E2E_DIRS.includes(s)) && isTestPath(f);
    }
    return isTestPath(f) && !segs(f).some((s) => E2E_DIRS.includes(s)) && !/(^|\/)(__mocks__|__fixtures__|fixtures?|mocks?|testdata)\//.test(f);
  });
  if (mine.length === 0) return undefined;
  const groups = new Map<string, string[]>();
  for (const f of mine) {
    const key = `${namingOf(f)}\u0000${placeOf(f, all)}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  const ranked = [...groups].sort((a, b) => b[1].length - a[1].length);
  const words = ranked
    .slice(0, 3)
    .map(([k, v]) => {
      const [naming, place] = k.split('\u0000') as [string, string];
      return `${naming} ${/^(beside|__tests__)/.test(place) ? '' : 'in '}${place} (${v.length} file${v.length === 1 ? '' : 's'})`;
    })
    .join('; ');
  const top = [...ranked[0]![1]].sort();
  const pick = top.length <= 3 ? top : [top[0]!, top[Math.floor(top.length / 2)]!, top[top.length - 1]!];
  // A BDD suite's feature files are read with their step definitions: one of each when both exist.
  const features = mine.filter((f) => f.endsWith('.feature')).sort();
  const steps = mine.filter((f) => /\.steps?\.[a-z]+$/.test(f)).sort();
  const examples = features.length && steps.length ? [features[0]!, steps[0]!, ...pick.filter((p) => p !== features[0] && p !== steps[0])].slice(0, 3) : pick;
  return { specs: words, examples, count: mine.length };
}
