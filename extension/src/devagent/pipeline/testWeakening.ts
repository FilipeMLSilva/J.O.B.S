// The test-weakening check, in code. A pipeline change (and especially a "fix the failing pipelines" run, which is tempted to make
// CI green by weakening the test) must not delete a test file, remove a test case, remove or loosen an assertion, or add a skip/only marker. This reads the
// change's unified diff and names each weakening (`file: what`). The Commit and Push question carries the list with a guard no mode answers (session.ts):
// autonomy can never pass it; the person can, through the question (approve) or by sending it back (revise). Registered as the structural hardline
// 'tests-not-weakened' (hardlines/registry.ts) pointing at testWeakening.test.ts. Pure text; `vscode`-free.

export interface Weakening {
  file: string;
  what: string;
}

/** Test files: `*.test.*`, `*.spec.*`, `__tests__/`, `test/` and `tests/` folders, `test_*.py`, `*_test.(py|go|rs)`, `*Test(s).java|kt|cs`. */
export function isTestPath(path: string): boolean {
  const p = path.replace(/\\/g, '/');
  return /(^|\/)(__tests__|__snapshots__|tests?|spec|specs|e2e)\//i.test(p) || /\.snap$/.test(p) || /\.(test|spec|cy)\.[a-z0-9]+$/i.test(p) || /(^|\/)test_[^/]+\.py$/.test(p) || /_test\.(py|go|rs)$/.test(p) || /Tests?\.(java|kt|cs|swift)$/.test(p);
}

/** A test case declaration, in the shapes of the common frameworks (JS/TS, Python, Go, Rust, JUnit). */
const CASE = /^\s*(?:(?:it|test|describe|context|suite)(?:\.\w+)?\s*\(|(?:it|test)\.each\b|def\s+test_\w*|async\s+def\s+test_\w*|func\s+Test\w*\s*\(|#\[(?:\w+::)?test\b|@Test\b|fn\s+test_\w*\s*\()/;
/** An assertion call, in the same shapes. */
const ASSERT = /(?:\bexpect\s*\(|\bassert(?:_eq|_ne|_matches)?!?\s*[(.]|\bassert\s|\bassert\.\w+\s*\(|\.should\b|\brequire\.\w+\(|\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(|\bassertThat\s*\(|\bassert(?:Equals|True|False|NotNull|Throws)\s*\(|\bXCTAssert\w*\s*\()/;
/** What an assertion is loosened to: it can pass for anything. */
const LOOSE = /(?:\.toBeTruthy\(\)|\.toBeDefined\(\)|expect\.anything\(\)|\.toBeGreaterThanOrEqual\(\s*0\s*\)|\.toMatchObject\(\s*\{\s*\}\s*\)|\bassert(?:\.ok)?\(\s*true\s*\)|\bassert!\(\s*true\s*\)|\bassert\s+True\b|\.not\.toThrow\(\)|\bassertTrue\(\s*true\s*\))/;
/** A marker that switches tests off or isolates one. */
const SKIP = /(?:\b(?:it|test|describe|context|suite)\.(?:skip|only)\b|\b(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(|#\[ignore\b|@pytest\.mark\.(?:skip|skipif|xfail)\b|\bt\.Skip(?:f|Now)?\s*\(|\bpytest\.skip\s*\(|@Disabled\b|@Ignore\b|\bunittest\.skip)/;

/** A mock or spy reset between tests. */
const RESET = /\.(?:mockClear|mockReset|mockRestore)\s*\(|\b(?:jest|vi)\.(?:clearAllMocks|resetAllMocks|restoreAllMocks|resetModules)\s*\(|\bsinon\.restore\s*\(/;
/** Lines removed from one existing test file past which (and more than twice what was added) it counts as rewritten. */
const REWRITE_MIN = 150;

/** An expectation that accepts several values: a regex alternation (literal or `new RegExp`), `oneOf`, `toBeOneOf`, `satisfy` with `||`. */
const WIDENED = /new RegExp\([^)]*\||\/(?:[^/\n\\]|\\.)*\|(?:[^/\n\\]|\\.)*\/[dgimsuy]*|\b(?:oneOf|toBeOneOf|isOneOf)\s*\(|\.satisfy\([^)]*\|\|/;
const STOP = new Set(['should', 'expect', 'contains', 'toBe', 'toEqual', 'have', 'text', 'visible', 'exist', 'match', 'const', 'await', 'return']);
/** The two lines name the same thing: a word (4+ characters, not an assertion keyword) or a quoted value they share. */
const sharesToken = (a: string, b: string): boolean => {
  const words = (l: string): Set<string> => new Set((l.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) ?? []).filter((w) => !STOP.has(w)));
  const wb = words(b);
  return [...words(a)].some((w) => wb.has(w));
};

const count = (lines: readonly string[], re: RegExp): number => lines.filter((l) => re.test(l)).length;

/** Every weakening in a unified diff (`git diff`, repo-labelled sections allowed). Empty when the change keeps its tests whole. */
export function testWeakenings(diff: string): Weakening[] {
  const out: Weakening[] = [];
  if (!diff.trim()) return out;
  const sections = diff.split(/^(?=diff --git )/m).filter((s) => s.startsWith('diff --git '));
  for (const sec of sections) {
    const head = /^diff --git a\/(.+?) b\/(.+)$/m.exec(sec);
    const file = (head?.[2] ?? head?.[1] ?? '').trim();
    if (!file || !isTestPath(file)) continue;
    if (/^deleted file mode/m.test(sec) || /^\+\+\+ \/dev\/null$/m.test(sec)) {
      out.push({ file, what: /\.snap$/.test(file) ? 'deletes the snapshot file' : 'deletes the test file' });
      continue;
    }
    // a snapshot's own churn (a header line, a rewritten value) is the snapshot run's business, not a weakening
    if (/\.snap$/.test(file)) continue;
    const removed: string[] = [];
    const added: string[] = [];
    for (const l of sec.split(/\r?\n/)) {
      if (l.startsWith('---') || l.startsWith('+++')) continue;
      if (l.startsWith('-')) removed.push(l.slice(1));
      else if (l.startsWith('+')) added.push(l.slice(1));
    }
    const casesGone = count(removed, CASE) - count(added, CASE);
    if (casesGone > 0) out.push({ file, what: `removes a test case (${casesGone} fewer)` });
    const assertsGone = count(removed, ASSERT) - count(added, ASSERT);
    // A removed test case takes its own assertions with it: those are already said above, so only assertions beyond them are reported separately.
    if (assertsGone > 0 && casesGone <= 0) out.push({ file, what: `removes an assertion (${assertsGone} fewer)` });
    const loose = added.filter((l) => LOOSE.test(l) && !removed.some((r) => r.trim() === l.trim())).length;
    if (loose > 0) out.push({ file, what: `loosens an assertion (${loose} now pass for any value)` });
    // an
    // assertion widened to accept another value for the same thing
    const widened = added.filter((l) => WIDENED.test(l) && (ASSERT.test(l) || /\bcy\.contains\(/.test(l)) && removed.some((r) => !WIDENED.test(r) && (ASSERT.test(r) || /\bcy\.contains\(/.test(r)) && sharesToken(r, l))).length;
    if (widened > 0) out.push({ file, what: `widens an assertion to accept other values (${widened}: an alternation or one-of where one value was expected)` });
    // A mock reset removed
    const resets = count(removed, RESET) - count(added, RESET);
    if (resets > 0) out.push({ file, what: `removes a mock reset (${resets}: mockClear, mockReset, clearAllMocks...), so state leaks between tests` });
    // Most of an existing test file rewritten
    if (!/^new file mode/m.test(sec) && removed.length >= REWRITE_MIN && removed.length > 2 * added.length) out.push({ file, what: `removes most of the existing test file (${removed.length} lines removed, ${added.length} added)` });
    const skips = added.filter((l) => SKIP.test(l) && !removed.some((r) => r.trim() === l.trim())).length;
    if (skips > 0) out.push({ file, what: `skips or isolates a test (${skips} marker${skips === 1 ? '' : 's'}: skip, only, xit, ignore...)` });
  }
  return out;
}

/** The list as the question shows it. */
export function weakeningLines(found: readonly Weakening[]): string {
  return found.map((w) => `- ${w.file}: ${w.what}`).join('\n');
}
