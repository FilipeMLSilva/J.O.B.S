// The test-weakening check, in code. "Never weaken, skip or remove a test" was only prompt text; now a diff check refuses a
// change that deletes a test file, removes a test case, removes or loosens an assertion, or adds a skip/only marker (TypeScript and Rust, and the
// other common test shapes). Two ways: the weakening shapes are found, the honest changes are not.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { testWeakenings } from './testWeakening.js';
import { sessionSource } from '../../testFixtures/sessionSource.js';

const file = (path: string, hunk: string): string => `diff --git a/${path} b/${path}\nindex 111..222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1,9 +1,9 @@\n${hunk}\n`;

test('a change that deletes a test file is refused, and says which', () => {
  const d = 'diff --git a/src/a.test.ts b/src/a.test.ts\ndeleted file mode 100644\nindex 111..000\n--- a/src/a.test.ts\n+++ /dev/null\n@@ -1,3 +0,0 @@\n-it("x", () => {});\n';
  assert.deepEqual(testWeakenings(d).map((w) => w.file), ['src/a.test.ts']);
  assert.match(testWeakenings(d)[0]!.what, /deletes the test file/);
  assert.deepEqual(testWeakenings('diff --git a/src/old.ts b/src/old.ts\ndeleted file mode 100644\n--- a/src/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n'), [], 'deleting a source file is not weakening a test');
});

test('a change that removes a test case is refused (TypeScript, Python, Go and Rust shapes)', () => {
  const cases: [string, string][] = [
    ['src/a.test.ts', ' import x;\n-it("handles empty", () => {\n-  expect(f([])).toBe(0);\n-});'],
    ['tests/test_a.py', '-def test_empty():\n-    assert f([]) == 0'],
    ['pkg/a_test.go', '-func TestEmpty(t *testing.T) {\n-}'],
    ['crates/x/tests/it.rs', '-#[test]\n-fn empty_is_zero() {\n-    assert_eq!(f(&[]), 0);\n-}'],
  ];
  for (const [path, hunk] of cases) {
    const found = testWeakenings(file(path, hunk));
    assert.ok(found.some((w) => /removes a test case/.test(w.what)), `${path}: ${JSON.stringify(found)}`);
  }
});

test('a change that removes an assertion, or loosens one, is refused', () => {
  const removed = testWeakenings(file('src/a.test.ts', ' it("a", () => {\n   expect(f(1)).toBe(2);\n-  expect(f(2)).toBe(3);\n });'));
  assert.ok(removed.some((w) => /removes an assertion/.test(w.what)), JSON.stringify(removed));
  const rust = testWeakenings(file('src/lib.rs', ' #[cfg(test)]\n mod t {\n-    assert_eq!(f(2), 3);\n }'));
  assert.deepEqual(rust, [], 'a non-test file named lib.rs is not read as tests unless it is a test path');
  const rustTest = testWeakenings(file('tests/x.rs', ' #[test]\n fn a() {\n-    assert_eq!(f(2), 3);\n }'));
  assert.ok(rustTest.some((w) => /removes an assertion/.test(w.what)), JSON.stringify(rustTest));
  for (const loose of ['+  expect(f(1)).toBeTruthy();', '+  expect(f(1)).toBeDefined();', '+  expect(f(1)).toEqual(expect.anything());', '+  assert.ok(true);', '+    assert!(true);']) {
    const found = testWeakenings(file('src/a.test.ts', `-  expect(f(1)).toBe(2);\n${loose}`));
    assert.ok(found.some((w) => /loosens an assertion/.test(w.what)), `${loose}: ${JSON.stringify(found)}`);
  }
});

test('a change that adds .skip, .only, xit, fit, #[ignore] or a skip marker is refused', () => {
  for (const [path, line] of [
    ['src/a.test.ts', '+it.skip("x", () => {});'],
    ['src/a.test.ts', '+describe.only("x", () => {});'],
    ['src/a.test.ts', '+xit("x", () => {});'],
    ['src/a.spec.ts', '+  xdescribe("x", () => {});'],
    ['src/a.test.ts', '+fit("x", () => {});'],
    ['tests/x.rs', '+#[ignore]'],
    ['tests/test_a.py', '+@pytest.mark.skip(reason="later")'],
    ['pkg/a_test.go', '+\tt.Skip("later")'],
  ] as const) {
    const found = testWeakenings(file(path, line));
    assert.ok(found.some((w) => /skips or isolates a test/.test(w.what)), `${path} ${line}: ${JSON.stringify(found)}`);
  }
});

test('honest changes are not refused: new tests, a renamed test, a rewritten assertion, tests untouched, source edits', () => {
  assert.deepEqual(testWeakenings(file('src/a.test.ts', '+it("new case", () => {\n+  expect(f(3)).toBe(4);\n+});')), []);
  assert.deepEqual(testWeakenings(file('src/a.test.ts', '-it("handles empty", () => {\n+it("handles an empty list", () => {')), [], 'a renamed test keeps its count');
  assert.deepEqual(testWeakenings(file('src/a.test.ts', '-  expect(f(1)).toBe(2);\n+  expect(f(1)).toBe(3);')), [], 'an updated expected value keeps the assertion');
  assert.deepEqual(testWeakenings(file('src/a.ts', '-  if (x) return 1;\n+  if (x) return 2;')), []);
  assert.deepEqual(testWeakenings(file('src/a.ts', '+it.skip is only a word in a source file comment')), [], 'only test files are read');
  assert.deepEqual(testWeakenings(''), []);
});

test('a change that deletes or weakens a test is refused for autonomy: the Commit and Push question carries a guard no mode answers (static: the session asks with the guard)', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const session = sessionSource();
  assert.match(session, /testWeakenings\(/, 'the session runs the check before Commit and Push');
  assert.match(session, /guard: 'weakens or removes a test'/, 'with a guard, so no mode answers it');
});

test('An assertion widened to accept another value for the same thing is a weakening; a new exact assertion is not', () => {
  const diff = [
    'diff --git a/cypress/e2e/login.cy.ts b/cypress/e2e/login.cy.ts',
    '--- a/cypress/e2e/login.cy.ts',
    '+++ b/cypress/e2e/login.cy.ts',
    "-      cy.contains('a', LOGIN_LINK_TEXT).should('be.visible');",
    "+      cy.location('pathname').should('match', /\\/login$/);",
    "+      cy.contains('a', new RegExp(`${LOGIN_LINK_TEXT}|Einloggen mit Personalnummer`)).should('be.visible');",
  ].join('\n');
  assert.ok(testWeakenings(diff).some((w) => /widens an assertion/.test(w.what)));
  const regexLiteral = diff.replace("new RegExp(`${LOGIN_LINK_TEXT}|Einloggen mit Personalnummer`)", '/Login with staff number|Einloggen/').replace("cy.contains('a', LOGIN_LINK_TEXT)", "cy.contains('a', 'Login with staff number')");
  assert.ok(testWeakenings(regexLiteral).some((w) => /widens/.test(w.what)));
  const exact = diff.replace("cy.contains('a', new RegExp(`${LOGIN_LINK_TEXT}|Einloggen mit Personalnummer`))", "cy.contains('a', LOGIN_LINK_TEXT)");
  assert.ok(!testWeakenings(exact).some((w) => /widens/.test(w.what)), 'the path check alone is not a widening');
});

const diffOf = (file: string, removed: string[], added: string[], head = ''): string => `diff --git a/${file} b/${file}\n${head}--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n${removed.map((l) => `-${l}`).join('\n')}${removed.length && added.length ? '\n' : ''}${added.map((l) => `+${l}`).join('\n')}\n`;

test('A removed mock reset, a deleted snapshot file and an existing spec mostly rewritten are weakenings; a snapshot\'s own churn is not', () => {
  const reset = testWeakenings(diffOf('src/hook.spec.ts', ["    jest.spyOn(Linking, 'openURL').mockClear();"], []));
  assert.deepEqual(reset.map((w) => w.what), ['removes a mock reset (1: mockClear, mockReset, clearAllMocks...), so state leaks between tests']);
  const snap = testWeakenings('diff --git a/src/__snapshots__/App.spec.tsx.snap b/src/__snapshots__/App.spec.tsx.snap\ndeleted file mode 100644\n--- a/src/__snapshots__/App.spec.tsx.snap\n+++ /dev/null\n');
  assert.deepEqual(snap.map((w) => w.what), ['deletes the snapshot file']);
  assert.deepEqual(testWeakenings(diffOf('src/__snapshots__/A.spec.tsx.snap', ['// Snapshot v1, https://example.com/old'], ['// Snapshot v1, https://example.com/new'])), []);
  const lines = Array.from({ length: 200 }, (_, n) => `  const v${n} = ${n};`);
  const rewrite = testWeakenings(diffOf('src/booking.spec.ts', lines, lines.slice(0, 20)));
  assert.ok(rewrite.some((w) => /removes most of the existing test file \(200 lines removed, 20 added\)/.test(w.what)));
  assert.deepEqual(testWeakenings(diffOf('src/new.spec.ts', [], lines, 'new file mode 100644\n')), [], 'a new spec is no rewrite');
});
