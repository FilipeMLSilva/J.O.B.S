// The relative imports of the changed files that point at nothing. Checked before the repository's own
// checks, so the writer is told the exact import and the files it may mean. JavaScript and TypeScript (with React Native's platform files)
// and Python. Read only; no `vscode` import.

import { promises as fsp } from 'node:fs';
import { builtinModules } from 'node:module';
import { dirname, extname, join, normalize, relative } from 'node:path';
import { gitIgnored } from './checks.js';

const JS_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
// Any quoted specifier is read; a relative one is always checked, a bare one only when a tsconfig `paths` pattern claims it.
const JS_SPEC = [
  /\bfrom\s*['"]([^'"\s]+)['"]/g,
  /\bimport\s*['"]([^'"\s]+)['"]/g,
  /\brequire\(\s*['"]([^'"\s]+)['"]\s*\)/g,
  /\bimport\(\s*['"]([^'"\s]+)['"]\s*\)/g,
  /\b(?:jest|vi)\.(?:mock|requireActual|doMock|unmock)\(\s*['"]([^'"\s]+)['"]/g,
];
const RELATIVE = /^\.{1,2}\//;
/** ESM names the OUTPUT file (`./x.js`) while the source is `x.ts` / `x.tsx` / `x.d.ts`; `.mjs` is `.mts`, `.cjs` is `.cts`. */
const ESM_SOURCES: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts', '.d.mts'],
  '.cjs': ['.cts', '.d.cts'],
};
const JS_EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json', '.d.ts'];
const PLATFORMS = ['', '.ios', '.android', '.native', '.web'];

export interface MissingImport {
  file: string;
  line: number;
  spec: string;
  /** Repository-relative path the import resolves to (without an extension). */
  target: string;
  /** Files with the same name elsewhere in the folder above, the likely meaning. */
  near: string[];
}

/**
 * Node's own modules are never files of the repository.
 */
const BUILTINS = new Set(builtinModules.flatMap((m) => [m, m.replace(/^node:/, '')]));
export function isNodeBuiltin(spec: string): boolean {
  if (spec.startsWith('node:')) return true;
  return BUILTINS.has(spec) || BUILTINS.has(spec.split('/')[0]!);
}

/** The package a bare specifier names: `lodash/fp` is `lodash`, `@scope/pkg/x` is `@scope/pkg`. */
const packageOf = (spec: string): string => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');

/** A bare specifier installed in a `node_modules` at or above `fromDir` (up to `root`): TypeScript falls back to it when no paths target resolves. */
async function installedPackage(root: string, fromDir: string, spec: string): Promise<boolean> {
  const stop = normalize(root);
  for (let dir = normalize(fromDir); ; dir = dirname(dir)) {
    if (await exists(join(dir, 'node_modules', packageOf(spec)))) return true;
    if (dir === stop || dirname(dir) === dir) return false;
  }
}

const exists = (p: string): Promise<boolean> => fsp.access(p).then(() => true, () => false);

async function resolvesJs(base: string): Promise<boolean> {
  const esm = /\.(?:js|jsx|mjs|cjs)$/.exec(base)?.[0];
  if (esm) {
    const stem = base.slice(0, -esm.length);
    for (const e of ESM_SOURCES[esm]!) if (await exists(`${stem}${e}`)) return true;
  }
  for (const p of PLATFORMS) for (const e of JS_EXTS) if (await exists(`${base}${p}${e}`)) return true;
  for (const e of JS_EXTS.slice(1)) for (const p of PLATFORMS) if (await exists(join(base, `index${p}${e}`))) return true;
  return false;
}

async function resolvesPy(base: string): Promise<boolean> {
  return (await exists(`${base}.py`)) || (await exists(join(base, '__init__.py'))) || (await exists(base));
}

/** Files named like `target`'s last segment in the folders around it (one level up, then two), relative to `root`. */
async function nearby(root: string, abs: string): Promise<string[]> {
  const name = abs.split(/[\\/]/).pop()!.toLowerCase();
  const out: string[] = [];
  for (const dir of [dirname(abs), dirname(dirname(abs))]) {
    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const stem = e.name.replace(/\.[^.]+$/, '').toLowerCase();
      if (stem.includes(name.replace(/screen$|view$|component$/, '')) || name.includes(stem)) out.push(relative(root, join(dir, e.name)).replace(/\\/g, '/'));
      if (out.length >= 4) return out;
    }
  }
  return out;
}

interface PathsConfig {
  /** Absolute folder the patterns' targets are relative to. */
  base: string;
  paths: [pattern: string, targets: string[]][];
}

/** A tsconfig is JSON with comments and trailing commas: strip them without touching the inside of a string. */
function looseJson(text: string): unknown {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2);
      if (i < 0) break;
      i++;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** The `paths` of the nearest tsconfig.json / jsconfig.json at or above `fromDir` (stopping at `root`), if it has any. Never throws. */
async function pathsConfigFor(root: string, fromDir: string, cache: Map<string, PathsConfig | null>): Promise<PathsConfig | null> {
  const stop = normalize(root);
  let dir = normalize(fromDir);
  const walked: string[] = [];
  for (;;) {
    if (cache.has(dir)) {
      const hit = cache.get(dir)!;
      for (const w of walked) cache.set(w, hit);
      return hit;
    }
    walked.push(dir);
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      const text = await fsp.readFile(join(dir, name), 'utf8').catch(() => undefined);
      if (text === undefined) continue;
      let found: PathsConfig | null = null;
      try {
        const o = (looseJson(text) as { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } }).compilerOptions;
        if (o?.paths && typeof o.paths === 'object') {
          found = { base: normalize(join(dir, o.baseUrl ?? '.')), paths: Object.entries(o.paths).filter(([, t]) => Array.isArray(t)) };
        }
      } catch {
        // an unreadable tsconfig: its paths are not known, so nothing is claimed by them
      }
      for (const w of walked) cache.set(w, found);
      return found;
    }
    if (dir === stop || dirname(dir) === dir) {
      for (const w of walked) cache.set(w, null);
      return null;
    }
    dir = dirname(dir);
  }
}

/** The target patterns of the `paths` entry that claims `spec` (an exact key, or the longest `prefix*suffix` match), with `*` filled in. */
function pathsTargets(cfg: PathsConfig, spec: string): string[] | undefined {
  let best: { len: number; targets: string[] } | undefined;
  for (const [pattern, targets] of cfg.paths) {
    const star = pattern.indexOf('*');
    if (star < 0) {
      if (pattern === spec && (!best || pattern.length > best.len)) best = { len: pattern.length, targets: targets.slice() };
      continue;
    }
    const pre = pattern.slice(0, star);
    const post = pattern.slice(star + 1);
    if (spec.length >= pre.length + post.length && spec.startsWith(pre) && spec.endsWith(post) && (!best || pre.length > best.len)) {
      const mid = spec.slice(pre.length, spec.length - post.length);
      best = { len: pre.length, targets: targets.map((t) => t.replace('*', mid)) };
    }
  }
  return best?.targets;
}

/** The text with JS comments blanked, line breaks kept: a commented-out import is not an import. A quote ends at its line, so a stray one spoils one line only. */
function withoutComments(text: string): string {
  let out = '';
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') {
        out += c + (text[i + 1] ?? '');
        i++;
        continue;
      }
      if (c === quote || (c === '\n' && quote !== '`')) quote = '';
    } else if (c === '/' && text[i + 1] === '/') {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
      continue;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end >= 0) {
        out += text.slice(i, end + 2).replace(/[^\n]/g, '');
        i = end + 1;
        continue;
      }
    } else if (c === "'" || c === '"' || c === '`') quote = c;
    out += c;
  }
  return out;
}

/** What a unified diff did: the lines each file gained (trimmed text, since line numbers differ between its committed and pending halves) and the files it removed. */
function readDiff(diff: string): { added: Map<string, Set<string>>; removed: string[] } {
  const added = new Map<string, Set<string>>();
  const removed: string[] = [];
  let lines: Set<string> | undefined;
  let from = '';
  let header = false;
  for (const l of diff.split(/\r?\n/)) {
    if (l.startsWith('diff --git ')) {
      header = true;
      lines = undefined;
    } else if (header && l.startsWith('rename from ')) removed.push(l.slice(12));
    else if (header && l.startsWith('rename to ')) {
      const to = l.slice(10);
      lines = added.get(to) ?? new Set();
      added.set(to, lines);
    } else if (header && l.startsWith('--- ')) from = l.slice(4).replace(/^[aciw]\//, '');
    else if (header && l.startsWith('+++ ')) {
      const to = l.slice(4).replace(/\t$/, '').replace(/^[bciw]\//, '');
      if (to === '/dev/null') removed.push(from);
      else {
        lines = added.get(to) ?? new Set();
        added.set(to, lines);
      }
    } else if (l.startsWith('@@')) header = false;
    else if (!header && l.startsWith('+')) lines?.add(l.slice(1).trim());
  }
  return { added, removed };
}

/**
 * Does git ignore what an import points at (a generated file, absent from a fresh worktree)? A rule that also ignores any other name with that extension
 * (`*.js` in a TypeScript repository) says nothing about this target. Not a git checkout, or no git: no.
 */
async function gitIgnores(root: string, base: string): Promise<boolean> {
  const rel = relative(root, base).replace(/\\/g, '/');
  const probe = join(dirname(rel), 'jobs-probe-name').replace(/\\/g, '/');
  const pairs: [string, string][] = [];
  const own = extname(rel);
  pairs.push([rel, `${probe}${own}`]);
  for (const e of [...JS_EXTS.slice(1), '.py']) pairs.push([`${rel}${e}`, `${probe}${e}`]);
  // the folders above it: a whole ignored folder (the control beside the target is ignored there too, so it is asked apart)
  const folders: string[] = [];
  for (let d = dirname(rel); d !== '.' && d !== dirname(d); d = dirname(d)) folders.push(`${d.replace(/\\/g, '/')}/`);
  const ignored = await gitIgnored(root, [...pairs.flat(), ...folders]);
  return folders.some((f) => ignored.has(f)) || pairs.some(([target, control]) => ignored.has(target) && !ignored.has(control));
}

/** The relative imports in `files` (repository-relative, changed by the run) that resolve to no file. Never throws.
 * With the change's unified `diff`, only the import lines it adds are judged (and older ones pointing at a file it removes): the rest was so before the run.
 * A file the diff does not show is judged whole. Comments and targets git ignores are never reported.
 */
export async function missingImports(root: string, files: readonly string[], options: { diff?: string } = {}): Promise<MissingImport[]> {
  const change = options.diff ? readDiff(options.diff) : undefined;
  const gone = (change?.removed ?? []).map((p) => p.replace(/(\.d)?\.[^./]+$/, ''));
  const out: MissingImport[] = [];
  const pathsCache = new Map<string, PathsConfig | null>();
  for (const file of files) {
    const py = file.endsWith('.py');
    if (!JS_FILE.test(file) && !py) continue;
    const text = await fsp.readFile(join(root, file), 'utf8').catch(() => undefined);
    if (text === undefined) continue;
    const lines = (py ? text : withoutComments(text)).split(/\r?\n/);
    const raw = text.split(/\r?\n/);
    const added = change?.added.get(file.replace(/\\/g, '/'));
    const seen = new Set<string>();
    lines.forEach((l, i) => {
      if (py) {
        const m = /^\s*from\s+(\.+)([\w.]*)\s+import\b/.exec(l);
        if (m) seen.add(`${i}\u0000${m[1]}\u0000${m[2]}`);
        return;
      }
      for (const re of JS_SPEC) for (const m of l.matchAll(re)) seen.add(`${i}\u0000${m[1]}`);
    });
    const report = async (i: number, spec: string, base: string): Promise<void> => {
      const target = relative(root, base).replace(/\\/g, '/');
      const stem = target.replace(/\.(?:js|jsx|mjs|cjs|ts|tsx)$/, '');
      if (added && !added.has(raw[i]!.trim()) && !gone.some((g) => g === stem || g === `${stem}/index`)) return;
      if (await gitIgnores(root, base)) return;
      out.push({ file, line: i + 1, spec, target, near: await nearby(root, base) });
    };
    for (const entry of seen) {
      const [i, a, b] = entry.split('\u0000') as [string, string, string?];
      let base: string;
      let spec: string;
      if (py) {
        const ups = a.length - 1;
        base = normalize(join(root, dirname(file), ...Array(ups).fill('..'), ...(b ? b.split('.') : [])));
        spec = `${a}${b ?? ''}`;
        if (!b) continue; // `from . import x`: the names are modules or members, not checked
      } else if (RELATIVE.test(a)) {
        spec = a;
        base = normalize(join(root, dirname(file), a.replace(/[?#].*$/, '')));
      } else {
        // A bare specifier is judged only when a tsconfig `paths` pattern claims it (an alias into the repository's own files).
        if (isNodeBuiltin(a)) continue;
        const cfg = await pathsConfigFor(root, join(root, dirname(file)), pathsCache);
        const targets = cfg ? pathsTargets(cfg, a) : undefined;
        if (!cfg || !targets?.length) continue;
        const bases = targets.map((t) => normalize(join(cfg.base, t)));
        let ok = false;
        for (const b2 of bases) if (b2.startsWith(normalize(root)) && (await resolvesJs(b2))) ok = true;
        if (ok || bases.some((b2) => !b2.startsWith(normalize(root)))) continue;
        if (await installedPackage(root, join(root, dirname(file)), a)) continue;
        spec = a;
        base = bases[0]!;
        await report(Number(i), spec, base);
        continue;
      }
      if (!base.startsWith(normalize(root))) continue; // outside the checkout: not ours to judge
      if (py ? await resolvesPy(base) : await resolvesJs(base)) continue;
      await report(Number(i), spec, base);
    }
  }
  return out;
}

/** The check failure the writer gets: every import that resolves to nothing, and what it may mean. */
export function missingImportsText(missing: readonly MissingImport[]): string {
  return missing
    .slice(0, 20)
    .map((m) => `- ${m.file}:${m.line} imports '${m.spec}', but ${m.target} does not exist${m.near.length ? ` (files with a similar name: ${m.near.join(', ')})` : ''}`)
    .join('\n');
}
