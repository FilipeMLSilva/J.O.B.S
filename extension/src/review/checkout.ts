// J6: read-only access to the ticket's checkout(s) for the checkers (the PR review today). A checker given only
// repo-relative paths cannot tell "the file is not there" from "I was not shown it". This reader gives `view`,
// `grep` and `glob` over the checkout roots and nothing else: it has no write, delete, rename or process API,
// it never leaves its roots (a `..` or a symlink out of one is refused), and it never reads `.git`.
// No `vscode` import.

import { promises as fsp } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isIgnoredDir } from '../knowledge/languages.js';

/** Characters of one file `view` returns. */
export const MAX_VIEW_CHARS = 20_000;
const MAX_GLOB_RESULTS = 200;
const MAX_GREP_RESULTS = 100;
const MAX_SCANNED_FILES = 5_000;
const SKIPPED_DIRS = new Set(['.git', 'node_modules', 'target', 'dist', 'out', 'build', '.venv', '__pycache__']);

/** The only filesystem calls the reader makes. Production is `node:fs`; there is no write on this interface. */
export interface CheckoutFs {
  readFile(abs: string): Promise<string>;
  readdir(abs: string): Promise<{ name: string; isDirectory: boolean }[]>;
  realpath(abs: string): Promise<string>;
}

export const nodeCheckoutFs: CheckoutFs = {
  readFile: (abs) => fsp.readFile(abs, 'utf8'),
  readdir: async (abs) => (await fsp.readdir(abs, { withFileTypes: true })).map((e) => ({ name: e.name, isDirectory: e.isDirectory() })),
  realpath: (abs) => fsp.realpath(abs),
};

export type ViewResult = { ok: true; path: string; content: string; truncated: boolean } | { ok: false; reason: string };

function inside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** A glob over forward-slash paths: `**` any depth, `*` within a segment, `?` one character. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') i++;
        out += '(?:.*/)?';
        // `**` alone at the end matches everything below.
        if (i === glob.length - 1) out = out.slice(0, -'(?:.*/)?'.length) + '.*';
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

export class CheckoutReader {
  private readonly roots: string[];

  constructor(
    roots: string[],
    private readonly fs: CheckoutFs = nodeCheckoutFs,
  ) {
    this.roots = roots.map((r) => resolve(r));
  }

  get paths(): string[] {
    return [...this.roots];
  }

  /** The confined absolute path for `raw` (relative to a root, or absolute inside one), or why it is refused. */
  private async confine(raw: string): Promise<{ ok: true; abs: string; rel: string } | { ok: false; reason: string }> {
    if (typeof raw !== 'string' || raw.trim() === '' || raw.includes('\0')) return { ok: false, reason: 'an empty or invalid path' };
    const slashed = raw.replace(/\\/g, '/');
    if (slashed.split('/').some((p) => p === '..')) return { ok: false, reason: `${raw} climbs out of the checkout` };
    if (slashed.split('/').some((p) => p.toLowerCase() === '.git')) return { ok: false, reason: `${raw} is inside .git, which checkers never read` };
    const candidates = isAbsolute(raw) || /^[A-Za-z]:/.test(raw) ? [resolve(raw)] : this.roots.map((r) => resolve(r, slashed));
    for (const abs of candidates) {
      const root = this.roots.find((r) => inside(r, abs));
      if (!root) continue;
      try {
        const real = await this.fs.realpath(abs);
        const realRoot = await this.fs.realpath(root);
        if (!inside(realRoot, real)) return { ok: false, reason: `${raw} resolves outside the checkout (a link out of it)` };
        return { ok: true, abs: real, rel: relative(realRoot, real).split(sep).join('/') };
      } catch {
        // not there under this root; try the next
      }
    }
    return { ok: false, reason: `${raw} is not in the checkout` };
  }

  async view(raw: string, max: number = MAX_VIEW_CHARS): Promise<ViewResult> {
    const c = await this.confine(raw);
    if (!c.ok) return c;
    try {
      const text = await this.fs.readFile(c.abs);
      if (text.includes('\0')) return { ok: false, reason: `${raw} is a binary file` };
      return { ok: true, path: c.rel, content: text.slice(0, max), truncated: text.length > max };
    } catch {
      return { ok: false, reason: `${raw} could not be read (it may be a directory)` };
    }
  }

  /** Every file path (relative, forward slashes) under the roots, depth-first, skipping `.git` and build output. */
  private async walk(): Promise<{ abs: string; rel: string }[]> {
    const found: { abs: string; rel: string }[] = [];
    const visit = async (root: string, dir: string): Promise<void> => {
      if (found.length >= MAX_SCANNED_FILES) return;
      let entries: { name: string; isDirectory: boolean }[];
      try {
        entries = await this.fs.readdir(dir);
      } catch {
        return;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        const abs = join(dir, e.name);
        if (e.isDirectory) {
          if (!SKIPPED_DIRS.has(e.name) && !isIgnoredDir(e.name)) await visit(root, abs);
        } else if (found.length < MAX_SCANNED_FILES) {
          found.push({ abs, rel: relative(root, abs).split(sep).join('/') });
        }
      }
    };
    for (const root of this.roots) await visit(root, root);
    return found;
  }

  async glob(pattern: string): Promise<string[]> {
    const re = globToRegExp(pattern.replace(/\\/g, '/'));
    return (await this.walk()).map((f) => f.rel).filter((rel) => re.test(rel)).slice(0, MAX_GLOB_RESULTS);
  }

  /** Lines matching `pattern` (a regular expression, else plain text), as `path:line: text`. */
  async grep(pattern: string, opts: { glob?: string } = {}): Promise<string[]> {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch {
      re = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    }
    const only = opts.glob ? globToRegExp(opts.glob.replace(/\\/g, '/')) : undefined;
    const hits: string[] = [];
    for (const f of await this.walk()) {
      if (only && !only.test(f.rel)) continue;
      let text: string;
      try {
        text = await this.fs.readFile(f.abs);
      } catch {
        continue;
      }
      if (text.includes('\0')) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i]!)) hits.push(`${f.rel}:${i + 1}: ${lines[i]!.trim().slice(0, 200)}`);
        if (hits.length >= MAX_GREP_RESULTS) return hits;
      }
    }
    return hits;
  }

  /**
   * Several patterns in ONE walk, each with its OWN budget of `MAX_GREP_RESULTS` hits, so a pattern that matches everywhere cannot starve one that
   * matches in three places. Returns the hit lines per pattern, in the order given (`path:line: text`, as `grep`). Stops reading once every pattern is full.
   */
  async grepEach(patterns: readonly string[]): Promise<string[][]> {
    const res = patterns.map((p) => {
      try {
        return new RegExp(p);
      } catch {
        return new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      }
    });
    const hits: string[][] = patterns.map(() => []);
    const open = (): boolean => hits.some((h) => h.length < MAX_GREP_RESULTS);
    for (const f of await this.walk()) {
      if (!open()) break;
      let text: string;
      try {
        text = await this.fs.readFile(f.abs);
      } catch {
        continue;
      }
      if (text.includes('\0')) continue;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        for (let k = 0; k < res.length; k++) {
          if (hits[k]!.length < MAX_GREP_RESULTS && res[k]!.test(lines[i]!)) hits[k]!.push(`${f.rel}:${i + 1}: ${lines[i]!.trim().slice(0, 200)}`);
        }
      }
    }
    return hits;
  }
}

/** The paths a diff touches (`+++ b/<path>`), in order, without `/dev/null`. */
export function diffPaths(diff: string): string[] {
  const out: string[] = [];
  for (const line of diff.split(/\r?\n/)) {
    const m = /^\+\+\+ b\/(.+)$/.exec(line);
    if (m && !out.includes(m[1]!)) out.push(m[1]!);
  }
  return out;
}

export const MAX_CHECKOUT_FILES = 12;

/** What a checker is handed: the checkout path(s) and the current content of the files the diff touches (read-only). */
export async function checkoutContext(reader: CheckoutReader, diff: string): Promise<{ checkoutRoots: string[]; checkoutFiles: { path: string; content: string }[] }> {
  const checkoutFiles: { path: string; content: string }[] = [];
  for (const path of diffPaths(diff).slice(0, MAX_CHECKOUT_FILES)) {
    const v = await reader.view(path);
    if (v.ok) checkoutFiles.push({ path: v.path, content: v.content });
  }
  return { checkoutRoots: reader.paths, checkoutFiles };
}
