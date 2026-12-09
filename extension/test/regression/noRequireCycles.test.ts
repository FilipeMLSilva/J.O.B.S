// Structural guard: no runtime require cycles in extension/src.
// Shipped review/integration.ts <-> review/input.ts: every unit test passed, and Node 24 threw ERR_REQUIRE_CYCLE_MODULE in the sandbox.
// The graph below is the STATIC TOP-LEVEL import graph of the non-test .ts files: type-only imports and anything inside a function
// body (a lazy `await import()` / `require()`) are not edges, because only top-level imports run while a module loads.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { test } from 'node:test';
import ts from 'typescript';

const SRC = resolve(__dirname, '..', '..', 'src');

/** Cycles that already exist and may only shrink: each is the sorted list of its files, relative to src, joined by " <-> ". Found in the tree at 2.5.1 S0 and left as they are (none has thrown: each side calls the other only inside functions); remove an entry when its cycle is broken. */
const BASELINE: string[] = [
  'mode/statusBar.ts <-> notify/register.ts',
  'autonomy/register.ts <-> backlog/register.ts <-> devagent/pipeline/host.ts',
  'expose/index.ts <-> mechanism/panel.ts',
];

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name !== 'node_modules') sources(p, out);
    } else if (e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

function resolveSpec(from: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const base = resolve(dirname(from), spec.replace(/\.m?js$/, ''));
  for (const c of [`${base}.ts`, join(base, 'index.ts')]) if (existsSync(c)) return c;
  return undefined;
}

/** The top-level, value (not type-only) imports of one source text, as module specifiers. */
function topLevelImports(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const specs: string[] = [];
  const lit = (n: ts.Node | undefined): string | undefined => (n && ts.isStringLiteralLike(n) ? n.text : undefined);
  const requireOf = (n: ts.Node | undefined): string | undefined =>
    n && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'require' ? lit(n.arguments[0]) : undefined;
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const c = st.importClause;
      if (c?.isTypeOnly) continue;
      const nb = c?.namedBindings;
      // `import { type A, type B } from` loads nothing at runtime once the types are erased.
      if (c && !c.name && nb && ts.isNamedImports(nb) && nb.elements.length > 0 && nb.elements.every((e) => e.isTypeOnly)) continue;
      const s = lit(st.moduleSpecifier);
      if (s) specs.push(s);
    } else if (ts.isExportDeclaration(st)) {
      if (st.isTypeOnly) continue;
      const s = lit(st.moduleSpecifier);
      if (s) specs.push(s);
    } else if (ts.isImportEqualsDeclaration(st) && ts.isExternalModuleReference(st.moduleReference)) {
      if (!st.isTypeOnly) {
        const s = lit(st.moduleReference.expression);
        if (s) specs.push(s);
      }
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const s = requireOf(d.initializer);
        if (s) specs.push(s);
      }
    } else if (ts.isExpressionStatement(st)) {
      const s = requireOf(st.expression);
      if (s) specs.push(s);
    }
  }
  return specs;
}

function buildGraph(dir: string): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const f of sources(dir)) {
    const deps = new Set<string>();
    for (const s of topLevelImports(f, readFileSync(f, 'utf8'))) {
      const r = resolveSpec(f, s);
      if (r) deps.add(r);
    }
    graph.set(f, [...deps]);
  }
  return graph;
}

/** Every cyclic group once, as a path that ends where it starts (Tarjan strongly connected components, then one loop through each). */
function findCycles(graph: Map<string, string[]>): string[][] {
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const on = new Set<string>();
  const sccs: string[][] = [];
  const visit = (v: string): void => {
    idx.set(v, index);
    low.set(v, index++);
    stack.push(v);
    on.add(v);
    for (const w of graph.get(v) ?? []) {
      if (!idx.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      let w: string;
      do {
        w = stack.pop()!;
        on.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || (graph.get(v) ?? []).includes(v)) sccs.push(comp);
    }
  };
  for (const v of graph.keys()) if (!idx.has(v)) visit(v);
  return sccs.map((comp) => {
    const inComp = new Set(comp);
    const start = [...comp].sort()[0]!;
    const path = [start];
    const seen = new Set([start]);
    for (let cur = start; ; ) {
      const next = (graph.get(cur) ?? []).filter((n) => inComp.has(n)).sort();
      const n = next.find((x) => !seen.has(x)) ?? next[0]!;
      path.push(n);
      if (seen.has(n)) return path.slice(path.indexOf(n));
      seen.add(n);
      cur = n;
    }
  });
}

const rel = (f: string): string => relative(SRC, f).split(sep).join('/');
const keyOf = (cycle: string[]): string => [...new Set(cycle.slice(0, -1).map(rel))].sort().join(' <-> ');
const show = (cycle: string[]): string => cycle.map(rel).join(' -> ');

test('no runtime require cycles among the top-level imports of extension/src', () => {
  const found = new Map(findCycles(buildGraph(SRC)).map((c) => [keyOf(c), c]));
  assert.deepEqual(
    [...found].filter(([k]) => !BASELINE.includes(k)).map(([, c]) => `CYCLE ${show(c)}`),
    [],
    'a require cycle: make one of these imports lazy (inside the function that needs it) or move the shared piece into a leaf module',
  );
  assert.deepEqual(
    BASELINE.filter((k) => !found.has(k)),
    [],
    'a baseline cycle no longer exists: delete it from BASELINE (the list may only shrink)',
  );
});

test('the cycle finder: finds a loop, ignores type-only and lazy imports', () => {
  const loop = new Map<string, string[]>([['/s/a.ts', ['/s/b.ts']], ['/s/b.ts', ['/s/a.ts']], ['/s/c.ts', ['/s/a.ts']]]);
  assert.equal(findCycles(loop).length, 1);
  assert.deepEqual(findCycles(new Map([['/s/a.ts', ['/s/b.ts']], ['/s/b.ts', []]])), []);
  assert.deepEqual(
    topLevelImports('x.ts', "import { a } from './a.js';\nimport type { B } from './b.js';\nimport { type C } from './c.js';\nexport { d } from './d.js';\nexport type { E } from './e.js';"),
    ['./a.js', './d.js'],
  );
  assert.deepEqual(topLevelImports('x.ts', "async function f() { const { x } = await import('./lazy.js'); }\nconst y = () => require('./lazy2.js');"), []);
});
