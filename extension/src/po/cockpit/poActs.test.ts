// "many PO mode buttons did nothing when clicked". Two levels, pure over the source text, so a PO button with no handler fails the build.
//   1. Every act the PO views draw (`data-act="x"` and `btn(label, { act: 'x' })`) is answered: by the PO surface (`PO_ACTS`), by the page script (`PO_PAGE_ACTS`) or by a shared cockpit act
//      with a `case` in cockpit/panel.ts; and every act the surface claims to answer has its `case`, every page act its branch in the page script.
//   2. The three PO views route their clicks as `po-board` / `po-draft` / `po-batch` with the operation in `data-data`: every operation a view draws has a `case` in that view's `handle`.
// The click-harness run (a real click on every button) is the next step and is not here.

import '../../testEnv.js';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PO_ACTS, PO_PAGE_ACTS } from './surface.js';

const SRC = join(__dirname, '..', '..');
const read = (rel: string): string => readFileSync(join(SRC, rel), 'utf8');
function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.ts$/.test(n) && !/\.test\.ts$/.test(n)) out.push(p);
  }
  return out;
}
const poTexts = walk(join(SRC, 'po')).map((p) => readFileSync(p, 'utf8'));

/** Acts drawn: a `data-act="x"` literal, or the `act: 'x'` option of the PO `btn` helper. */
function drawnActs(texts: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const t of texts) {
    for (const m of t.matchAll(/data-act="([a-z0-9-]+)"/g)) out.add(m[1]!);
    for (const m of t.matchAll(/\bact: '([a-z0-9-]+)'/g)) out.add(m[1]!);
  }
  return out;
}

/** Operations a view draws in `data-data`: `act(label, 'op', ...)`, the `{ op: 'x' }` of a menu item, a `data-data="x"` literal. */
function drawnOps(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\bact\((?:'[^']*'|`[^`]*`|"[^"]*"|[a-zA-Z.]+(?:\([^)]*\))?),\s*'([a-z0-9-]+)'/g)) out.add(m[1]!);
  for (const m of text.matchAll(/\bop: '([a-z0-9-]+)'/g)) out.add(m[1]!);
  for (const m of text.matchAll(/data-data="([a-z0-9-]+)"/g)) out.add(m[1]!);
  return out;
}

/** Operations a view's `handle` answers: a `case 'x'` or an `op === 'x'`. */
function handledOps(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/case '([a-z0-9-]+)'/g)) out.add(m[1]!);
  for (const m of text.matchAll(/\bop === '([a-z0-9-]+)'/g)) out.add(m[1]!);
  return out;
}

const missing = (drawn: ReadonlySet<string>, handled: ReadonlySet<string>): string[] => [...drawn].filter((x) => !handled.has(x)).sort();

test('every act the PO views draw is answered: by the PO surface, by the page script, or by a shared cockpit act with a case in panel.ts', () => {
  const drawn = drawnActs(poTexts);
  assert.ok(drawn.size >= 15, `the scan sees the PO buttons (found ${drawn.size})`);
  assert.ok(drawn.has('po-new-batch') && drawn.has('po-board') && drawn.has('po-option'), 'including the ones drawn through btn()');
  const panel = read('cockpit/panel.ts');
  const shared = new Set([...panel.matchAll(/case '([a-z0-9-]+)'/g)].map((m) => m[1]!));
  for (const own of ['select', 'back']) shared.add(own); // the page script posts these as message types
  const answered = new Set<string>([...PO_ACTS, ...PO_PAGE_ACTS, ...shared]);
  assert.deepEqual(missing(drawn, answered), [], 'a PO button with no handler');
});

test('the surface answers every act it lists, and the page script answers every page act', () => {
  const surface = read('po/cockpit/surface.ts');
  const handle = surface.slice(surface.indexOf('async handle(m:'));
  assert.ok(handle.length > 500);
  assert.deepEqual(missing(new Set(PO_ACTS), new Set([...handle.matchAll(/case '([a-z0-9-]+)'/g)].map((m) => m[1]!))), [], 'a PO_ACTS entry with no case in handle()');
  const script = read('cockpit/render.ts');
  assert.deepEqual([...PO_PAGE_ACTS].filter((a) => !script.includes(`act === '${a}'`)), [], 'a PO_PAGE_ACTS entry the page script never branches on');
});

for (const [view, route] of [['board', 'po-board'], ['create', 'po-draft'], ['batch', 'po-batch']] as const) {
  test(`${view}: every operation the view draws under ${route} has a case in its handle()`, () => {
    const drawn = drawnOps(read(`po/${view}/render.ts`));
    assert.ok(drawn.size >= 6, `the scan sees the ${view} buttons (found ${drawn.size})`);
    const handled = handledOps(read(`po/${view}/view.ts`));
    // The batch surface (cockpit/surface.ts) answers the list-intake operations itself, before the batch view's handle() (route 'po-batch' with `m.data === 'src-...'`).
    if (view === 'batch') for (const m of read('po/cockpit/surface.ts').matchAll(/m\.data === '(src-[a-z0-9-]+)'/g)) handled.add(m[1]!);
    assert.deepEqual(missing(drawn, handled), [], `a ${view} button whose operation handle() does not know`);
  });
}

test('planted: an operation drawn with no case, and an act with no handler, are found', () => {
  assert.deepEqual(missing(drawnOps("act('Go', 'ghost-op', { id: 'x' }) + `data-data=\"ghost2\"`"), handledOps("case 'x': break; op === 'y'")), ['ghost-op', 'ghost2']);
  assert.deepEqual(missing(drawnActs(["btn('Go', { act: 'po-ghost' })"]), new Set(PO_ACTS)), ['po-ghost']);
  assert.deepEqual([...handledOps("switch (op) { case 'a': return; } if (op === 'b') {}")].sort(), ['a', 'b']);
});
