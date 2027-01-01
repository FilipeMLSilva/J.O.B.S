#!/usr/bin/env node
// INNER LOOP ONLY, NEVER A GATE: run the tests a change can affect, not all 4600.
//   npm run test:changed            run the selection
//   npm run test:changed -- --dry   print what it would run and why, run nothing
//   npm run test:changed -- --record  run every test once and record which functions each one runs (needed once, then after big changes)
//   npm run test:changed -- --graph   ignore the recording and choose by imports (below)
// With a recording, a test is chosen when it ran a function whose code changed, uses a changed constant or class, or read, listed or started a changed file
// (impact-map.mjs). A comment, a type or a new function nobody calls yet chooses nothing. Without a recording, the import graph decides:
// "Changed" = files whose content differs from the last green `npm test` (the stamp's per-file hashes; there is no git here).
// Selection, every step printed:
//   1. tests that import a changed file, directly or through any chain (the TypeScript import graph, extension + headless)
//   2. an always-run safety net: the whole-tree scanning tests (extension/scripts/test-always.json) that import nothing from a change
//      but read every source file as text
//   3. tests that scan their own folder as text (readdirSync over their own directory) when a file in that folder changed (a NEW file in
//      a folder is invisible to any import graph)
//   4. EVERYTHING when a hub changed (reached by >= HUB_MIN tests, or the shared test environment), when a file the graph cannot see
//      changed (anything that is not extension/headless TypeScript: json, md, css, html, Rust, scripts, contracts), when a changed
//      file was removed, or when there is no green stamp to compare with.
// Blind spots (so the release gate stays the full `npm test` + `verify --fresh`): computed/dynamic imports, a test that reads a file by a
// path built at run time, behaviour only a real window shows.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { fileHashes, jobsRoot, readStamp, stampPath } from '../../scripts/test-stamp.mjs';
import { buildMap, impacted, MAP_VERSION, recordedCode, mergeMap, sourceName } from './impact-map.mjs';

export const HUB_MIN = 100;
/** Files every test leans on: a change here is "run everything" however few tests import it. */
export const HUB_FILES = ['extension/src/testEnv.ts'];
const GRAPH_ROOTS = ['extension/src', 'extension/test', 'headless/src', 'headless/test', 'headless/test-support'];
const TS_EXT = ['.ts', '.tsx', '.mts'];
const isTs = (f) => TS_EXT.some((e) => f.endsWith(e));
export const isTest = (f) => /\.test\.(ts|tsx|mts)$/.test(f);
const inGraph = (f) => isTs(f) && GRAPH_ROOTS.some((r) => f.startsWith(`${r}/`));

/** A test that lists a directory under its own source tree: it can fail because a file appeared or changed next to it. */
export function scansOwnFolder(text) {
  return /readdirSync|globSync|\.glob\(|readdir\(/.test(text) && /__dirname|import\.meta\.url|fileURLToPath|process\.cwd\(\)/.test(text);
}
/** A test that reaches OUT of its own folder to scan the tree (it joins the always-run set by itself, unless exempt). */
export function scansWholeTree(text) {
  return scansOwnFolder(text) && (/\.\.['"],\s*['"]\.\.|['"]\.\.\/\.\./.test(text) || /walk\(|listSrc\(|srcFiles|allSources|sourceFiles/.test(text) || /join\(__dirname,\s*['"]\.\.['"]\)\s*,|resolve\(__dirname,\s*['"]\.\.['"]/.test(text));
}

/** The always-run set: the tests found scanning the tree, plus the listed ones the rule above cannot see, minus the exempt. */
export function loadAlways(root) {
  const doc = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'scripts', 'test-always.json'), 'utf8'));
  const exempt = new Set(doc.exempt.map((e) => e.test));
  const found = listGraphFiles(root).filter((t) => isTest(t) && !exempt.has(t) && scansWholeTree(fs.readFileSync(path.join(root, t), 'utf8')));
  return [...new Set([...doc.always.map((e) => e.test), ...found])].sort();
}

/** deps: file -> Set of files it imports (only graph files). */
export function buildGraph(root, files = listGraphFiles(root)) {
  const set = new Set(files);
  const resolveSpec = (from, spec) => {
    if (!spec.startsWith('.')) return undefined;
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)).replace(/\.(m?js)$/, '');
    for (const c of [base, ...TS_EXT.map((e) => base + e), ...TS_EXT.map((e) => `${base}/index${e}`)]) if (set.has(c)) return c;
    return undefined;
  };
  const deps = new Map();
  for (const f of files) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    const info = ts.preProcessFile(text, true, true);
    const out = new Set();
    for (const i of info.importedFiles) {
      const r = resolveSpec(f, i.fileName);
      if (r) out.add(r);
    }
    for (const m of text.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const r = resolveSpec(f, m[1]);
      if (r) out.add(r);
    }
    deps.set(f, out);
  }
  const rdeps = new Map(files.map((f) => [f, new Set()]));
  for (const [f, ds] of deps) for (const d of ds) rdeps.get(d).add(f);
  return { files, deps, rdeps };
}

export function listGraphFiles(root) {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) return;
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const r = `${rel}/${e.name}`;
      if (e.isDirectory()) {
        if (e.name !== 'node_modules' && e.name !== 'dist' && e.name !== 'out') walk(r);
      } else if (isTs(e.name) && !e.name.endsWith('.d.ts')) out.push(r);
    }
  };
  for (const r of GRAPH_ROOTS) walk(r);
  return out.sort();
}

/** Tests that import `file` through any chain (the file itself counts when it is a test). */
export function testsReaching(graph, file) {
  const seen = new Set([file]);
  const stack = [file];
  while (stack.length) for (const r of graph.rdeps.get(stack.pop()) ?? []) if (!seen.has(r)) (seen.add(r), stack.push(r));
  return [...seen].filter(isTest);
}

/** The whole decision. Pure: takes the graph, the changed files and the file texts it needs; returns what to run and why. */
export function select({ root, graph, changed, removed = [], always, hasBaseline = true, hubMin = HUB_MIN, readText }) {
  const allTests = graph.files.filter(isTest);
  const reasons = new Map(); // test -> [reason]
  const add = (t, why) => reasons.set(t, [...(reasons.get(t) ?? []), why]);
  const notes = [];
  const everything = (why) => ({ all: true, why, selected: allTests, reasons, notes, total: allTests.length });
  if (!hasBaseline) return everything('no green stamp to compare with: run the full `npm test` once (it writes one)');
  if (changed.length === 0 && removed.length === 0) return { all: false, selected: [], reasons, notes: ['nothing changed since the last green run'], total: allTests.length, nothing: true };
  for (const f of removed) return everything(`${f} was removed: its importers cannot be found`);
  const invisible = changed.filter((f) => !inGraph(f));
  if (invisible.length) return everything(`a file the import graph cannot see changed: ${invisible.slice(0, 5).join(', ')}${invisible.length > 5 ? ` (+${invisible.length - 5})` : ''}`);
  for (const f of changed) {
    if (HUB_FILES.includes(f)) return everything(`${f} is the shared test environment`);
    const reach = testsReaching(graph, f);
    if (reach.length >= hubMin) return everything(`${f} is a hub: ${reach.length} tests (>= ${hubMin}) reach it`);
    if (reach.length === 0) notes.push(`${f}: no test imports it (entry point or asset): only the safety net applies`);
    for (const t of reach) add(t, t === f ? 'changed itself' : `imports ${f}`);
    // folder scanners
    const dir = path.posix.dirname(f);
    for (const t of allTests) {
      const td = path.posix.dirname(t);
      if (td === dir || path.posix.dirname(td) === dir) {
        if (reasons.has(t)) continue;
        if (scansOwnFolder(readText(t))) add(t, `scans its own folder, and ${f} changed in ${dir}`);
      }
    }
  }
  for (const t of always) if (graph.files.includes(t)) add(t, 'always-run safety net');
  return { all: false, selected: [...reasons.keys()].sort(), reasons, notes, total: allTests.length };
}

/** Where the recording lives: beside the green stamp. */
export const impactDir = (root) => path.join(path.dirname(stampPath(root)), 'impact');

/** Test files side by side: three quarters of the processors, so the PC stays usable and timing tests are not starved. */
const WIDTH = Math.max(2, Math.floor((os.availableParallelism?.() ?? os.cpus().length) * 0.75));

/** Runs test files the way `npm test` does. `record`: with the function recorder, into that folder. Returns the exit code. */
function runTests(root, files, record) {
  const tmp = path.join(root, 'scripts', 'with-data-tmp.mjs');
  const run = (cwd, imports, list) => {
    if (!list.length) return 0;
    const all = record ? [...imports, pathToFileURL(path.join(root, 'extension', 'scripts', 'impact-cover.mjs')).href] : imports;
    const args = [tmp, 'node', '--import', 'tsx', ...all.flatMap((i) => ['--import', i]), '--test', `--test-concurrency=${WIDTH}`, ...list];
    return spawnSync(process.execPath, args, { cwd: path.join(root, cwd), stdio: 'inherit', windowsHide: true, env: record ? { ...process.env, JOBS_IMPACT_DIR: record } : process.env }).status ?? 1;
  };
  const of = (p) => files.filter((t) => t.startsWith(`${p}/`)).map((t) => t.slice(p.length + 1));
  const ext = run('extension', ['./src/testEnv.ts', '../scripts/test-tmp-sweep.mjs'], of('extension'));
  const head = run('headless', ['../extension/src/testEnv.ts', '../scripts/test-tmp-sweep.mjs'], of('headless'));
  return ext || head;
}

/**
 * `--record`: runs every test with the recorder and keeps, next to the green stamp, what each one ran and read. The file hashes are taken before the run,
 * so an edit made during it counts as a change afterwards. A failing run keeps its recording too: the tests that ran say what they ran, pass or fail.
 */
export function record(root) {
  const dir = impactDir(root);
  const next = `${dir}.next`;
  fs.rmSync(next, { recursive: true, force: true });
  fs.mkdirSync(next, { recursive: true });
  const files = fileHashes(root);
  const started = Date.now();
  const code = runTests(root, listGraphFiles(root).filter(isTest), next);
  const map = buildMap(next);
  fs.writeFileSync(path.join(next, 'map.json'), JSON.stringify({ ...map, at: new Date().toISOString(), green: code === 0, files }));
  fs.rmSync(path.join(next, 'parts'), { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(next, dir);
  const red = Object.keys(map.tests).filter((t) => map.tests[t].failed);
  for (const t of red) console.log(`  FAILED ${t}`);
  console.log(`test:changed --record: ${Object.keys(map.tests).length} test files recorded in ${Math.round((Date.now() - started) / 1000)}s (${code === 0 ? 'all passed' : 'some FAILED'})`);
  return code;
}

/**
 * After a partial run: the recording moves on to the tree that was just tested, so the next change is compared with this one and the whole suite never has to
 * run again just to have a baseline. A test that failed stays picked until it passes. Left as it was when a changed file's code could not be read.
 */
function moveOn(root, sel, next) {
  const dir = impactDir(root);
  if (sel.changed.some((f) => isTs(f) && !isTest(f) && f in sel.map.files && sel.now[f] === undefined)) return;
  const merged = mergeMap(sel.map, buildMap(next), (t) => t in sel.cur);
  for (const f of fs.readdirSync(path.join(next, 'sources'))) if (!fs.existsSync(path.join(dir, 'sources', f))) fs.copyFileSync(path.join(next, 'sources', f), path.join(dir, 'sources', f));
  for (const [f, js] of Object.entries(sel.now)) if (js !== undefined) fs.writeFileSync(path.join(dir, 'sources', sourceName(f)), js);
  for (const f of sel.removed) fs.rmSync(path.join(dir, 'sources', sourceName(f)), { force: true });
  const tmp = path.join(dir, 'map.json.tmp');
  fs.writeFileSync(tmp, JSON.stringify({ ...merged, at: new Date().toISOString(), green: Object.values(merged.tests).every((t) => !t.failed), files: sel.cur }));
  fs.renameSync(tmp, path.join(dir, 'map.json'));
}

/** The JavaScript the changed files run as now, through the tests' own loader (a child process: this one has no loader). */
function codeNow(root, files) {
  if (!files.length) return {};
  const out = path.join(os.tmpdir(), `jobs-impact-${process.pid}.json`);
  try {
    const r = spawnSync(process.execPath, ['--import', 'tsx', path.join('scripts', 'impact-code.cjs'), out, ...files.map((f) => path.join(root, f))], { cwd: path.join(root, 'extension'), encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) return {};
    const got = JSON.parse(fs.readFileSync(out, 'utf8'));
    return Object.fromEntries(files.map((f) => [f, got[path.join(root, f)] ?? undefined]));
  } finally {
    fs.rmSync(out, { force: true });
  }
}

/** The tests the change can break, by what each test really ran; undefined with no usable recording (then the import graph decides). */
export function selectByImpact(root) {
  const dir = impactDir(root);
  let map;
  try {
    map = JSON.parse(fs.readFileSync(path.join(dir, 'map.json'), 'utf8'));
  } catch {
    return undefined;
  }
  if (map.version !== MAP_VERSION || !map.files) return undefined;
  const cur = fileHashes(root);
  const changed = Object.keys(cur).filter((f) => f in map.files && map.files[f] !== cur[f]);
  const added = Object.keys(cur).filter((f) => !(f in map.files));
  const removed = Object.keys(map.files).filter((f) => !(f in cur));
  const now = codeNow(root, changed.filter((f) => isTs(f) && !isTest(f)));
  const why = impacted({ map, changed, added, removed, recorded: recordedCode(dir), codeOf: (f) => now[f] ?? fail(f), exists: (t) => t in cur });
  // A test the recording never saw has no record to go by: it runs.
  const total = listGraphFiles(root).filter(isTest);
  for (const t of total) if (!(t in map.tests) && !why.has(t)) why.set(t, 'never recorded');
  return { why, changed: [...changed, ...added], removed, total: total.length, at: map.at, map, cur, now };
}
const fail = (f) => {
  throw new Error(`no code for ${f}`);
};

function main() {
  const root = jobsRoot();
  const dry = process.argv.includes('--dry');
  if (process.argv.includes('--record')) return record(root);
  const byRun = process.argv.includes('--graph') ? undefined : selectByImpact(root);
  if (byRun) {
    const list = [...byRun.why.keys()].sort();
    console.log(`test:changed: what each test ran, recorded ${byRun.at}. ${byRun.changed.length} file(s) changed since, ${byRun.removed.length} removed.`);
    console.log(`selected ${list.length} of ${byRun.total} test files${list.length ? ':' : ', nothing to run.'}`);
    for (const f of list) console.log(`  ${f}  (${byRun.why.get(f)})`);
    if (dry || !list.length) return 0;
    const started = Date.now();
    const next = `${impactDir(root)}.next`;
    fs.rmSync(next, { recursive: true, force: true });
    for (const d of ['parts', 'sources']) fs.mkdirSync(path.join(next, d), { recursive: true });
    const code = runTests(root, list, next);
    moveOn(root, byRun, next);
    fs.rmSync(next, { recursive: true, force: true });
    console.log(`test:changed: ${list.length} of ${byRun.total} test files in ${Math.round((Date.now() - started) / 1000)}s, ${code === 0 ? 'all passed' : 'FAILED'} (the full npm test runs once, at the end)`);
    return code;
  }
  if (!process.argv.includes('--graph')) {
    console.log('test:changed: nothing recorded yet, so everything runs once with the recorder; after this only what a change can break.');
    return dry ? 0 : record(root);
  }
  const stamp = readStamp(stampPath(root));
  const baseline = stamp.stamp && stamp.stamp.files ? stamp.stamp.files : undefined;
  const cur = fileHashes(root);
  const changed = baseline ? Object.keys(cur).filter((f) => baseline[f] !== cur[f]) : [];
  const removed = baseline ? Object.keys(baseline).filter((f) => !(f in cur)) : [];
  const graph = buildGraph(root);
  const cache = new Map();
  const readText = (t) => {
    if (!cache.has(t)) cache.set(t, fs.readFileSync(path.join(root, t), 'utf8'));
    return cache.get(t);
  };
  const sel = select({ root, graph, changed, removed, always: loadAlways(root), hasBaseline: Boolean(baseline), readText });

  console.log(`test:changed (inner loop only, never a gate). baseline: ${stamp.stamp ? `green run of ${stamp.stamp.at}, hash ${stamp.stamp.hash.slice(0, 8)}` : stamp.reason}`);
  if (changed.length || removed.length) console.log(`changed since then: ${changed.length} file(s) changed, ${removed.length} removed${changed.length ? `: ${changed.slice(0, 12).join(', ')}${changed.length > 12 ? ' ...' : ''}` : ''}`);
  for (const n of sel.notes) console.log(`note: ${n}`);
  if (sel.nothing) {
    console.log('selected 0 of ' + sel.total + ' tests: nothing to run.');
    return 0;
  }
  if (sel.all) {
    console.log(`RUN EVERYTHING: ${sel.why}`);
  } else {
    console.log(`selected ${sel.selected.length} of ${sel.total} tests, ${sel.total - sel.selected.length} skipped:`);
    for (const t of sel.selected) console.log(`  ${t}  (${sel.reasons.get(t)[0]}${sel.reasons.get(t).length > 1 ? ` +${sel.reasons.get(t).length - 1} more` : ''})`);
  }
  if (dry) return 0;
  const started = Date.now();
  const tmp = path.join(root, 'scripts', 'with-data-tmp.mjs');
  let code = 0;
  if (sel.all) {
    // The same command as `npm test` (so a green full run also refreshes the baseline).
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'test-run.mjs')], { cwd: path.join(root, 'extension'), stdio: 'inherit', windowsHide: true });
    return r.status ?? 1;
  }
  const run = (cwd, imports, files) => {
    if (!files.length) return 0;
    const args = [tmp, 'node', '--import', 'tsx', ...imports.flatMap((i) => ['--import', i]), '--test', ...files];
    return spawnSync(process.execPath, args, { cwd: path.join(root, cwd), stdio: 'inherit', windowsHide: true }).status ?? 1;
  };
  const ext = sel.selected.filter((t) => t.startsWith('extension/')).map((t) => t.slice('extension/'.length));
  const head = sel.selected.filter((t) => t.startsWith('headless/')).map((t) => t.slice('headless/'.length));
  code = run('extension', ['./src/testEnv.ts', '../scripts/test-tmp-sweep.mjs'], ext) || run('headless', ['../extension/src/testEnv.ts', '../scripts/test-tmp-sweep.mjs'], head);
  console.log(`test:changed: ${sel.selected.length} of ${sel.total} tests in ${Math.round((Date.now() - started) / 1000)}s, ${code === 0 ? 'all passed' : 'FAILED'} (selection only: run the full npm test before you call it done)`);
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) process.exit(main());
