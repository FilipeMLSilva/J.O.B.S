// A cockpit or PO webview `data-act` with no handler in the router fails the build. The planted cases show the test can fail.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { actsDrawn, unhandledActs, type Src } from './actCoverage.js';

const SRC = join(__dirname, '..');
function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.ts$/.test(n) && !/\.test\.ts$/.test(n)) out.push(p);
  }
  return out;
}
const sources: Src[] = walk(SRC).map((p) => ({ rel: relative(SRC, p).split(sep).join('/'), text: readFileSync(p, 'utf8') }));

test('every act the cockpit and PO webviews draw has a handler in a router', { timeout: 30_000 }, () => {
  assert.ok(actsDrawn(sources).size > 100, 'the scan sees the buttons (it is not vacuous)');
  assert.deepEqual(unhandledActs(sources), []);
});

test('planted: a button drawn with no handler is found', { timeout: 30_000 }, () => {
  const planted = [...sources, { rel: 'cockpit/planted.ts', text: '`<button data-act="ghost-act">Go</button>`' }];
  assert.deepEqual(unhandledActs(planted), [{ act: 'ghost-act', files: ['cockpit/planted.ts'] }]);
});

test('planted: removing the handler of a real button (Update with main) is found', { timeout: 30_000 }, () => {
  const cut = sources.map((s) => (s.rel === 'cockpit/panel.ts' ? { ...s, text: s.text.replace("case 'pr-update-main':", "case 'removed':") } : s));
  assert.deepEqual(unhandledActs(cut).map((u) => u.act), ['pr-update-main']);
});

test('planted: a focus-card button ({ id, label }) with no handler is found, the tab list is not an act', { timeout: 30_000 }, () => {
  const planted = [...sources, { rel: 'cockpit/focus.ts', text: "buttons: [{ id: 'ghost-btn', label: 'Go' }]" }];
  assert.deepEqual(unhandledActs(planted).map((u) => u.act), ['ghost-btn']);
});

test('planted: a PO button drawn through btn(label, { act }) with no handler is found (18.5)', { timeout: 30_000 }, () => {
  const planted = [...sources, { rel: 'po/cockpit/planted.ts', text: "btn('Go', { act: 'po-ghost', data: 'x' })" }];
  assert.deepEqual(unhandledActs(planted).map((u) => u.act), ['po-ghost']);
  assert.ok([...actsDrawn(sources)].some(([act]) => act === 'po-new-batch'), 'the scan sees the acts the PO views draw through btn()');
});
