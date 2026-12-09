//
// Rules: results are sized by priority ("N open questions" large and yellow, "Clear to start" small and green); NOTHING is written to Jira
// here (`questionsComment` is only the text "Post questions to Jira..." would ask about); it NEVER blocks (`startAnyway` is always true,
// a failed step degrades to the deterministic answer, and the call never throws); and it is cached per ticket plus the hash of the story,
// so a second click after no change shows the cached answer. `vscode`-free; the checker, the model, the code and the cache are ports.

import { createHash } from 'node:crypto';
import type { AccItem } from './extract.js';
import { inIgnoredDir } from '../knowledge/languages.js';

export type FindingKind = 'ambiguity' | 'contradiction' | 'edge-case' | 'undefined-term' | 'missing-criterion';

/** (a) */
export interface Finding {
  kind: FindingKind;
  /** The criterion it is about; absent when it is about the story as a whole. */
  criterionId?: string;
  text: string;
  /** `checker`: the PO story checker (refine-first); `model`: the double-check's own model pass. */
  from: 'checker' | 'model';
}

export interface RelatedPr {
  number: number;
  title: string;
  repo: string;
  url?: string;
}

export interface Untestable {
  criterionId?: string;
  text: string;
  why: string;
}

/** (b) */
export interface ImplementationPreview {
  areas: string[];
  files: string[];
  relatedPrs: RelatedPr[];
  untestable: Untestable[];
}

/** (c) */
export interface TestPlanLine {
  criterionId: string;
  line: string;
}

export interface DoubleCheckSummary {
  open: number;
  level: 'questions' | 'clear';
  /** "3 open questions" or "Clear to start". */
  label: string;
  /** Size encodes priority: questions are large, clear is small. */
  weight: 'large' | 'small';
  tone: 'warn' | 'good';
}

export interface DoubleCheckResult {
  key: string;
  /** The hash of the story the check read (summary, description, criteria): the cache key beside the ticket. */
  storyHash: string;
  at: number;
  findings: Finding[];
  preview: ImplementationPreview;
  testPlan: TestPlanLine[];
  summary: DoubleCheckSummary;
  /** Set when a step could not run (the checker queued or refused, the model did not answer): what was used instead. */
  degraded?: string;
  /** It never blocks: the Start control stays available whatever the result. */
  startAnyway: true;
  /** The comment "Post questions to Jira..." would show before anything is written. Empty when there are no questions. */
  questionsComment: string;
  fromCache?: boolean;
}

export interface DoubleCheckStory {
  key: string;
  summary: string;
  description: string;
  criteria: readonly AccItem[];
  relatedPrs: readonly RelatedPr[];
}

// --- Ports ------------------------------------------------------------------------------------------------------------------

/** The backlog refine-first ambiguity finder. `undefined` = it could not run now (queued behind other work, refused, no sidecar). */
export interface AmbiguityFinder {
  find(key: string, storyText: string): Promise<{ prompt: string; kind: string }[] | undefined>;
}

export interface CodeLookResult {
  files: string[];
  areas: string[];
}

/** The light code look. `undefined` = no repository to look at. */
export interface CodeLook {
  look(terms: readonly string[]): Promise<CodeLookResult | undefined>;
}

export type ModelAnswer = { ok: true; text: string } | { ok: false; message: string };

export interface DoubleCheckModel {
  ask(vars: Record<string, string>): Promise<ModelAnswer>;
}

export interface DoubleCheckCache {
  get(key: string, storyHash: string): DoubleCheckResult | undefined;
  put(result: DoubleCheckResult): void;
}

export interface DoubleCheckPorts {
  checker?: AmbiguityFinder;
  code?: CodeLook;
  model?: DoubleCheckModel;
  cache?: DoubleCheckCache;
  /** A fallback is reported (the resilience rule); the text is a closed reason, never ticket text. */
  report?: (reason: string) => Promise<void> | void;
  trace?: (line: string) => void;
  now?: () => number;
  /** Reads a JSON object out of a model's text. */
  json: (text: string) => unknown;
}

// --- Pure helpers -----------------------------------------------------------------------------------------------------------

export function storyHash(story: Pick<DoubleCheckStory, 'summary' | 'description' | 'criteria'>): string {
  return createHash('sha1')
    .update([story.summary.trim(), story.description.replace(/\s+/g, ' ').trim(), ...story.criteria.map((c) => c.text.replace(/\s+/g, ' ').trim())].join('\u0001'))
    .digest('hex')
    .slice(0, 16);
}

const STOP = new Set(['about', 'above', 'after', 'again', 'also', 'always', 'because', 'before', 'being', 'between', 'could', 'every', 'given', 'other', 'should', 'since', 'their', 'there', 'these', 'those', 'through', 'under', 'until', 'using', 'which', 'while', 'would', 'where', 'when', 'then', 'with', 'without', 'ticket', 'story', 'user', 'users', 'system', 'must', 'shall', 'able']);

/** Words from the story worth looking for in code: identifiers first (camelCase, snake_case, dotted), then longer plain words. */
export function keywordsOf(story: Pick<DoubleCheckStory, 'summary' | 'description' | 'criteria'>, max = 6): string[] {
  const text = [story.summary, story.description, ...story.criteria.map((c) => c.text)].join('\n');
  const score = new Map<string, number>();
  for (const m of text.matchAll(/[A-Za-z][A-Za-z0-9_.-]{3,}/g)) {
    const w = m[0].replace(/[.-]+$/, '');
    const lower = w.toLowerCase();
    if (lower.length < 5 || STOP.has(lower) || /^\d/.test(lower)) continue;
    const identifier = /[a-z][A-Z]/.test(w) || /_/.test(w) || /[a-z]\.[a-z]/.test(w);
    score.set(lower, (score.get(lower) ?? 0) + (identifier ? 3 : 1));
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || a[0].localeCompare(b[0]))
    .slice(0, max)
    .map(([w]) => w);
}

const SKIP_PATH = /(^|\/)(node_modules|dist|out|build|target|\.git|coverage|vendor)\//i;
const SKIP_FILE = /(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|\.min\.(js|css)|\.map|\.(png|jpe?g|gif|svg|ico|woff2?|ttf|zip|pdf))$/i;

/** The repo files whose path (twice a hit) or content (once) mentions the terms, best first. */
export function rankFiles(paths: readonly string[], grepHits: ReadonlyMap<string, readonly string[]>, terms: readonly string[], limit = 8): string[] {
  const score = new Map<string, number>();
  for (const p of paths) {
    if (SKIP_PATH.test(p) || inIgnoredDir(p) || SKIP_FILE.test(p)) continue;
    const lower = p.toLowerCase();
    let s = 0;
    for (const t of terms) if (lower.includes(t.toLowerCase())) s += 2;
    if (s > 0) score.set(p, s);
  }
  for (const [, files] of grepHits) for (const f of files) if (!SKIP_PATH.test(f) && !SKIP_FILE.test(f)) score.set(f, (score.get(f) ?? 0) + 1);
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([f]) => f);
}

/** The areas the files sit in: the first two folders, most files first. */
export function areasOf(files: readonly string[], limit = 4): string[] {
  const count = new Map<string, number>();
  for (const f of files) {
    const parts = f.split('/');
    const area = parts.length <= 1 ? '(repository root)' : parts.slice(0, Math.min(2, parts.length - 1)).join('/');
    count.set(area, (count.get(area) ?? 0) + 1);
  }
  return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([a]) => a);
}

/** The repository the light look reads. */
export interface RepoFiles {
  files(): Promise<string[]>;
  grep(term: string, limit: number): Promise<string[]>;
}

export async function lookAtRepo(repo: RepoFiles, terms: readonly string[]): Promise<CodeLookResult | undefined> {
  if (terms.length === 0) return { files: [], areas: [] };
  const paths = await repo.files();
  if (paths.length === 0) return undefined;
  const hits = new Map<string, string[]>();
  for (const t of terms.slice(0, 4)) hits.set(t, await repo.grep(t, 40).catch(() => []));
  const files = rankFiles(paths, hits, terms);
  return { files, areas: areasOf(files) };
}

const VAGUE = /\b(fast|quick(?:ly)?|slow|user[- ]friendly|intuitive|easy|easily|appropriate(?:ly)?|properly|correctly|as needed|etc\.?|and so on|should work|nice(?:ly)?|good|better|robust|seamless(?:ly)?|reasonable|where possible|if possible|as soon as possible|efficient(?:ly)?|modern|simple|clean)\b/i;

/** Why a criterion cannot be tested as written, or `undefined` when nothing is wrong that a rule can see. */
export function untestableReason(text: string): string | undefined {
  const t = text.trim();
  if (t.length < 12) return 'too short to say what to check';
  const word = VAGUE.exec(t);
  if (word) return `"${word[1]!.toLowerCase()}" cannot be measured: say how fast, how many or what is shown`;
  return undefined;
}

const KIND_OF_CHECKER: Record<string, FindingKind> = { acceptance_criteria: 'missing-criterion', term: 'undefined-term', vague: 'ambiguity', list: 'ambiguity', technical: 'ambiguity', as_a: 'ambiguity' };

const KINDS: readonly FindingKind[] = ['ambiguity', 'contradiction', 'edge-case', 'undefined-term', 'missing-criterion'];

const clip = (s: string, n: number): string => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function summarize(open: number): DoubleCheckSummary {
  return open > 0
    ? { open, level: 'questions', label: `${open} open question${open === 1 ? '' : 's'}`, weight: 'large', tone: 'warn' }
    : { open: 0, level: 'clear', label: 'Clear to start', weight: 'small', tone: 'good' };
}

/**
 * The comment "Post questions to Jira..." would show. it leads with what it is and what is asked of the reader (the questions alone read as a
 * list dropped on the ticket), then the questions numbered, each with the criterion it is about.
 */
export function questionsCommentOf(findings: readonly Finding[], criteria: readonly AccItem[]): string {
  if (findings.length === 0) return '';
  const byId = new Map(criteria.map((c, i) => [c.id, i + 1]));
  const lines = findings.map((f, n) => `${n + 1}. ${f.criterionId && byId.has(f.criterionId) ? `(criterion ${byId.get(f.criterionId)}) ` : ''}${f.text}`);
  const n = findings.length;
  return [
    `Before this story goes into development, a check of the story and its acceptance criteria against the code left ${n === 1 ? 'one point' : `${n} points`} open. Could you answer ${n === 1 ? 'it' : 'them'} here, or update the story, so it can be built as you intend?`,
    '',
    '**Open questions**',
    '',
    ...lines,
  ].join('\n');
}

export function defaultTestLine(c: AccItem): string {
  const text = c.text.split('\n').map((l) => l.trim()).filter(Boolean);
  const gherkin = text.length > 1 && /^(given|when|then)\b/i.test(text[0]!);
  return clip(gherkin ? `Run the scenario: ${text.join(', ')}` : `Check that ${text[0]!.replace(/^(the system|it)\s+(should|must|shall)\s+/i, '').replace(/[.;]+$/, '')}`, 200);
}

// --- The model's answer -----------------------------------------------------------------------------------------------------

interface ParsedModel {
  findings: Finding[];
  areas: string[];
  untestable: Untestable[];
  plan: TestPlanLine[];
}

function parseModel(text: string, criteria: readonly AccItem[], json: (t: string) => unknown): ParsedModel | undefined {
  const o = json(text) as { findings?: unknown; areas?: unknown; untestable?: unknown; plan?: unknown } | undefined;
  if (!o || typeof o !== 'object') return undefined;
  const idOf = (n: unknown): string | undefined => (typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= criteria.length ? criteria[n - 1]!.id : undefined);
  const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : []);
  const findings: Finding[] = [];
  for (const f of list(o.findings)) {
    const t = typeof f.text === 'string' ? clip(f.text, 300) : '';
    if (!t) continue;
    const kind = KINDS.includes(f.kind as FindingKind) ? (f.kind as FindingKind) : 'ambiguity';
    const id = idOf(f.criterion);
    findings.push({ kind, ...(id ? { criterionId: id } : {}), text: t, from: 'model' });
  }
  const untestable: Untestable[] = [];
  for (const u of list(o.untestable)) {
    const id = idOf(u.criterion);
    const why = typeof u.why === 'string' ? clip(u.why, 200) : '';
    if (id && why) untestable.push({ criterionId: id, text: criteria.find((c) => c.id === id)!.text, why });
  }
  const plan: TestPlanLine[] = [];
  for (const p of list(o.plan)) {
    const id = idOf(p.criterion);
    const line = typeof p.line === 'string' ? clip(p.line, 240) : '';
    if (id && line && !plan.some((x) => x.criterionId === id)) plan.push({ criterionId: id, line });
  }
  const areas = (Array.isArray(o.areas) ? o.areas : []).filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map((a) => clip(a, 120)).slice(0, 6);
  return { findings: findings.slice(0, 12), areas, untestable: untestable.slice(0, 8), plan };
}

/** The fenced values the `double-check` prompt takes. */
export function promptVars(story: DoubleCheckStory, checker: readonly { prompt: string; kind: string }[], code: CodeLookResult | undefined): Record<string, string> {
  const criteria = story.criteria.length > 0 ? story.criteria.map((c, i) => `${i + 1}. ${c.text.replace(/\n/g, ' / ')}`).join('\n') : '(none written down)';
  const questions = checker.length > 0 ? checker.map((q) => `- ${q.prompt}`).join('\n') : '(the story checker found nothing, or did not run)';
  const prs = story.relatedPrs.length > 0 ? story.relatedPrs.map((p) => `- #${p.number} ${p.title} (${p.repo})`).join('\n') : '(none)';
  const files = code && code.files.length > 0 ? code.files.map((f) => `- ${f}`).join('\n') : '(no code looked at)';
  return {
    STORY_BLOCK: `${story.summary}\n\n${story.description}`.trim(),
    CRITERIA_BLOCK: criteria,
    CHECKER_BLOCK: questions,
    CODE_BLOCK: `Files that may be involved:\n${files}\n\nOpen pull requests that name this ticket:\n${prs}`,
  };
}

// --- The pass -----------------------------------------------------------------------------------------------------------------

/** Runs the double-check. Never throws; a step that cannot run degrades to the deterministic answer and is reported. */
export async function runDoubleCheck(story: DoubleCheckStory, ports: DoubleCheckPorts, options: { force?: boolean } = {}): Promise<DoubleCheckResult> {
  const now = ports.now ?? Date.now;
  const hash = storyHash(story);
  if (!options.force) {
    const cached = ports.cache?.get(story.key, hash);
    if (cached) return { ...cached, fromCache: true };
  }
  const degraded: string[] = [];
  const reasons: string[] = [];

  const checkerSettled = ports.checker
    ? ports.checker.find(story.key, `${story.summary}\n\n${story.description}`.trim()).catch((err: unknown) => {
        ports.trace?.(`[jobs-double-check] ${story.key}: the story checker failed - ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      })
    : Promise.resolve(undefined);
  const codeSettled = ports.code ? ports.code.look(keywordsOf(story)).catch(() => undefined) : Promise.resolve(undefined);
  const [checkerRaw, code] = await Promise.all([checkerSettled, codeSettled]);
  if (ports.checker && checkerRaw === undefined) {
    degraded.push('the story checker could not run just now, so its questions are not included');
    reasons.push('checker');
  }
  if (ports.code && code === undefined) degraded.push('there was no repository to look at');
  const checker = checkerRaw ?? [];

  const checkerFindings: Finding[] = checker.map((q) => ({ kind: KIND_OF_CHECKER[q.kind] ?? 'ambiguity', text: clip(q.prompt, 300), from: 'checker' as const }));

  let parsed: ParsedModel | undefined;
  if (ports.model) {
    try {
      const answer = await ports.model.ask(promptVars(story, checker, code));
      if (answer.ok) parsed = parseModel(answer.text, story.criteria, ports.json);
      if (!parsed) {
        degraded.push(answer.ok ? 'the model answered in a form that could not be read, so the rules alone ran' : `the model did not answer (${clip(answer.message, 120)}), so the rules alone ran`);
        reasons.push('model');
      }
    } catch (err) {
      degraded.push(`the model call failed (${clip(err instanceof Error ? err.message : String(err), 100)}), so the rules alone ran`);
      reasons.push('model');
    }
  } else {
    degraded.push('no model was available, so the rules alone ran');
    reasons.push('model');
  }

  // (a) the checker's questions, then the model's, without repeats.
  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const f of [...checkerFindings, ...(parsed?.findings ?? [])]) {
    const k = norm(f.text);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    findings.push(f);
  }

  // (b) the model's untestable list, else the rules' own.
  const untestable: Untestable[] =
    parsed && parsed.untestable.length > 0
      ? parsed.untestable
      : story.criteria.flatMap((c) => {
          const why = untestableReason(c.text);
          return why ? [{ criterionId: c.id, text: c.text, why }] : [];
        });

  // (c) one line per criterion: the model's, else the template.
  const planBy = new Map((parsed?.plan ?? []).map((p) => [p.criterionId, p.line]));
  const testPlan: TestPlanLine[] = story.criteria.map((c) => ({ criterionId: c.id, line: planBy.get(c.id) ?? defaultTestLine(c) }));

  const preview: ImplementationPreview = {
    areas: [...new Set([...(code?.areas ?? []), ...(parsed?.areas ?? [])])].slice(0, 6),
    files: code?.files ?? [],
    relatedPrs: [...story.relatedPrs],
    untestable,
  };

  const result: DoubleCheckResult = {
    key: story.key,
    storyHash: hash,
    at: now(),
    findings,
    preview,
    testPlan,
    summary: summarize(findings.length),
    ...(degraded.length > 0 ? { degraded: degraded.join('; ') } : {}),
    startAnyway: true,
    questionsComment: questionsCommentOf(findings, story.criteria),
  };
  if (reasons.length > 0) {
    try {
      await ports.report?.(reasons.join('+'));
    } catch {
      // A report that cannot be written never changes the answer.
    }
  }
  // A degraded answer is not cached: pressing the button again asks again.
  if (!result.degraded) ports.cache?.put(result);
  return result;
}

/** An in-memory cache, per ticket plus story hash; the editor wiring keeps it on disk. */
export class MemoryDoubleCheckCache implements DoubleCheckCache {
  private readonly map = new Map<string, DoubleCheckResult>();
  get(key: string, hash: string): DoubleCheckResult | undefined {
    const hit = this.map.get(key);
    return hit && hit.storyHash === hash ? hit : undefined;
  }
  put(result: DoubleCheckResult): void {
    this.map.set(result.key, result);
  }
}
