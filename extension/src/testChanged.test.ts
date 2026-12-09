// `npm run test:changed` (extension/scripts/test-changed.mjs): the inner-loop selector. It is never a gate, but it must never silently skip
// a test that the change can break. Two-way: what it must select, what it may skip, when it must say "run everything", and a guard that
// fails when a new whole-tree scanning test is not in the always-run set.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import './testEnv.js';
// @ts-expect-error a plain .mjs script with no type declarations
import { buildGraph, listGraphFiles, loadAlways, scansWholeTree, select, testsReaching, isTest } from '../scripts/test-changed.mjs';

const root = path.resolve(__dirname, '..', '..');

/** A synthetic graph: edges are [importer, imported]. */
function graphOf(edges: [string, string][], extra: string[] = []) {
  const files = [...new Set([...edges.flat(), ...extra])].sort();
  const deps = new Map<string, Set<string>>(files.map((f) => [f, new Set<string>()]));
  const rdeps = new Map<string, Set<string>>(files.map((f) => [f, new Set<string>()]));
  for (const [a, b] of edges) {
    deps.get(a)!.add(b);
    rdeps.get(b)!.add(a);
  }
  return { files, deps, rdeps };
}
const E = (p: string) => `extension/src/${p}`;
const g = graphOf(
  [
    [E('a/a.test.ts'), E('a/a.ts')],
    [E('b/b.test.ts'), E('b/b.ts')],
    [E('b/b.ts'), E('shared/util.ts')], // b imports util, so a change to util reaches b.test through b.ts
    [E('c/c.test.ts'), E('shared/util.ts')],
    [E('d/d.test.ts'), E('d/d.ts')],
    [E('guard/all.test.ts'), E('guard/x.ts')],
    [E('scan/scan.test.ts'), E('scan/s.ts')],
  ],
  [E('lonely/entry.ts'), E('scan/new-file.ts')],
);
const texts: Record<string, string> = { [E('scan/scan.test.ts')]: "readdirSync(__dirname)\n", [E('a/a.test.ts')]: '', [E('b/b.test.ts')]: '', [E('c/c.test.ts')]: '', [E('d/d.test.ts')]: '', [E('guard/all.test.ts')]: '' };
const readText = (t: string) => texts[t] ?? '';
const pick = (changed: string[], over: Record<string, unknown> = {}) => select({ root, graph: g, changed, always: [E('guard/all.test.ts')], readText, hubMin: 3, ...over });

test('a change selects the tests that import it, directly or through a chain, plus the always-run net, and nothing else', () => {
  const r = pick([E('a/a.ts')]);
  assert.equal(r.all, false);
  assert.deepEqual(r.selected, [E('a/a.test.ts'), E('guard/all.test.ts')]);
  const chain = pick([E('shared/util.ts')], { hubMin: 99 });
  assert.deepEqual(chain.selected, [E('b/b.test.ts'), E('c/c.test.ts'), E('guard/all.test.ts')], 'util reaches b.test via b.ts');
  assert.deepEqual(testsReaching(g, E('shared/util.ts')).sort(), [E('b/b.test.ts'), E('c/c.test.ts')]);
});

test('a changed test file selects itself', () => {
  assert.deepEqual(pick([E('d/d.test.ts')]).selected, [E('d/d.test.ts'), E('guard/all.test.ts')]);
});

test('a hub (reached by hubMin tests or more) means run everything, and says why', () => {
  const r = pick([E('shared/util.ts')], { hubMin: 2 });
  assert.equal(r.all, true);
  assert.match(r.why, /hub: 2 tests \(>= 2\) reach it/);
  assert.equal(r.selected.length, 6);
});

test('the shared test environment is always a hub', () => {
  const gg = graphOf([[E('a/a.test.ts'), E('testEnv.ts')]]);
  const r = select({ root, graph: gg, changed: [E('testEnv.ts')], always: [], readText, hubMin: 99 });
  assert.equal(r.all, true);
  assert.match(r.why, /shared test environment/);
});

test('a file the graph cannot see (json, md, css, Rust, scripts, contracts) means run everything', () => {
  for (const f of ['extension/package.json', 'extension/CHANGELOG.md', 'extension/media/x.css', 'jobs-core/src/main.rs', 'contracts/jira.jsonl', 'scripts/test-stamp.mjs', 'extension/scripts/build.mjs', 'HUMAN-CHECKLIST.md']) {
    const r = pick([E('a/a.ts'), f]);
    assert.equal(r.all, true, f);
    assert.match(r.why, /cannot see/, f);
  }
});

test('a removed file, or no baseline, means run everything', () => {
  assert.equal(pick([], { removed: [E('a/a.ts')] }).all, true);
  const nb = pick([E('a/a.ts')], { hasBaseline: false });
  assert.equal(nb.all, true);
  assert.match(nb.why, /no green stamp/);
});

test('nothing changed means nothing to run', () => {
  const r = pick([]);
  assert.equal(r.nothing, true);
  assert.deepEqual(r.selected, []);
});

test('a file no test imports still gets the safety net, and says so', () => {
  const r = pick([E('lonely/entry.ts')]);
  assert.deepEqual(r.selected, [E('guard/all.test.ts')]);
  assert.match(r.notes.join('\n'), /no test imports it/);
});

test('a new file next to a test that scans its own folder selects that test', () => {
  const r = pick([E('scan/new-file.ts')]);
  assert.deepEqual(r.selected, [E('guard/all.test.ts'), E('scan/scan.test.ts')]);
  assert.match(r.reasons.get(E('scan/scan.test.ts'))[0], /scans its own folder/);
  const other = pick([E('a/a.ts')]);
  assert.equal(other.selected.includes(E('scan/scan.test.ts')), false, 'a change elsewhere does not pull it in');
});

test('every selected test carries a reason', () => {
  const r = pick([E('b/b.ts')]);
  for (const t of r.selected) assert.ok(r.reasons.get(t).length > 0, t);
});

// ---- the real tree

test('real graph: a core module is reached by its own test, and the graph crosses into headless', () => {
  const graph = buildGraph(root);
  assert.ok(graph.files.length > 1000, `${graph.files.length} files`);
  const tests = (graph.files as string[]).filter(isTest);
  assert.ok(tests.length > 400, `${tests.length} tests`);
  const reach = testsReaching(graph, 'extension/src/po/actions/readyGate.ts') as string[];
  assert.ok(reach.some((t) => t.endsWith('.test.ts')), 'readyGate is imported by tests');
  const guardReach = testsReaching(graph, 'extension/src/resilience/sidecarGuard.ts') as string[];
  assert.ok(guardReach.some((t) => t.startsWith('headless/')), 'sidecarGuard.ts reaches headless tests');
});

test('GUARD: every test that scans outside its own folder is in the always-run set (test-always.json) or exempt with a reason', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(root, 'extension', 'scripts', 'test-always.json'), 'utf8')) as { always: { test: string }[]; exempt: { test: string; why: string }[] };
  const always = new Set(doc.always.map((e) => e.test));
  const exempt = new Set(doc.exempt.map((e) => e.test));
  for (const e of doc.exempt) assert.ok(e.why.length > 10, `${e.test} needs a reason`);
  const missing: string[] = [];
  for (const t of listGraphFiles(root) as string[]) {
    if (!isTest(t)) continue;
    if (scansWholeTree(fs.readFileSync(path.join(root, t), 'utf8')) && !always.has(t) && !exempt.has(t)) missing.push(t);
  }
  assert.deepEqual(missing, [], `these tests scan the source tree but are not in extension/scripts/test-always.json: add them (or to "exempt" with a reason)`);
  const files = new Set(listGraphFiles(root) as string[]);
  for (const t of [...always, ...exempt]) assert.ok(files.has(t), `${t} is listed but does not exist`);
  assert.deepEqual((loadAlways(root) as string[]).slice().sort(), [...always].sort());
});
