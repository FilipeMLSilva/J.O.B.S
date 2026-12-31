// The function-level picker of `npm run test:changed` (scripts/impact-map.mjs). It is never the gate, but it must never skip a test the change can break,
// and it is worth having only if it skips the ones it cannot.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import './testEnv.js';
// @ts-expect-error a plain .mjs script with no type declarations
import { analyse, impacted, keysOf, mergeMap } from '../scripts/impact-map.mjs';

const A = 'extension/src/a.ts';
const B = 'extension/src/b.ts';
const code: Record<string, string> = {
  [A]: 'var LIMIT=5;var import_x=require("./x");function top(v){return v>LIMIT}function other(){return [1].map(n=>n+1)}class Box{open(){return 1}shut(){return 2}}',
  [B]: 'var import_a=require("./a");function uses(){return import_a.LIMIT*2}function plain(){return 3}var made=()=>new import_a.Box',
};
/** What a test that ran the named functions would have recorded (V8 gives ranges; here they are looked up in the code). */
const ran = (file: string, ...starts: string[]): string[] => {
  const src = code[file]!;
  const a = analyse(src);
  const ranges = starts.map((s) => {
    const at = src.indexOf(s);
    assert.ok(at >= 0, s);
    const f = (a.fns as { start: number; end: number }[]).find((x) => x.start === at)!;
    assert.ok(f, `no function starts at ${s}`);
    return [f.start, f.end];
  });
  return [...keysOf(a, ranges)] as string[];
};
const T = (n: string): string => `extension/src/${n}.test.ts`;
const rec = (r: Record<string, string[]>, more: Partial<{ reads: string[]; dirs: string[]; spawned: string[] }> = {}) => ({ ran: r, reads: [], dirs: [], spawned: [], ...more });
const map = {
  version: 1,
  tests: {
    [T('top')]: rec({ [A]: ran(A, 'function top') }),
    [T('other')]: rec({ [A]: ran(A, 'function other', 'n=>n+1') }),
    [T('uses')]: rec({ [A]: [], [B]: ran(B, 'function uses') }),
    [T('plain')]: rec({ [A]: [], [B]: ran(B, 'function plain') }),
    [T('made')]: rec({ [A]: ran(A, 'open(){'), [B]: ran(B, '()=>new import_a.Box') }),
    [T('reader')]: rec({}, { reads: ['extension/package.json'], dirs: ['extension/src'], spawned: ['scripts/tool.mjs'] }),
  },
};
const pick = (now: Record<string, string>, over: Record<string, unknown> = {}): string[] =>
  [...(impacted({ map, changed: Object.keys(now), codeOf: (f: string) => now[f], recorded: (f: string) => code[f], ...over }) as Map<string, string>).keys()].map((t) => /src\/(.+)\.test/.exec(t)![1]!).sort();
const edit = (file: string, from: string, to: string): Record<string, string> => {
  assert.ok(code[file]!.includes(from), from);
  return { [file]: code[file]!.replace(from, to) };
};

test('a changed function picks the tests that ran it and no other', () => {
  assert.deepEqual(pick(edit(A, 'return v>LIMIT', 'return v>=LIMIT')), ['top']);
  assert.deepEqual(pick(edit(B, 'return 3', 'return 4')), ['plain']);
  assert.deepEqual(pick(edit(A, 'n+1', 'n+2')), ['other'], 'a function inside another is its own');
  assert.deepEqual(pick(edit(A, 'return 1}', 'return 9}')), ['made'], 'a method');
  assert.deepEqual(pick(edit(A, 'return 2}', 'return 9}')), [], 'code no test runs breaks no test');
});

test('the same code picks nothing, and neither does a new function or import until something calls it', () => {
  assert.deepEqual(pick({ [A]: code[A]! }), []);
  assert.deepEqual(pick({ [A]: `${code[A]!}function fresh(){return 0}` }), []);
  assert.deepEqual(pick(edit(A, 'var import_x=require("./x");', 'var import_x=require("./x");var import_y=require("./y");')), []);
});

test('a changed constant or class picks what uses it, in its own file and in others', () => {
  assert.deepEqual(pick(edit(A, 'LIMIT=5', 'LIMIT=6')), ['top', 'uses']);
  assert.deepEqual(pick(edit(A, 'class Box{', 'class Box{more(){return 0}')), ['made'], 'a method added to a class can change what its objects do');
});

test('code that runs when the file loads, or a file that cannot be read any more, picks every test that loads it', () => {
  const loadA = ['made', 'other', 'plain', 'top', 'uses'];
  assert.deepEqual(pick({ [A]: `${code[A]!}start();` }), loadA);
  assert.deepEqual(pick({ [A]: '' }, { codeOf: () => { throw new Error('gone'); } }), loadA);
  assert.deepEqual(pick({}, { removed: [A] }), ['made', 'other', 'plain', 'reader', 'top', 'uses']);
});

test('what a test reads, lists or starts counts, and a changed test always runs', () => {
  assert.deepEqual(pick({}, { changed: ['extension/package.json'] }), ['reader']);
  assert.deepEqual(pick({}, { changed: ['scripts/tool.mjs'] }), ['reader']);
  assert.deepEqual(pick({}, { added: ['extension/src/new.ts'] }), ['reader'], 'a file added to a folder it lists');
  assert.deepEqual(pick({}, { changed: [T('plain')] }), ['plain']);
  assert.deepEqual(pick({}, { changed: ['extension/README.md'] }), []);
});

test("the loader's one-arrow wrapper is not a function of the module", () => {
  const wrapped = `__filename="x";(()=>{\n"use strict";${code[A]!}\n})()`;
  const keys = (c: string): string[] => (analyse(c).fns as { key: string }[]).map((f) => f.key).sort();
  assert.deepEqual(keys(wrapped), keys(code[A]!));
});

test('a test that failed runs again whatever changed, and a partial run replaces only the records of the tests it ran', () => {
  const red = { ...map, tests: { ...map.tests, [T('plain')]: { ...map.tests[T('plain')]!, failed: true } } };
  assert.deepEqual(pick({}, { map: red }), ['plain']);
  const merged = mergeMap(red, { tests: { [T('plain')]: map.tests[T('plain')] } }, (t: string) => t !== T('made'));
  assert.deepEqual(pick({}, { map: merged }), []);
  assert.deepEqual(Object.keys(merged.tests).length, Object.keys(map.tests).length - 1, 'a deleted test leaves the map');
});
