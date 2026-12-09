import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDecideHtml } from './webviewHtml.js';

test('the panel acquires the vscode API and announces readiness', () => {
  const html = buildDecideHtml();
  assert.match(html, /acquireVsCodeApi/);
  assert.match(html, /type:\s*'ready'/);
});

test('keyboard 1-4 handling is wired', () => {
  const html = buildDecideHtml();
  assert.match(html, /keydown/);
  assert.match(html, /ev\.key >= '1' && ev\.key <= '3'/);
  assert.match(html, /ev\.key === '4'/);
});

test('no CSS declares a real border — VISION design system rule', () => {
  const html = buildDecideHtml();
  const styleBlock = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  // `border-radius` (rounded corners) is fine — the design rule is about
  // separator *lines*, not corner shape. `border: 0` (explicitly none) is
  // also fine; any other `border`/`border-color`/`border-style`/
  // `border-width` declaration is a real line and fails this test. The
  // lookahead sits right after the colon, before `\s*` gets a chance to
  // backtrack away the whitespace it separates from — a backtracked `\s*`
  // would otherwise let the lookahead re-check starting on a space instead
  // of the value, which is exactly what let `border: 0;` slip past an
  // earlier, more naive version of this pattern.
  const realBorders =
    styleBlock.match(/\bborder(-color|-style|-width)?\s*:(?!\s*0\b)\s*[^;]+;/g) ?? [];
  assert.deepEqual(realBorders, [], `expected no real border declarations, found: ${realBorders.join(', ')}`);
});

test('colour is reserved for state: the recommended tag is achromatic', () => {
  const html = buildDecideHtml();
  const rec = /\.rec\s*{([^}]*)}/.exec(html)?.[1] ?? '';
  assert.ok(rec, 'a .rec rule exists');
  assert.doesNotMatch(rec, /--state-|#[0-9a-f]{3,6}|rgb|hsl/i);
});

test('the panel never posts anything that reads as a blocking confirm — no confirm()/alert() calls', () => {
  const html = buildDecideHtml();
  assert.doesNotMatch(html, /\bconfirm\s*\(/);
  assert.doesNotMatch(html, /\balert\s*\(/);
});

test('rendering wires an answer message per option and per Other submit', () => {
  const html = buildDecideHtml();
  assert.match(html, /type:\s*'answer'/);
  assert.match(html, /data-answer/);
  assert.match(html, /data-other-submit/);
});
