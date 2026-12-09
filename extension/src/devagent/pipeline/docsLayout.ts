//
// Which documentation structure a repository already has, from its file list:
//   - `jobs`: J.O.B.S's own, `docs/generated/<source path>.md`, each document opening with its `jobs-docs` header;
//   - `mirror`: a folder (`docs/`, `doc/`, `documentation/`) whose Markdown files mirror the source paths, adopted as it is: the document of
//     `src/a/b.ts` is `docs/a/b.md` or `docs/src/a/b.ts.md`, whichever way the repository already does it;
//   - none: no recognised structure (J.O.B.S then suggests a documentation ticket instead of writing documents piecemeal).
// Pure, but for `listRepoFiles` (a bounded walk of the checkout).

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { detectDocsSystems, docsSystemsLine, type DocsFound } from '../../knowledge/docsSystems.js';
import { DOC_DIRS, isIgnoredDir, isSourcePath } from '../../knowledge/languages.js';

export const JOBS_DOCS_DIR = 'docs/generated';
export const JOBS_HEADER_RE = /^<!-- jobs-docs source=(.+?) hash=([0-9a-f]{64})(?: partial-source=(\d+)\/(\d+))? -->/;

export type DocsLayout =
  | { kind: 'jobs'; dir: string }
  /** `strip`: the source folder the documents leave out (`src/`), or ''. `keepExt`: `a.ts.md` rather than `a.md`. `ext`: 2.4.5, `md` or `mdx`. */
  | { kind: 'mirror'; dir: string; strip: string; keepExt: boolean; matched: number; ext?: 'md' | 'mdx' };

/** The folders a mirrored structure may live in, and the source folders it may leave out of its paths. */
// Every documentation folder of the shared knowledge (Docusaurus's `website/docs`, Starlight's `src/content/docs` ...).
const MIRROR_DIRS = [...new Set([...DOC_DIRS, JOBS_DOCS_DIR])];
const STRIP = ['', 'src/', 'lib/', 'app/', 'source/'];
/** Enough documents matching real sources to call it a structure, not a coincidence. */
const MIN_MATCHED = 3;

/** A file whose behaviour a document describes: 2.4.5, source code of any language J.O.B.S knows (knowledge/languages.json), not a test,
 * a mock, a fixture, a story or generated code, not a document. */
export function isDocumentable(path: string): boolean {
  return isSourcePath(path) && !/\.stories\.[a-z]+$/i.test(path) && !MIRROR_DIRS.some((d) => path.startsWith(`${d}/`));
}

const stripExt = (p: string): string => p.replace(/\.[^./]+$/, '');

/** The structure the file list shows. `hasJobsHeader` reads a document's first line (at most a few are read). */
export async function detectLayout(files: readonly string[], hasJobsHeader: (path: string) => Promise<boolean>): Promise<DocsLayout | undefined> {
  const generated = files.filter((f) => f.startsWith(`${JOBS_DOCS_DIR}/`) && f.endsWith('.md'));
  for (const f of generated.slice(0, 5)) if (await hasJobsHeader(f)) return { kind: 'jobs', dir: JOBS_DOCS_DIR };

  const sources = new Set(files.filter(isDocumentable));
  const withoutExt = new Set([...sources].map(stripExt));
  let best: Extract<DocsLayout, { kind: 'mirror' }> | undefined;
  for (const dir of MIRROR_DIRS) {
    for (const ext of ['md', 'mdx'] as const) {
      const docs = files.filter((f) => f.startsWith(`${dir}/`) && f.toLowerCase().endsWith(`.${ext}`)).map((f) => f.slice(dir.length + 1, -(ext.length + 1)));
      if (docs.length < MIN_MATCHED) continue;
      for (const strip of STRIP) {
        for (const keepExt of [true, false]) {
          const matched = docs.filter((d) => (keepExt ? sources.has(`${strip}${d}`) : withoutExt.has(`${strip}${d}`))).length;
          if (matched >= MIN_MATCHED && (!best || matched > best.matched)) best = { kind: 'mirror', dir, strip, keepExt, matched, ...(ext === 'mdx' ? { ext } : {}) };
        }
      }
    }
  }
  return best;
}

/** Where the document of `source` lives in this structure; `undefined` when the structure does not cover it (outside its source folder). */
export function docPathIn(layout: DocsLayout, source: string): string | undefined {
  if (layout.kind === 'jobs') return `${layout.dir}/${source}.md`;
  if (!source.startsWith(layout.strip)) return undefined;
  const rel = source.slice(layout.strip.length);
  return `${layout.dir}/${layout.keepExt ? rel : stripExt(rel)}.${layout.ext ?? 'md'}`;
}

/** In words, for the Activity and the questions. */
export function describeLayout(layout: DocsLayout): string {
  if (layout.kind === 'jobs') return `J.O.B.S documentation under ${layout.dir}/`;
  return `the repository's documentation under ${layout.dir}/ (one document per source file${layout.strip ? ` of ${layout.strip}` : ''})`;
}

const MAX_FILES = 50_000;

/** The checkout's files, relative with `/`; hidden and build folders are left out, and the walk stops at 50,000 files. */
export async function listRepoFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    if (out.length >= MAX_FILES) return;
    const entries = await fsp.readdir(join(root, rel), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      if (e.name.startsWith('.') || isIgnoredDir(e.name)) continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) out.push(p);
    }
  };
  await walk('');
  return out;
}

/** The structure of the checkout at `root`, read from disk. */
export async function layoutOf(root: string): Promise<DocsLayout | undefined> {
  const files = await listRepoFiles(root);
  return detectLayout(files, async (p) => {
    const handle = await fsp.open(join(root, ...p.split('/')), 'r').catch(() => undefined);
    if (!handle) return false;
    try {
      const buf = Buffer.alloc(200);
      const { bytesRead } = await handle.read(buf, 0, 200, 0);
      return JOBS_HEADER_RE.test(buf.subarray(0, bytesRead).toString('utf8'));
    } finally {
      await handle.close();
    }
  });
}

/** The documentation systems the checkout uses (Docusaurus, MkDocs, Sphinx, TypeDoc, OpenAPI, ADRs ...), from its file list. */
export function docsSystemsIn(files: readonly string[]): DocsFound[] {
  return detectDocsSystems(files);
}

/** "Docusaurus (docusaurus.config.ts), OpenAPI (openapi.yaml)", or '' when none. */
export function describeDocsSystems(found: readonly DocsFound[]): string {
  return docsSystemsLine(found);
}

/** The files a unified diff changes (`diff --git a/x b/y`), with the ones it deletes. */
export function changedInDiff(diff: string): { path: string; deleted: boolean }[] {
  const out: { path: string; deleted: boolean }[] = [];
  for (const block of diff.split(/^diff --git /m).slice(1)) {
    const head = /^a\/(.+?) b\/(.+?)$/m.exec(block);
    if (!head) continue;
    out.push({ path: head[2]!, deleted: /^deleted file mode/m.test(block) || /^\+\+\+ \/dev\/null$/m.test(block) });
  }
  return out;
}

/**
 * The changed sources whose document the same change leaves untouched. A document carries the hash of its source, so a source that
 * changed without its document is a document out of date. A deleted source needs nothing; a source outside the structure is not covered.
 */
export function docsGap(layout: DocsLayout, changes: readonly { path: string; deleted: boolean }[]): string[] {
  const touched = new Set(changes.map((c) => c.path));
  return changes
    .filter((c) => !c.deleted && (layout.kind === 'jobs' ? !c.path.startsWith(`${layout.dir}/`) && !c.path.endsWith('.md') && isDocumentable(c.path) : isDocumentable(c.path)))
    .filter((c) => {
      const doc = docPathIn(layout, c.path);
      return doc !== undefined && !touched.has(doc);
    })
    .map((c) => c.path);
}
