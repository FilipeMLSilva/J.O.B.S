// What every PO research source shares: the environment it reads (the ticket, the opened repositories, Jira, Confluence), the report
// it gives back (one line, a citation, notes, failures), and the helpers that make every block go through `safety.ts`. A source is READ-ONLY, never
// throws for one bad item (it lists the failure and the rest still comes back), and "nothing found" is a real, reported answer. No `vscode` import.

import type { ConfluenceReadPort } from '../../confluence/types.js';
import type { JiraReadPort } from '../../jira/types.js';
import { addFlag, cutText, errorText, safeLabel, safetyPass } from '../safety.js';
import type { ResearchBlock, ResearchFlag, ResearchSourceId } from '../sources.js';
import { researchTerms } from '../terms.js';
import type { OpenedRepo } from './codeAccess.js';
import type { PlaceId, PoTicketText } from './types.js';

export interface SourceReport {
  /** One line for the live view: what was found, or "nothing found ...". */
  oneLine: string;
  /** The main citation of that line (file:line, a commit, a key, a page). */
  citation?: string;
  /** Things the PO should know ("Set Confluence token", "the latest code was not fetched"). */
  notes: string[];
  /** Items that failed to read; the rest still came back. */
  failures: string[];
  /** True when the source could not run at all (shown red). */
  failed: boolean;
}

export const emptyReport = (): SourceReport => ({ oneLine: '', notes: [], failures: [], failed: false });

/** A line of a located file. */
export interface LocatedLine {
  n: number;
  text: string;
}

export interface LocatedFile {
  repo: OpenedRepo;
  /** Path relative to the repo root. */
  path: string;
  role: 'code' | 'test' | 'config';
  /** The matching lines, in order. */
  lines: LocatedLine[];
  terms: string[];
  score: number;
}

export interface CommitFact {
  sha: string;
  subject: string;
  author: string;
  date: string;
  key?: string;
  pr?: { number: number; title: string; url: string };
}

export interface SimilarTicket {
  key: string;
  summary: string;
  status: string;
  resolution?: string;
  components: string[];
  epic?: string;
  text: string;
  similarity: number;
}

/** What the sources learn that later steps (and the deterministic findings) need, beyond blocks. */
export interface Facts {
  located: LocatedFile[];
  commits: CommitFact[];
  similar: SimilarTicket[];
  /** Pages read, by id. */
  pages: { id: string; title: string }[];
  /** Docs sections that a newer decision supersedes (path), with what replaced them. */
  superseded: { path: string; by: string }[];
  /** Every term searched, for the "Looking for" line and the absence checks. */
  terms: string[];
}

export const emptyFacts = (): Facts => ({ located: [], commits: [], similar: [], pages: [], superseded: [], terms: [] });

export interface ConfluenceAccess {
  reader: ConfluenceReadPort;
  /** `jobs.confluence.spaces`. */
  spaces: readonly string[];
  /** False when no token is set: the source says so in words and the run continues. */
  hasToken: () => boolean;
}

export interface ResearchEnv {
  ticket: PoTicketText;
  repos: OpenedRepo[];
  jira?: Pick<JiraReadPort, 'issue' | 'search' | 'fields' | 'researchContext' | 'attachmentText' | 'baseUrl'>;
  confluence?: ConfluenceAccess;
  facts: Facts;
  /** Reports by place, filled by the sources. */
  reports: Partial<Record<PlaceId, SourceReport>>;
  /** Overridable caps; every one is a decision for the user, the defaults are conservative. */
  caps: SourceCaps;
}

export interface SourceCaps {
  maxFiles: number;
  maxRangesPerFile: number;
  contextLines: number;
  maxTerms: number;
  maxCallers: number;
  maxCommits: number;
  maxDocHits: number;
  maxDocChars: number;
  maxPages: number;
  maxPageChars: number;
  maxSimilar: number;
  maxBlockChars: number;
}

export const DEFAULT_CAPS: SourceCaps = {
  maxFiles: 5,
  maxRangesPerFile: 2,
  contextLines: 2,
  maxTerms: 12,
  maxCallers: 3,
  maxCommits: 8,
  maxDocHits: 6,
  maxDocChars: 900,
  maxPages: 4,
  maxPageChars: 2500,
  maxSimilar: 8,
  maxBlockChars: 1800,
};

/** All text of the PO's ticket, for term extraction. */
export function ticketBody(t: PoTicketText): string {
  return [t.what, t.why, ...t.accs, ...t.edgeCases].filter((x) => x.trim().length > 0).join('\n');
}

const EXTRA_STOP = new Set(['they', 'them', 'then', 'goes', 'back', 'wants', 'within', 'reaches', 'told', 'pays', 'paid', 'cannot', 'does', 'once', 'same', 'some', 'into', 'over', 'such', 'than', 'like', 'make', 'made', 'give', 'gets', 'sees', 'seen', 'page', 'shop']);

/** A word without its plural `s` (`returns` -> `return`), so a search finds both forms. */
const stem = (w: string): string => (w.length >= 6 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);

/** The words research searches by: code-looking identifiers and plain domain words, plurals folded, no repeats, fit for a `git grep` pattern. */
export function searchTerms(t: PoTicketText, max = DEFAULT_CAPS.maxTerms): string[] {
  const rt = { title: t.title, description: ticketBody(t) };
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of [...researchTerms(rt, 'code', max + 4), ...researchTerms(rt, 'domain', max + 4)]) {
    const lower = stem(w.toLowerCase());
    if (seen.has(lower) || EXTRA_STOP.has(lower) || !/^[a-z0-9][a-z0-9 _.-]{2,59}$/.test(lower)) continue;
    seen.add(lower);
    out.push(lower);
    if (out.length >= max) break;
  }
  return out;
}

/** The text of a file's lines `from..to` (1-based, inclusive) with `N: ` prefixes, so a model can cite a line. */
export function numbered(lines: readonly string[], from: number, to: number): string {
  const out: string[] = [];
  for (let i = Math.max(1, from); i <= Math.min(lines.length, to); i++) out.push(`${i}: ${lines[i - 1]}`);
  return out.join('\n');
}

/** Makes one block: label masking, the safety pass (secret mask, injection label), the cut. The one door every PO source's text goes through. */
export function makeBlock(source: ResearchSourceId, rawTitle: string, rawText: string, rawRef: string | undefined, maxChars: number, base: ResearchFlag[] = []): ResearchBlock {
  const flags: ResearchFlag[] = [...base];
  const title = safeLabel(rawTitle);
  const ref = rawRef === undefined ? undefined : safeLabel(rawRef);
  const safe = safetyPass(rawText);
  for (const f of safe.flags) addFlag(flags, f);
  if (title.redacted || ref?.redacted) addFlag(flags, 'secret-redacted');
  const c = cutText(safe.text, maxChars);
  if (c.truncated) addFlag(flags, 'truncated');
  return { source, title: title.text, text: c.text, ...(ref ? { ref: ref.text } : {}), flags };
}

/** Runs `task` for one item: a failure is listed on the report and never stops the rest. */
export async function guarded<T>(report: SourceReport, what: string, task: () => Promise<T>): Promise<T | undefined> {
  try {
    return await task();
  } catch (err) {
    report.failures.push(`${what}: ${errorText(err).slice(0, 160)}`);
    return undefined;
  }
}

export const oneLineOf = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Root-relative path a citation uses: with several repos it carries the repo's short name first. */
export function qualify(repos: readonly OpenedRepo[], repo: OpenedRepo, path: string): string {
  return repos.length > 1 ? `${repo.name.split('/').pop()}/${path}` : path;
}

/** The inverse of `qualify`: which repo and which path a citation names. */
export function resolveCitedPath(repos: readonly OpenedRepo[], cited: string): { repo: OpenedRepo; path: string } | undefined {
  if (cited.length === 0 || cited.startsWith('/') || cited.includes('..') || /^[A-Za-z]:/.test(cited) || cited.includes('\\')) return undefined;
  if (repos.length === 1) return { repo: repos[0]!, path: cited };
  const [first, ...rest] = cited.split('/');
  const repo = repos.find((r) => r.name.split('/').pop() === first);
  return repo && rest.length > 0 ? { repo, path: rest.join('/') } : undefined;
}

