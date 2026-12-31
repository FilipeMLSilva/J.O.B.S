// What a change can break, function by function. A recording run (impact-cover.mjs) says which functions every test file ran and which repository files it read;
// this file names those functions, compares a changed file's functions with the recorded ones, and picks the tests that ran a changed one.
// Pure apart from reading the map's folder; test-changed.mjs is the command. Comments, types and formatting are not code: they pick nothing.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

export const MAP_VERSION = 1;
const sha = (s) => createHash('sha1').update(s).digest('hex').slice(0, 16);
const isFn = (n) =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n);

/**
 * The functions of one module, from the JavaScript it runs as: each with its range, a key (a hash of its own text, without the functions inside it) and
 * that text; and the module's top-level statements outside any function, with the names each declares.
 */
export function analyse(code) {
  const sf = ts.createSourceFile('m.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const fns = [];
  /** The text of `n` with every function inside it cut out; the functions are collected on the way. */
  const own = (n) => {
    const cuts = [];
    const visit = (c) => {
      if (isFn(c)) {
        const text = own(c);
        fns.push({ start: c.getStart(sf), end: c.end, text, key: sha(text) });
        cuts.push([c.getStart(sf), c.end]);
      } else ts.forEachChild(c, visit);
    };
    ts.forEachChild(n, visit);
    let out = '';
    let at = n.getStart(sf);
    for (const [a, b] of cuts) {
      out += `${code.slice(at, a)}\u0192`;
      at = b;
    }
    return out + code.slice(at, n.end);
  };
  // The loader wraps some modules in one arrow called at once: its body is the module.
  let body = sf.statements;
  let wrapper;
  for (const s of sf.statements) {
    const call = ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) ? s.expression : undefined;
    const f = call && ts.isParenthesizedExpression(call.expression) ? call.expression.expression : undefined;
    if (f && ts.isArrowFunction(f) && ts.isBlock(f.body) && call.arguments.length === 0) {
      wrapper = [f.getStart(sf), f.end];
      body = f.body.statements;
    }
  }
  const top = [];
  for (const s of body) {
    const text = own(s);
    if (ts.isFunctionDeclaration(s)) {
      fns.push({ start: s.getStart(sf), end: s.end, text, key: sha(text) });
      continue;
    }
    // What the compiler adds, and the import and export lists: they change with every new import or export and run nothing of their own.
    if (/^(['"]use strict['"];?|(var|const|let) __\w+=|(var|const|let) \w+=\{\};?$|__export\(|__name\(\w+,|module\.exports=|0&&\(module\.exports=|(var|const|let) import_\w+=|(var|const|let) \w+=(__toESM\()?require\(|import\b|export\s*\{)/.test(text)) continue;
    const names = ts.isVariableStatement(s)
      ? s.declarationList.declarations.flatMap((d) => (ts.isIdentifier(d.name) ? [d.name.text] : d.name.elements.flatMap((e) => (e.name && ts.isIdentifier(e.name) ? [e.name.text] : []))))
      : (ts.isClassDeclaration(s) || ts.isEnumDeclaration?.(s)) && s.name
        ? [s.name.text]
        : [];
    top.push({ text, names });
  }
  return { fns, top, wrapper };
}

/** V8's ranges of the functions that ran, as keys: a function is found by its end and the nearest start (V8 starts some methods at their name). */
export function keysOf(analysis, ranges) {
  const byEnd = new Map();
  for (const f of analysis.fns) byEnd.set(f.end, [...(byEnd.get(f.end) ?? []), f]);
  const out = new Set();
  for (const [start, end] of ranges) {
    const at = (byEnd.get(end) ?? []).sort((a, b) => Math.abs(a.start - start) - Math.abs(b.start - start))[0];
    if (at) out.add(at.key);
  }
  return out;
}

export const sourceName = (file) => `${createHash('sha1').update(file).digest('hex')}.js`;

/** Turns a recording folder (parts, sources) into the map: per test the function keys it ran by file, and what it read. */
export function buildMap(dir) {
  const parts = fs.readdirSync(path.join(dir, 'parts')).map((f) => JSON.parse(fs.readFileSync(path.join(dir, 'parts', f), 'utf8')));
  const analyses = new Map();
  const of = (file) => {
    if (!analyses.has(file)) {
      const p = path.join(dir, 'sources', sourceName(file));
      analyses.set(file, fs.existsSync(p) ? analyse(fs.readFileSync(p, 'utf8')) : undefined);
    }
    return analyses.get(file);
  };
  const tests = {};
  for (const p of parts) {
    const ran = {};
    for (const [file, ranges] of Object.entries(p.ran)) {
      const a = of(file);
      ran[file] = a ? [...keysOf(a, ranges)] : ['?'];
    }
    tests[p.test] = { ...(p.ok === false ? { failed: true } : {}), ran, reads: p.reads, dirs: p.dirs, spawned: p.spawned };
  }
  return { version: MAP_VERSION, tests };
}

/**
 * The map after a partial run: the tests that ran carry their new record, the others keep theirs. That holds because a test left out ran none of the changed
 * functions, and a function is known by its own text: its keys still name what it ran.
 */
export function mergeMap(map, partial, exists = () => true) {
  const tests = Object.fromEntries(Object.entries({ ...map.tests, ...partial.tests }).filter(([t]) => exists(t)));
  return { ...map, tests };
}

/** More names than this and the change is treated as touching everything that loads the file. */
const MAX_NAMES = 60;

/**
 * The tests a set of changed files can break.
 * `codeOf(file)`: the JavaScript the file runs as now. `recorded(file)`: the same at the recording, undefined for a file that was not there.
 * Returns test -> why.
 */
export function impacted({ map, changed, removed = [], added = [], codeOf, recorded, exists = () => true }) {
  const why = new Map();
  const add = (t, w) => {
    if (!why.has(t) && exists(t)) why.set(t, w);
  };
  const tests = Object.entries(map.tests);
  const isTest = (f) => /\.test\.(ts|tsx|mts)$/.test(f);
  const loaders = (file, w) => {
    for (const [t, r] of tests) if (r.ran[file]) add(t, w);
  };
  const all = new Map();
  const recordedAnalysis = (file) => {
    if (!all.has(file)) {
      const c = recorded(file);
      all.set(file, c === undefined ? undefined : analyse(c));
    }
    return all.get(file);
  };
  const files = [...new Set(tests.flatMap(([, r]) => Object.keys(r.ran)))];
  const ranKey = (file, keys, w) => {
    for (const [t, r] of tests) if (r.ran[file]?.some((k) => keys.has(k) || k === '?')) add(t, w);
  };

  for (const [t, r] of tests) if (r.failed) add(t, 'failed when it last ran');
  for (const f of [...changed, ...added, ...removed]) {
    if (isTest(f)) add(f, 'changed itself');
    for (const [t, r] of tests) {
      if (r.reads.includes(f)) add(t, `reads ${f}`);
      if (r.spawned.includes(f)) add(t, `runs ${f}`);
    }
  }
  for (const f of [...added, ...removed]) {
    const dir = path.posix.dirname(f);
    for (const [t, r] of tests) if (r.dirs.includes(dir)) add(t, `lists ${dir}`);
  }
  for (const f of removed) loaders(f, `${f} was removed`);

  for (const f of changed) {
    if (isTest(f)) continue;
    const before = recordedAnalysis(f);
    if (!before) continue; // no test loaded it: only the tests that read it as text (above) can notice
    let after;
    try {
      after = analyse(codeOf(f));
    } catch {
      loaders(f, `${f} could not be compared`);
      continue;
    }
    const now = new Set(after.fns.map((x) => x.key));
    const gone = new Set(before.fns.filter((x) => !now.has(x.key)).map((x) => x.key));
    if (gone.size) ranKey(f, gone, `runs a changed function of ${f}`);

    // Top-level code: what a changed constant or class is named decides who can notice.
    const was = new Map(before.top.map((s) => [s.text, s]));
    const is = new Map(after.top.map((s) => [s.text, s]));
    const moved = [...before.top.filter((s) => !is.has(s.text)), ...after.top.filter((s) => !was.has(s.text))];
    if (moved.some((s) => s.names.length === 0)) {
      loaders(f, `${f} runs other code when it loads`);
      continue;
    }
    const names = new Set(moved.flatMap((s) => s.names));
    const queue = [...names];
    while (queue.length && names.size <= MAX_NAMES) {
      const n = queue.shift();
      const re = new RegExp(`(?<![\\w$])${n.replace(/\$/g, '\\$&')}(?![\\w$])`);
      for (const file of files) {
        const text = recorded(file);
        if (text === undefined || !re.test(text)) continue;
        const a = recordedAnalysis(file);
        const users = new Set(a.fns.filter((x) => re.test(x.text)).map((x) => x.key));
        if (users.size) ranKey(file, users, `runs code that uses ${n} (${f})`);
        for (const s of a.top) {
          if (!re.test(s.text) || s.names.includes(n)) continue;
          if (s.names.length === 0) loaders(file, `${file} uses ${n} when it loads`);
          for (const m of s.names) if (!names.has(m)) (names.add(m), queue.push(m));
        }
      }
    }
    if (names.size > MAX_NAMES) loaders(f, `${f}: a widely used constant changed`);
  }
  return why;
}

/** The recorded JavaScript of a file, from the map's folder. */
export const recordedCode = (dir) => {
  const cache = new Map();
  return (file) => {
    if (!cache.has(file)) {
      const p = path.join(dir, 'sources', sourceName(file));
      cache.set(file, fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined);
    }
    return cache.get(file);
  };
};
