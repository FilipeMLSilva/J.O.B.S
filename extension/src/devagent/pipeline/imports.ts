// The relative imports of the changed files that point at nothing. Checked before the repository's own
// checks, so the writer is told the exact import and the files it may mean. JavaScript and TypeScript (with React Native's platform files)
// and Python. Read only; no `vscode` import.

import { promises as fsp } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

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

/** The relative imports in `files` (repository-relative, changed by the run) that resolve to no file. Never throws. */
export async function missingImports(root: string, files: readonly string[]): Promise<MissingImport[]> {
  const out: MissingImport[] = [];
  const pathsCache = new Map<string, PathsConfig | null>();
  for (const file of files) {
    const py = file.endsWith('.py');
    if (!JS_FILE.test(file) && !py) continue;
    const text = await fsp.readFile(join(root, file), 'utf8').catch(() => undefined);
    if (text === undefined) continue;
    const lines = text.split(/\r?\n/);
    const seen = new Set<string>();
    lines.forEach((l, i) => {
      if (py) {
        const m = /^\s*from\s+(\.+)([\w.]*)\s+import\b/.exec(l);
        if (m) seen.add(`${i}\u0000${m[1]}\u0000${m[2]}`);
        return;
      }
      for (const re of JS_SPEC) for (const m of l.matchAll(re)) seen.add(`${i}\u0000${m[1]}`);
    });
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
        const cfg = await pathsConfigFor(root, join(root, dirname(file)), pathsCache);
        const targets = cfg ? pathsTargets(cfg, a) : undefined;
        if (!cfg || !targets?.length) continue;
        const bases = targets.map((t) => normalize(join(cfg.base, t)));
        let ok = false;
        for (const b2 of bases) if (b2.startsWith(normalize(root)) && (await resolvesJs(b2))) ok = true;
        if (ok || bases.some((b2) => !b2.startsWith(normalize(root)))) continue;
        spec = a;
        base = bases[0]!;
        out.push({ file, line: Number(i) + 1, spec, target: relative(root, base).replace(/\\/g, '/'), near: await nearby(root, base) });
        continue;
      }
      if (!base.startsWith(normalize(root))) continue; // outside the checkout: not ours to judge
      if (py ? await resolvesPy(base) : await resolvesJs(base)) continue;
      out.push({ file, line: Number(i) + 1, spec, target: relative(root, base).replace(/\\/g, '/'), near: await nearby(root, base) });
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
