// The one reader of
// `languages.json`, the knowledge every extractor shares (the Docs step, the checker's file order, the writer's candidate files, PO research,
// the review checkout). The Rust sidecar reads the same file. Pure; no `vscode` import.

import data from './languages.json';

export interface Language {
  name: string;
  exts: readonly string[];
  testStems: readonly string[];
  testPrefixes?: readonly string[];
  testNames?: readonly string[];
  testSuffixes?: readonly string[];
  generated: readonly string[];
  /** How the language documents code in place ("TSDoc (/** ... *\/ above each export)"). */
  docComment: string;
}

export const LANGUAGES: readonly Language[] = data.languages as Language[];
export const TEST_DIRS: ReadonlySet<string> = new Set(data.testDirs);
export const IGNORED_DIRS: ReadonlySet<string> = new Set(data.ignoredDirs);
export const DOC_EXTS: ReadonlySet<string> = new Set(data.docExts);
export const DOC_DIRS: readonly string[] = data.docDirs;
export const DOC_FILES: ReadonlySet<string> = new Set(data.docFiles.map((f) => f.toLowerCase()));

const byExt = new Map<string, Language>();
for (const l of LANGUAGES) for (const e of l.exts) if (!byExt.has(e.toLowerCase())) byExt.set(e.toLowerCase(), l);
const ALL_GENERATED = LANGUAGES.flatMap((l) => l.generated);
const ALL_TEST_SUFFIXES = LANGUAGES.flatMap((l) => l.testSuffixes ?? []);

const segments = (path: string): string[] => path.replace(/\\/g, '/').split('/').filter(Boolean);
const fileOf = (path: string): string => segments(path).pop() ?? '';
const extOf = (file: string): string => (file.includes('.') ? file.slice(file.lastIndexOf('.') + 1).toLowerCase() : '');
const stemOf = (file: string): string => (file.includes('.') ? file.slice(0, file.lastIndexOf('.')) : file);

/** The language of a file by its extension; undefined for anything that is not source code (documents, data, config). */
export function languageOf(path: string): Language | undefined {
  return byExt.get(extOf(fileOf(path)));
}

/** A folder segment J.O.B.S never reads into: dependencies, build output, caches, tool state (`node_modules`, `target`, `.dart_tool`...). */
export function isIgnoredDir(name: string): boolean {
  return IGNORED_DIRS.has(name);
}

/** The path runs through an ignored folder. */
export function inIgnoredDir(path: string): boolean {
  return segments(path).slice(0, -1).some((s) => IGNORED_DIRS.has(s));
}

/** Code a tool wrote (`.d.ts`, `.g.dart`, `_pb2.py`, `.Designer.cs`, `.min.js`): never documented, never read first. */
export function isGeneratedPath(path: string): boolean {
  const file = fileOf(path);
  return ALL_GENERATED.some((g) => file.endsWith(g)) || /(^|\/)(generated|__generated__|gen)\//.test(path.replace(/\\/g, '/'));
}

/** A test, a mock or a fixture, in any of the languages: its folder (`__tests__/`, `src/test/`, `<App>Tests/`) or its name (`a.test.ts`, `test_a.py`, `a_test.go`, `AServiceTest.java`, `a_spec.rb`). */
export function isTestPath(path: string): boolean {
  const norm = path.replace(/\\/g, '/');
  const segs = segments(norm);
  const dirs = segs.slice(0, -1);
  if (dirs.some((d) => TEST_DIRS.has(d) || data.testDirSuffixes.some((s) => d.endsWith(s) && d.length > s.length))) return true;
  if (data.testPaths.some((p) => norm.startsWith(p) || norm.includes(`/${p}`))) return true;
  const file = segs.at(-1) ?? '';
  if (ALL_TEST_SUFFIXES.some((s) => file.endsWith(s))) return true;
  const stem = stemOf(file);
  // Any language: `.test.` and `.spec.` in the name.
  if (/\.(test|spec)$/i.test(stem)) return true;
  const lang = languageOf(file);
  if (!lang) return false;
  if (lang.testNames?.includes(file)) return true;
  // A short stem (`IT`) only after a lowercase letter or a digit (`AuditIT`, not `PROFIT`); a prefix that ends in a letter only before a
  // capital (`TestUtils`, not `Testimonial`).
  if (lang.testStems.some((s) => stem.endsWith(s) && stem.length > s.length && (s.length > 2 || /[a-z0-9]/.test(stem[stem.length - s.length - 1]!)))) return true;
  return (lang.testPrefixes ?? []).some((p) => stem.startsWith(p) && stem.length > p.length && (!/[A-Za-z]$/.test(p) || /[A-Z]/.test(stem[p.length]!)));
}

/** Source code a document can describe: a known language, not a test, not generated, not in an ignored folder. */
export function isSourcePath(path: string): boolean {
  return languageOf(path) !== undefined && !isTestPath(path) && !isGeneratedPath(path) && !inIgnoredDir(path);
}

/** A document: a documentation extension in a documentation folder, or a conventional file (README, CHANGELOG, ARCHITECTURE, ADRs...). */
export function isDocPath(path: string): boolean {
  const norm = path.replace(/\\/g, '/');
  const file = fileOf(norm);
  const ext = extOf(file);
  if (DOC_FILES.has(stemOf(file).toLowerCase()) && (ext === '' || DOC_EXTS.has(ext))) return true;
  if (ext === 'txt') return DOC_DIRS.some((d) => norm.startsWith(`${d}/`) || norm.includes(`/${d}/`));
  return DOC_EXTS.has(ext);
}
