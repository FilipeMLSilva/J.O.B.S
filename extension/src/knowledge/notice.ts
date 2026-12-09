// The "I notice" detections. Setup inspects a repository against the catalogues it already has and proposes,
// instead of asking from scratch. Pure: the files come through a port (`NoticeReaders`), nothing is read from disk here, no `vscode` import.
//
// The detectors are the existing ones, never a copy of a catalogue:
//   e2e + BDD   devagent/pipeline/checkTools.ts `detectCheckTools`, which reads knowledge/e2e.ts (E2E_CATALOG, BDD_CATALOG)
//   unit        the same call, which reads knowledge/testRunners.ts (UNIT_RUNNERS) and the JS, Python, Rust and Go rules of checkTools.ts
//   docs        knowledge/docsSystems.ts `detectDocsSystems`    (no `jobs.*` setting takes a docs system: the profile line only)
//   languages   knowledge/languages.ts                          (no setting either: the profile line, and "not recognised")
// A card proposes a REAL setting: `jobs.checks.repos` (Settings screen, Checks per repo) with this repository's entry gaining the suite. A detection with no
// setting to write is never a card. A new catalogue plugs in with ONE entry in NOTICE_DETECTORS (the backend and frontend catalogues of section 16 are
// not in M7).

import { createHash } from 'node:crypto';
import { detectCheckTools, lookupRepoChecks, normalizeChecksConfig, toChecksConfig, type DetectedChecks, type RepoChecksConfig, type SuiteConfig, type ToolFiles } from '../devagent/pipeline/checkTools.js';
import { detectDocsSystems, docsSystemsLine } from './docsSystems.js';
import { LANGUAGES, TEST_DIRS, inIgnoredDir, isSourcePath, languageOf } from './languages.js';
import { UNIT_RUNNERS } from './testRunners.js';

/** What the detectors may read, relative to the repository root. `all` (every file, relative, bounded) is optional: without it the style map and the language and folder lines are empty. */
export type NoticeReaders = ToolFiles;

/** The one setting every M7 card writes. */
export const CHECKS_SETTING = 'jobs.checks.repos';

export interface Notice {
  /** Stable: `<catalogue>:<entry slug>` (`e2e:detox`, `unit:pytest`). */
  id: string;
  catalogue: string;
  /** The catalogue's entry name ("Detox"). */
  entry: string;
  /** "I notice acme/mobile uses **Detox**" */
  title: string;
  /** What gave it away (the files, or the manifest and the dependency), as the detector reported it. */
  evidence: string[];
  /** The real setting this card would write: the whole value, as `jobs_setupApply` takes it. */
  proposed: { key: string; value: unknown };
  /** The question, in the spec's words, with the three answers. */
  question: string;
  /** A hash of the sorted evidence: a different one later is drift. */
  fingerprint: string;
}

export interface NoticeContext {
  /** The repository's key in the roster map (`owner/name`). */
  repoKey: string;
  /** The current value of `jobs.checks.repos`. */
  checksRepos: unknown;
  /** Build the card even when the repository already has this suite saved (the answer tool rebuilds a card it must check or record). */
  ignoreExisting?: boolean;
}

export interface NotRecognisedLine {
  kind: 'language' | 'testFolder';
  name: string;
  line: string;
  /** Always "Add by hand": the configurator opens on it. */
  nextStep: 'Add by hand';
}

export interface RepoScan {
  notices: Notice[];
  notRecognised: NotRecognisedLine[];
  /** What was found that has no setting to write: the repo profile line (docs systems, languages, held tools). */
  profile: string[];
}

export const fingerprintOf = (evidence: readonly string[]): string => createHash('sha1').update([...evidence].sort().join('\n')).digest('hex').slice(0, 16);

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
const short = (repoKey: string): string => repoKey.split('/').pop() || repoKey;

// --- a detector is one entry: plug a new catalogue in here ---------------------------------------------------------------------

export interface DetectEnv {
  files: readonly string[];
  readers: NoticeReaders;
  ctx: NoticeContext;
  /** The shared checks detection (e2e and unit), run once. */
  checks: DetectedChecks;
}

export interface DetectorResult {
  notices: Notice[];
  profile: string[];
  /** The tool names this detector recognised (cards or not), for the "not recognised" rule. */
  recognised: string[];
}

export interface NoticeDetector {
  catalogue: string;
  run(env: DetectEnv): DetectorResult;
}

type Found = DetectedChecks['tests'][number];

/** The existing entry of this repo in `jobs.checks.repos`: its key (as the person wrote it) and its normalised config. `broken` when there is an entry that cannot be read. */
function existingEntry(map: unknown, repoKey: string): { key: string; config: RepoChecksConfig | undefined; broken: boolean } {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return { key: repoKey, config: undefined, broken: false };
  const config = lookupRepoChecks(map, repoKey);
  const want = repoKey.trim().toLowerCase();
  const tail = (s: string): string => s.split('/').filter(Boolean).slice(-2).join('/');
  const key = Object.keys(map as Record<string, unknown>).find((k) => k === repoKey || k.trim().toLowerCase() === want || tail(k.trim().toLowerCase()) === tail(want));
  return { key: key ?? repoKey, config, broken: key !== undefined && config === undefined };
}

const sameSuite = (t: SuiteConfig, found: Found): boolean => t.command === found.command || (t.framework !== undefined && t.framework.toLowerCase() === found.tool.toLowerCase());

/** The detectors of the checks (e2e and unit) share one pass; each only picks its own kind. */
function checksDetector(catalogue: 'e2e' | 'unit', kind: 'e2e' | 'unit', label: string): NoticeDetector {
  return {
    catalogue,
    run({ ctx, checks }) {
      const out: DetectorResult = { notices: [], profile: [], recognised: [] };
      const existing = existingEntry(ctx.checksRepos, ctx.repoKey);
      for (const t of checks.tests.filter((x) => x.kind === kind && x.tool !== 'repo profile')) {
        out.recognised.push(t.tool);
        if (t.held) {
          out.profile.push(`${t.tool} (${label}): found, not proposed as a check (${t.held})`);
          continue;
        }
        const suite = toChecksConfig({ lint: [], tests: [t] }).config.tests[0];
        if (!suite) {
          out.profile.push(`${t.tool} (${label}): found, its command is refused by the check policy`);
          continue;
        }
        if (!ctx.ignoreExisting) {
          if (existing.broken) {
            out.profile.push(`${t.tool} (${label}): found, but this repository's entry in ${CHECKS_SETTING} cannot be read (fix it by hand)`);
            continue;
          }
          if (existing.config?.tests.some((s) => sameSuite(s, t))) {
            out.profile.push(`${t.tool} (${label}): already set up in ${CHECKS_SETTING}`);
            continue;
          }
        }
        const current = ctx.checksRepos && typeof ctx.checksRepos === 'object' && !Array.isArray(ctx.checksRepos) ? (ctx.checksRepos as Record<string, unknown>) : {};
        const base = ctx.ignoreExisting ? undefined : existing.config;
        const merged = normalizeChecksConfig({ lint: base?.lint ?? [], tests: [...(base?.tests ?? []), suite] }) ?? { lint: [], tests: [suite] };
        const evidence = [t.why, ...(t.bdd ? [`BDD: ${t.bdd}`] : [])];
        out.notices.push({
          id: `${catalogue}:${slug(t.tool)}`,
          catalogue,
          entry: t.tool,
          title: `I notice ${short(ctx.repoKey)} uses **${t.tool}**`,
          evidence,
          proposed: { key: CHECKS_SETTING, value: { ...current, [existing.key]: merged } },
          question: `${t.tool} runs here as ${kind === 'e2e' ? 'an end-to-end' : 'a unit'} suite (${evidence.join('; ')}). Run it in the Tests step? [Configure now] [Not now] [Never for this repo]`,
          fingerprint: fingerprintOf(evidence),
        });
      }
      return out;
    },
  };
}

/** The catalogues that can raise a card. A new one (backend, frontend, deploy) is one more entry here. */
export const NOTICE_DETECTORS: readonly NoticeDetector[] = [checksDetector('e2e', 'e2e', 'end-to-end'), checksDetector('unit', 'unit', 'unit tests')];

// --- not recognised ------------------------------------------------------------------------------------------------------------

/** A language counts as found at this many source files (a stray script is not a language of the repository). */
export const MIN_LANGUAGE_FILES = 3;

/** Languages that one runner covers (the JVM, .NET and JavaScript ecosystems share theirs). */
const FAMILIES: readonly (readonly string[])[] = [
  ['JavaScript', 'TypeScript', 'Vue', 'Svelte', 'Astro'],
  ['Java', 'Kotlin', 'Scala', 'Groovy'],
  ['C#', 'F#', 'Visual Basic'],
  ['C', 'C++'],
];
/** The runners checkTools.ts keeps its own rules for (they are not in UNIT_RUNNERS): the language they cover. */
const OWN_RUNNERS: Readonly<Record<string, string>> = { Jest: 'JavaScript', Vitest: 'JavaScript', Mocha: 'JavaScript', 'node:test': 'JavaScript', 'test script': 'JavaScript', pytest: 'Python', 'cargo test': 'Rust', 'go test': 'Go' };

function coveredLanguages(tools: readonly string[], hasProfileTest: boolean): Set<string> | 'all' {
  if (hasProfileTest) return 'all';
  const out = new Set<string>();
  for (const tool of tools) {
    const lang = OWN_RUNNERS[tool] ?? UNIT_RUNNERS.find((r) => r.tool === tool)?.language;
    if (!lang) continue;
    out.add(lang);
    for (const fam of FAMILIES) if (fam.includes(lang)) for (const l of fam) out.add(l);
  }
  return out;
}

/**
 * What no catalogue recognised, listed so a gap is visible and never silent: a language found in the repository with no unit-runner match, and a test
 * folder (TEST_DIRS) with no e2e or runner match. `detected` is what the detectors recognised (tool names of any kind).
 */
export function notRecognised(files: readonly string[], detected: { unitTools: readonly string[]; anyTool: boolean; hasProfileTest?: boolean }): NotRecognisedLine[] {
  const out: NotRecognisedLine[] = [];
  const covered = coveredLanguages(detected.unitTools, detected.hasProfileTest === true);
  if (covered !== 'all') {
    const counts = new Map<string, number>();
    for (const f of files) {
      if (!isSourcePath(f)) continue;
      const name = languageOf(f)?.name;
      if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    for (const lang of LANGUAGES) {
      const n = counts.get(lang.name) ?? 0;
      if (n >= MIN_LANGUAGE_FILES && !covered.has(lang.name)) out.push({ kind: 'language', name: lang.name, line: `Not recognised: ${lang.name} (${n} source ${n === 1 ? 'file' : 'files'}) has no unit-test runner in the catalogue. Next step: Add by hand.`, nextStep: 'Add by hand' });
    }
  }
  if (!detected.anyTool) {
    const folders = new Map<string, number>();
    for (const f of files) {
      const segs = f.replace(/\\/g, '/').split('/');
      if (segs.length < 2 || inIgnoredDir(f)) continue;
      const dir = TEST_DIRS.has(segs[0]!) ? segs[0]! : segs[0] === 'src' && segs.length > 2 && TEST_DIRS.has(segs[1]!) ? `src/${segs[1]}` : undefined;
      if (dir) folders.set(dir, (folders.get(dir) ?? 0) + 1);
    }
    for (const [dir, n] of [...folders].sort((a, b) => a[0].localeCompare(b[0]))) out.push({ kind: 'testFolder', name: `${dir}/`, line: `Not recognised: the test folder ${dir}/ (${n} ${n === 1 ? 'file' : 'files'}) matches no e2e framework or test runner. Next step: Add by hand.`, nextStep: 'Add by hand' });
  }
  return out;
}

// --- the scan ------------------------------------------------------------------------------------------------------------------

/** Everything setup notices about one repository: the cards, what is not recognised, and the profile line. Never throws. */
export async function scanRepo(files: readonly string[], readers: NoticeReaders, ctx: NoticeContext): Promise<RepoScan> {
  let checks: DetectedChecks = { lint: [], tests: [] };
  try {
    checks = await detectCheckTools({ has: (rel) => readers.has(rel), read: (rel) => readers.read(rel), ...(readers.list ? { list: (rel: string) => readers.list!(rel) } : {}), all: async () => [...files] });
  } catch {
    // an unreadable repository says nothing
  }
  const env: DetectEnv = { files, readers, ctx, checks };
  const notices: Notice[] = [];
  const profile: string[] = [];
  const recognised: string[] = [];
  for (const d of NOTICE_DETECTORS) {
    const r = d.run(env);
    notices.push(...r.notices);
    profile.push(...r.profile);
    recognised.push(...r.recognised);
  }
  const docs = detectDocsSystems(files);
  if (docs.length > 0) profile.push(`Documentation: ${docsSystemsLine(docs)}`);
  const langs = new Map<string, number>();
  for (const f of files) if (isSourcePath(f)) langs.set(languageOf(f)!.name, (langs.get(languageOf(f)!.name) ?? 0) + 1);
  const found = [...langs].filter(([, n]) => n >= MIN_LANGUAGE_FILES).sort((a, b) => b[1] - a[1]).map(([l]) => l);
  if (found.length > 0) profile.unshift(`Languages: ${found.join(', ')}`);
  const unitTools = checks.tests.filter((t) => t.kind === 'unit' && t.tool !== 'repo profile').map((t) => t.tool);
  return {
    notices,
    notRecognised: notRecognised(files, { unitTools, anyTool: checks.tests.length > 0, hasProfileTest: checks.tests.some((t) => t.tool === 'repo profile') }),
    profile,
  };
}

/** The cards only (`scanRepo(...).notices`). */
export async function detectNotices(files: readonly string[], readers: NoticeReaders, ctx: NoticeContext): Promise<Notice[]> {
  return (await scanRepo(files, readers, ctx)).notices;
}

/** True when `actual` holds everything `proposed` says: objects by key, lists as sets of entries, the rest equal. Used to check a setting after the card path wrote it. */
export function holdsProposed(actual: unknown, proposed: unknown): boolean {
  if (Array.isArray(proposed)) return Array.isArray(actual) && proposed.every((p) => actual.some((a) => holdsProposed(a, p)));
  if (proposed && typeof proposed === 'object') return !!actual && typeof actual === 'object' && !Array.isArray(actual) && Object.entries(proposed as Record<string, unknown>).every(([k, v]) => holdsProposed((actual as Record<string, unknown>)[k], v));
  return actual === proposed;
}
