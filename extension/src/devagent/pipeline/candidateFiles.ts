// C1 M3: the writer's FILE CONTEXT. Before its first model request the writer is given candidate files of the chosen checkout(s):
//   1. the files the ticket, its comments and the research blocks NAME (a path that exists in the checkout, or a bare file name that
//      matches one or two files),
//   2. the editor's open file (when it is inside that checkout),
//   3. the files Stage A's light look ranks for the ticket's words (acceptance/doubleCheck.ts `lookAtRepo` / `rankFiles`).
// Named files come first; the cap (`writer.contextFiles`) applies to the whole list. With none, the caller stops before any request.
// Pure over a `RepoFiles` port. No `vscode` import.

import { keywordsOf, lookAtRepo, type RepoFiles } from '../../acceptance/doubleCheck.js';
import { mentionedPaths } from './repoDeduce.js';
import { isTestPath, languageOf } from '../../knowledge/languages.js';

export interface CandidateRepo {
  /** The repo's name in a multi-repo run; absent for the primary. */
  label?: string;
  root: string;
  repo: RepoFiles;
}

export interface CandidateInput {
  ticket: { title: string; description: string };
  /** Criteria lines (Stage A), used for ranking words only. */
  criteria?: string[];
  /** The research text (comments, links, docs): files it names are candidates. */
  research?: string;
  /** The primary first. */
  repos: CandidateRepo[];
  /** The editor's open file, relative to the checkout `root` it sits in; `undefined` when it is not inside it. */
  active?: (root: string) => string | undefined;
  limit: number;
}

export interface Candidates {
  /** The primary checkout's files. */
  files: string[];
  /** The other checkouts' files of a multi-repo run. */
  repoFiles: { repo: string; path: string }[];
  /** How many were named by the text (the rest were ranked or open). */
  named: number;
}

const FILE_WORD = /(?<![\w./@-])([\w@-]+(?:\.[\w-]+)*\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w/-])/g;

/** Files of `paths` that `text` names: whole paths (or path suffixes), then bare file names that match at most two files. */
/**
 * A finding or a person's words name code by its symbol ("CartSummaryScreen and its children", `useRefreshCartItems`), not by
 * path. A CamelCase or backticked name of six letters or more is the file whose name is that symbol (a source file, its test last), at most two per name.
 */
export function symbolFiles(text: string, paths: readonly string[]): string[] {
  const names = new Set<string>();
  for (const m of text.matchAll(/`([A-Za-z_$][\w$]{5,})`|\b([A-Z][a-z0-9]+(?:[A-Z][A-Za-z0-9]*)+|use[A-Z][A-Za-z0-9]{3,})\b/g)) names.add((m[1] ?? m[2])!);
  // Source files of any language J.O.B.S knows (knowledge/languages.json), tests by its rules too.
  const code = { test: (p: string): boolean => languageOf(p) !== undefined };
  const test = { test: isTestPath };
  const out: string[] = [];
  for (const name of names) {
    const hits = paths.filter((p) => code.test(p) && p.slice(p.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '').replace(/\.(spec|test)$/, '').replace(/(Tests?|Spec|_test|_spec)$/, '') === name).sort((a, b) => Number(test.test(a)) - Number(test.test(b)));
    if (hits.length > 0 && hits.length <= 4) for (const h of hits.slice(0, 2)) if (!out.includes(h)) out.push(h);
  }
  return out;
}

export function namedFiles(text: string, paths: readonly string[]): string[] {
  const out: string[] = [];
  const add = (p: string): void => {
    if (!out.includes(p)) out.push(p);
  };
  const set = new Set(paths);
  for (const m of mentionedPaths(text)) {
    if (set.has(m)) add(m);
    else {
      const tail = paths.filter((p) => p.endsWith(`/${m}`));
      if (tail.length > 0 && tail.length <= 2) tail.forEach(add);
    }
  }
  const byBase = new Map<string, string[]>();
  for (const p of paths) {
    const base = p.slice(p.lastIndexOf('/') + 1);
    byBase.set(base, [...(byBase.get(base) ?? []), p]);
  }
  for (const m of text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, ' ').matchAll(FILE_WORD)) {
    const hits = byBase.get(m[1]!);
    if (hits && hits.length <= 2) hits.forEach(add);
  }
  return out;
}

export async function findCandidateFiles(input: CandidateInput): Promise<Candidates> {
  const text = `${input.ticket.title}\n${input.ticket.description}\n${input.research ?? ''}`;
  const terms = keywordsOf({ summary: input.ticket.title, description: input.ticket.description, criteria: (input.criteria ?? []).map((t, i) => ({ id: `c${i}`, text: t })) as never });
  const perRepo: { r: CandidateRepo; named: string[]; open?: string; ranked: string[] }[] = [];
  for (const r of input.repos) {
    const paths = await r.repo.files().catch(() => [] as string[]);
    const named = namedFiles(text, paths);
    const open = input.active?.(r.root);
    const look = await lookAtRepo(r.repo, terms).catch(() => undefined);
    perRepo.push({ r, named, ...(open && paths.includes(open) ? { open } : {}), ranked: look?.files ?? [] });
  }
  const picked: { repo: CandidateRepo; path: string }[] = [];
  const has = (r: CandidateRepo, p: string): boolean => picked.some((x) => x.repo === r && x.path === p);
  const push = (r: CandidateRepo, p: string): void => {
    if (picked.length < input.limit && !has(r, p)) picked.push({ repo: r, path: p });
  };
  for (const x of perRepo) x.named.forEach((p) => push(x.r, p));
  const named = picked.length;
  for (const x of perRepo) if (x.open) push(x.r, x.open);
  // Ranked files share what is left, one from each repo in turn (the primary first).
  for (let i = 0; i < Math.max(0, ...perRepo.map((x) => x.ranked.length)); i++) for (const x of perRepo) if (x.ranked[i]) push(x.r, x.ranked[i]!);
  const primary = input.repos[0];
  return {
    files: picked.filter((p) => p.repo === primary).map((p) => p.path),
    repoFiles: picked.filter((p) => p.repo !== primary && p.repo.label).map((p) => ({ repo: p.repo.label!, path: p.path })),
    named,
  };
}

/** Text that points the writer at the code's own precedent ("the same error pattern as the other list pages", "like the existing screens"). */
export const REFERS_TO_SIBLINGS = /\b(?:same|similar|like|consistent with|matching|match(?:es)?|as (?:in|on|for)|follow(?:s|ing)?|mirror(?:s|ing)?)\b[^.\n]{0,60}\b(?:other|existing|rest of the|remaining|sibling|neighbou?ring|all the)\b|\b(?:shared|common|established|existing|usual) (?:pattern|convention|approach|way)\b/i;

/**
 * The files beside each source file of `files` that play the same part: its path with one folder swapped
 * (`src/app/orders/page.tsx` → `src/app/products/page.tsx`), the deepest folder first, sources only. At most `max`, none of `files`.
 */
export function siblingFiles(files: readonly string[], paths: readonly string[], max = 3): string[] {
  const out: string[] = [];
  for (const f of files.filter((p) => languageOf(p) !== undefined && !isTestPath(p))) {
    const segs = f.split('/');
    for (let i = segs.length - 2; i >= 0 && out.length < max; i--) {
      const hits = paths.filter((p) => {
        if (p === f || files.includes(p) || out.includes(p) || isTestPath(p)) return false;
        const q = p.split('/');
        return q.length === segs.length && q.every((s, j) => (j === i ? s !== segs[i] : s === segs[j]));
      });
      if (hits.length === 0) continue;
      for (const h of hits.sort()) if (out.length < max) out.push(h);
      break;
    }
  }
  return out;
}

const HINT_STOP = new Set(['file', 'files', 'code', 'read', 'with', 'that', 'this', 'from', 'what', 'where', 'which', 'they', 'them', 'their', 'have', 'there', 'source', 'module', 'modules', 'function', 'class', 'component', 'state', 'fields', 'exist', 'handled', 'should', 'would', 'need', 'needs', 'more', 'context', 'see', 'how', 'and', 'the']);

/**
 * The files a context request names in words. A path or file name (also one with an elided
 * folder), a symbol, a folder (its source files), or two words a path holds together ("authentication reducer"). At most `max`.
 */
export function contextHintFiles(hint: string, paths: readonly string[], max = 8): string[] {
  const out = [...namedFiles(hint, paths), ...symbolFiles(hint, paths)];
  const add = (p: string): void => {
    if (!out.includes(p) && out.length < max) out.push(p);
  };
  // A path whose middle was elided (`src/navigation/…/PrivateScreens.tsx`): its first folder and its file name.
  for (const m of hint.matchAll(/([\w@-]+(?:\/[\w@.-]+)*)\/(?:…|\.\.\.)\/([\w@.-]+\.[A-Za-z][A-Za-z0-9]{0,5})/g)) {
    const hits = paths.filter((p) => p.startsWith(`${m[1]}/`) && p.endsWith(`/${m[2]}`));
    if (hits.length <= 2) hits.forEach(add);
  }
  // A folder: its source files, not its tests.
  for (const m of hint.matchAll(/(?<![\w@.-])((?:[\w@.-]+\/)+)(?![\w@.-])/g)) {
    const dir = m[1]!.replace(/^\.\//, '');
    const inDir = paths.filter((p) => p.startsWith(dir) && !p.slice(dir.length).includes('/') && languageOf(p) !== undefined && !isTestPath(p));
    if (inDir.length && inDir.length <= max) inDir.forEach(add);
  }
  // Two words a source file's path holds together.
  const words = [...new Set((hint.toLowerCase().match(/[a-z][a-z0-9]{3,}/g) ?? []).filter((w) => !HINT_STOP.has(w)))];
  for (let i = 0; i < words.length; i++) {
    for (let j = i + 1; j < words.length; j++) {
      const hits = paths.filter((p) => languageOf(p) !== undefined && !isTestPath(p) && p.toLowerCase().includes(words[i]!) && p.toLowerCase().includes(words[j]!));
      if (hits.length > 0 && hits.length <= 3) hits.forEach(add);
    }
  }
  return out.slice(0, max);
}
