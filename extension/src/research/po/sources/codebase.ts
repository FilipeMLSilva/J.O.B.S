// The `codebase` source: where the behaviour lives. Searches the research checkout by the ticket's terms (`research/terms.ts`, through
// `searchTerms`), ranks files by distinct terms and by where they hit (identifiers, strings, routes, config keys, tests), and for the top files returns the
// matching lines with context, the callers one hop away, the config it reads, and the tests that pin it. Tests are first-class evidence of intended behaviour.
// READ-ONLY: `git grep` on the temporary checkout, `fs.readFile` of files git listed. No `vscode` import.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import type { ResearchBlock, ResearchBudget, ResearchSource, ResearchTicket } from '../../sources.js';
import { capTotal } from '../../safety.js';
import type { OpenedRepo } from '../codeAccess.js';
import { emptyReport, guarded, makeBlock, numbered, oneLineOf, qualify, searchTerms, type LocatedFile, type ResearchEnv, type SourceReport } from '../sourceKit.js';
import { inIgnoredDir, isTestPath } from '../../../knowledge/languages.js';

const SKIP_PATH = /(^|\/)(docs?|node_modules|vendor|dist|build|\.github)\/|\.(md|markdown|lock|svg|png|jpg|min\.js|map)$|(^|\/)(package-lock\.json|yarn\.lock|CODEOWNERS|CHANGELOG[^/]*)$/i;
const CONFIG_PATH = /\.(json|ya?ml|toml|ini|env)$|(^|\/)config\//i;
const ROUTE_LINE = /\b(route|router|app\.(get|post|put|delete)|@(Get|Post|Put|Delete)|endpoint)\b|["'`]\/[a-z][\w/-]*["'`]/i;
const MAX_FILE_BYTES = 200_000;

const memo = new WeakMap<ResearchEnv, { p: Promise<LocatedFile[]>; report: SourceReport }>();

function parseGrep(out: string): { path: string; n: number; text: string }[] {
  const rows: { path: string; n: number; text: string }[] = [];
  for (const line of out.split('\n')) {
    const m = /^([^:\n]+):(\d+):(.*)$/.exec(line.replace(/\r$/, ''));
    if (m) rows.push({ path: m[1]!, n: Number(m[2]), text: m[3]! });
  }
  return rows;
}

/** Finds and ranks the files that hold the behaviour. Memoised per run (code history uses it too, so the live view's order is the run's order). */
export function locate(env: ResearchEnv): Promise<LocatedFile[]> {
  let m = memo.get(env);
  if (!m) {
    const report = emptyReport();
    m = { p: doLocate(env, report), report };
    memo.set(env, m);
  }
  return m.p;
}

/** What went wrong while locating (the search for one word failing never stops the rest). */
export function locateFailures(env: ResearchEnv): string[] {
  return memo.get(env)?.report.failures ?? [];
}

async function doLocate(env: ResearchEnv, report: SourceReport): Promise<LocatedFile[]> {
  const terms = searchTerms(env.ticket, env.caps.maxTerms);
  env.facts.terms = terms;
  const all: LocatedFile[] = [];
  for (const repo of env.repos) {
    const byFile = new Map<string, { lines: Map<number, string>; terms: Set<string>; route: boolean }>();
    for (const term of terms) {
      const out = await guarded(report, `search for "${term}" in ${repo.name}`, () => repo.git.grep(['grep', '-n', '-I', '-i', '-F', '-e', term]));
      for (const row of parseGrep(out ?? '')) {
        if (SKIP_PATH.test(row.path) || inIgnoredDir(row.path)) continue;
        const f = byFile.get(row.path) ?? { lines: new Map<number, string>(), terms: new Set<string>(), route: false };
        f.lines.set(row.n, row.text);
        f.terms.add(term);
        if (ROUTE_LINE.test(row.text)) f.route = true;
        byFile.set(row.path, f);
      }
    }
    for (const [path, f] of byFile) {
      const role: LocatedFile['role'] = isTestPath(path) ? 'test' : CONFIG_PATH.test(path) ? 'config' : 'code';
      const score = f.terms.size * 3 + Math.min(f.lines.size, 4) + (f.route ? 2 : 0) + (role === 'test' ? 1 : 0) + (role === 'config' ? 1 : 0);
      all.push({ repo, path, role, terms: [...f.terms], score, lines: [...f.lines.entries()].sort((a, b) => a[0] - b[0]).map(([n, text]) => ({ n, text })) });
    }
  }
  all.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const code = all.filter((f) => f.role !== 'test').slice(0, env.caps.maxFiles);
  const tests = all.filter((f) => f.role === 'test').slice(0, 2);
  const picked = [...code, ...tests];
  env.facts.located = picked;
  return picked;
}

async function readLines(repo: OpenedRepo, path: string): Promise<string[] | undefined> {
  try {
    const abs = join(repo.root, path);
    const st = await fsp.stat(abs);
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
    return (await fsp.readFile(abs, 'utf8')).split(/\r?\n/);
  } catch {
    return undefined;
  }
}

/** Matching-line clusters widened by `ctx` lines, best first, at most `max`. */
export function ranges(matches: readonly number[], ctx: number, total: number, max: number): [number, number][] {
  const merged: { from: number; to: number; hits: number }[] = [];
  for (const n of matches) {
    const from = Math.max(1, n - ctx);
    const to = Math.min(total, n + ctx);
    const last = merged[merged.length - 1];
    if (last && from <= last.to + 1) {
      last.to = Math.max(last.to, to);
      last.hits++;
    } else merged.push({ from, to, hits: 1 });
  }
  return merged
    .sort((a, b) => b.hits - a.hits || a.from - b.from)
    .slice(0, max)
    .sort((a, b) => a.from - b.from)
    .map((r) => [r.from, r.to]);
}

/** Who owns a path, from CODEOWNERS (the answer to "whose component is this?" for the `scope` finding). Returns the matching lines with their numbers. */
export function ownerLines(owners: string, path: string): { n: number; text: string }[] {
  const out: { n: number; text: string }[] = [];
  const glob = (g: string): RegExp => new RegExp('^' + g.replace(/[.+?^$()|{}[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*') + '$');
  owners.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) return;
    const [pattern = ''] = line.split(/\s+/);
    const p = pattern.replace(/^\//, '');
    const hit = pattern.endsWith('/') ? path.startsWith(p) : pattern.includes('*') ? glob(p).test(path) : path === p || path.startsWith(`${p}/`);
    if (hit) out.push({ n: i + 1, text: raw });
  });
  return out;
}

const DECL = /\b(?:function|class|def|const|let|var|interface|type)\s+([A-Za-z_][A-Za-z0-9_]{3,})/;
const CONFIG_READ = /\b(?:config|settings|flags?|features?|process\.env|env)\.([A-Za-z_][A-Za-z0-9_]*)|\b(?:getFlag|isEnabled|flag)\(\s*['"]([\w.-]+)['"]/gi;

export function createCodebaseSource(env: ResearchEnv): ResearchSource {
  return {
    id: 'codebase',
    async gather(_ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      const report = (env.reports.codebase = emptyReport());
      const blocks: ResearchBlock[] = [];
      try {
        if (env.repos.length === 0) {
          report.failed = true;
          report.oneLine = 'No code to read: no repository was opened for this ticket.';
          return [];
        }
        const located = await locate(env);
        report.failures.push(...locateFailures(env));
        if (located.length === 0) {
          report.oneLine = `nothing found in the code for: ${env.facts.terms.slice(0, 4).join(', ') || 'no search words'}`;
          return [];
        }
        const cap = env.caps;
        for (const f of located) {
          if (signal?.aborted) break;
          const lines = await readLines(f.repo, f.path);
          if (!lines) {
            report.failures.push(`${f.path}: could not be read`);
            continue;
          }
          const path = qualify(env.repos, f.repo, f.path);
          for (const [from, to] of ranges(f.lines.map((l) => l.n), cap.contextLines, lines.length, cap.maxRangesPerFile)) {
            blocks.push(makeBlock('codebase', `${f.role === 'test' ? 'Test' : f.role === 'config' ? 'Config' : 'Code'} ${path}:${from}-${to}`, numbered(lines, from, to), `${path}:${from}-${to}`, cap.maxBlockChars));
          }
          if (f.role === 'config') continue;
          // Config / flags it reads.
          const reads = new Map<string, number>();
          lines.forEach((text, i) => {
            for (const m of text.matchAll(CONFIG_READ)) reads.set(m[1] ?? m[2]!, reads.get(m[1] ?? m[2]!) ?? i + 1);
          });
          if (reads.size > 0 && f.role === 'code') {
            const first = Math.min(...reads.values());
            const last = Math.max(...reads.values());
            blocks.push(makeBlock('codebase', `Config read by ${path}`, [...reads.entries()].map(([k, n]) => `${n}: ${lines[n - 1]}  -> ${k}`).join('\n'), `${path}:${first}-${last}`, cap.maxBlockChars));
          }
          // Callers, one hop: identifiers declared near the hits.
          if (f.role === 'code') {
            const idents = new Set<string>();
            for (const l of f.lines.slice(0, 3)) {
              for (let i = Math.max(0, l.n - 4); i < Math.min(lines.length, l.n + 1); i++) {
                const m = DECL.exec(lines[i] ?? '');
                if (m) idents.add(m[1]!);
              }
            }
            for (const ident of [...idents].slice(0, 2)) {
              const out = await guarded(report, `callers of ${ident}`, () => f.repo.git.grep(['grep', '-n', '-I', '-i', '-w', '-F', '-e', ident]));
              const callers = parseCallers(out ?? '', f.path).slice(0, cap.maxCallers);
              if (callers.length > 0) {
                const where = callers[0]!;
                blocks.push(makeBlock('codebase', `Callers of ${ident}`, callers.map((c) => `${qualify(env.repos, f.repo, c.path)}:${c.n}: ${c.text.trim()}`).join('\n'), `${qualify(env.repos, f.repo, where.path)}:${where.n}-${where.n}`, cap.maxBlockChars));
              }
            }
          }
        }
        // Who owns the located code (CODEOWNERS): the evidence for "this touches another team".
        for (const repo of env.repos) {
          for (const file of ['CODEOWNERS', '.github/CODEOWNERS', 'docs/CODEOWNERS']) {
            const owners = (await readLines(repo, file))?.join('\n');
            if (owners === undefined) continue;
            const lines: { n: number; text: string }[] = [];
            for (const f of located.filter((x) => x.repo === repo && x.role === 'code')) for (const l of ownerLines(owners, f.path)) if (!lines.some((x) => x.n === l.n)) lines.push(l);
            if (lines.length > 0) {
              lines.sort((a, b) => a.n - b.n);
              blocks.push(makeBlock('codebase', `Owners of the code found (${file})`, lines.map((l) => `${l.n}: ${l.text}`).join('\n'), `${qualify(env.repos, repo, file)}:${lines[0]!.n}-${lines[lines.length - 1]!.n}`, cap.maxBlockChars));
            }
            break;
          }
        }
        const best = located.find((f) => f.role === 'code') ?? located[0]!;
        const line = best.lines[0]!;
        const tests = located.filter((f) => f.role === 'test').length;
        report.citation = `${qualify(env.repos, best.repo, best.path)}:${line.n}`;
        report.oneLine = `${report.citation} · ${oneLineOf(line.text).slice(0, 80)}${tests > 0 ? ` · ${tests} test file${tests === 1 ? '' : 's'}` : ''}`;
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        report.failed = true;
        report.failures.push(err instanceof Error ? err.message : String(err));
        report.oneLine = `The code could not be searched: ${report.failures[0]!.slice(0, 120)}`;
        return capTotal(blocks, budget.maxChars);
      }
    },
  };
}

function parseCallers(out: string, own: string): { path: string; n: number; text: string }[] {
  return parseGrep(out).filter((r) => r.path !== own && !SKIP_PATH.test(r.path) && !inIgnoredDir(r.path));
}
