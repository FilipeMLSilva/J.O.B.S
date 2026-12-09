// E4 check: no `vscode` import anywhere under headless/, nor anywhere in the
// extension modules the host reaches. Also the same no-network rule jobs-lint
// applies to extension/src (jobs-lint scans only that folder, so it is
// repeated here for headless/): no http/https/net/tls/dgram/undici/axios/ws
// imports and no fetch/XMLHttpRequest/WebSocket globals.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

const headlessSrc = __dirname;
const IMPORT_RE = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function specifiers(src: string): string[] {
  const out: string[] = [];
  for (const m of stripComments(src).matchAll(IMPORT_RE)) out.push(m[1] ?? m[2] ?? m[3] ?? m[4]);
  return out;
}

function tsFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : tsFiles(p);
    return e.name.endsWith('.ts') ? [p] : [];
  });
}

/** Every file reachable from `entries` by relative imports. */
function reachable(entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of specifiers(fs.readFileSync(file, 'utf8'))) {
      if (!spec.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts'));
      if (fs.existsSync(target)) queue.push(target);
      else assert.fail(`${file} imports '${spec}', which does not resolve`);
    }
  }
  return seen;
}

const nonTest = tsFiles(headlessSrc).filter((f) => !f.endsWith('.test.ts'));

test('no file under headless/ imports vscode', () => {
  for (const file of tsFiles(path.resolve(headlessSrc, '..'))) {
    for (const spec of specifiers(fs.readFileSync(file, 'utf8'))) {
      assert.notEqual(spec, 'vscode', `${file} imports vscode`);
    }
  }
});

test('nothing the host reaches imports vscode (transitively, through extension/src)', () => {
  const files = reachable(nonTest);
  assert.ok(files.size > nonTest.length, 'expected the host to reach extension modules');
  for (const file of files) {
    for (const spec of specifiers(fs.readFileSync(file, 'utf8'))) {
      assert.notEqual(spec, 'vscode', `${file} imports vscode`);
    }
  }
});

test('headless/ source has no direct network access', () => {
  const bannedModules = new Set(['http', 'https', 'net', 'tls', 'dgram', 'undici', 'axios', 'ws']);
  for (const file of nonTest) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    for (const spec of specifiers(src)) {
      assert.ok(!bannedModules.has(spec.replace(/^node:/, '')), `${file} imports ${spec}`);
    }
    assert.ok(!/\b(fetch|XMLHttpRequest|WebSocket)\s*\(|new\s+(XMLHttpRequest|WebSocket)\b/.test(src), `${file} uses a network global`);
  }
});

test('the host never names a merge command', () => {
  for (const file of nonTest) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    assert.ok(!/['"]merge['"]/.test(src), `${file} names a merge command`);
  }
});
