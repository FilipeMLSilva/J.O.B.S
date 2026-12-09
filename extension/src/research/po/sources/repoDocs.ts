// The `repo-docs` source: README, `docs/`, ADRs and CHANGELOG of the research checkout. It EXTENDS `research/docsSource.ts` (the sidecar docs
// index reads the PO's own workspace, which is not the temporary checkout), so a hit becomes a block through the one shared `docsBlocksFromHits`: the same
// safety pass, masking and caps. A decision record that says it was superseded keeps its block but is flagged `superseded` and named, so a stale doc can never
// stand as the current behaviour (A5). READ-ONLY. No `vscode` import.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import { docsBlocksFromHits, type DocsHitLike } from '../../docsSource.js';
import { capTotal } from '../../safety.js';
import type { ResearchBlock, ResearchBudget, ResearchSource, ResearchTicket } from '../../sources.js';
import { emptyReport, guarded, oneLineOf, qualify, searchTerms, type ResearchEnv } from '../sourceKit.js';
import { inIgnoredDir, isDocPath } from '../../../knowledge/languages.js';

const DOC_FILE = /(^|\/)(readme[^/]*|changelog[^/]*|history[^/]*|adrs?\/[^/]+|docs?\/.+|decisions?\/[^/]+)\.(md|markdown|txt|rst)$/i;
/** Also every document the shared knowledge names (ARCHITECTURE, CONTRIBUTING, `website/docs/`, `.mdx`, `.adoc` ...), outside ignored folders. */
const isRepoDoc = (p: string): boolean => (DOC_FILE.test(p) || (isDocPath(p) && !/\.(txt|org)$/i.test(p))) && !inIgnoredDir(p);
const MAX_DOC_BYTES = 300_000;
const SUPERSEDED = /\bstatus\b\s*[:\-]?\s*\**\s*superseded(?:\s+by)?\s*:?\s*\[?\s*((?:ADR[-\s]?)?\d{1,4}[\w./-]*)/i;

interface Section {
  heading: string;
  /** 1-based line of the heading. */
  start: number;
  end: number;
  lines: string[];
}

/** Splits a markdown file into sections at its headings. Text before the first heading is its own section. */
export function sections(lines: readonly string[]): Section[] {
  const out: Section[] = [];
  let cur: Section = { heading: '(top)', start: 1, end: 1, lines: [] };
  lines.forEach((text, i) => {
    if (/^#{1,6}\s+\S/.test(text)) {
      if (cur.lines.length > 0 || cur.heading !== '(top)') out.push(cur);
      cur = { heading: text.replace(/^#+\s*/, '').trim(), start: i + 1, end: i + 1, lines: [text] };
    } else {
      cur.lines.push(text);
      cur.end = i + 1;
    }
  });
  if (cur.lines.length > 0) out.push(cur);
  return out;
}

/** `Status: Superseded by ADR-0004` in the first lines of a decision record. */
export function supersededBy(lines: readonly string[]): string | undefined {
  const m = SUPERSEDED.exec(lines.slice(0, 15).join('\n'));
  return m ? m[1]!.trim() : undefined;
}

export function createRepoDocsSource(env: ResearchEnv): ResearchSource {
  return {
    id: 'repo-docs',
    async gather(_ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      const report = (env.reports['repo-docs'] = emptyReport());
      try {
        if (env.repos.length === 0) {
          report.failed = true;
          report.oneLine = 'No docs to read: no repository was opened for this ticket.';
          return [];
        }
        const terms = searchTerms(env.ticket, env.caps.maxTerms);
        const hits: (DocsHitLike & { score: number })[] = [];
        let files = 0;
        for (const repo of env.repos) {
          const listed = await guarded(report, `file list of ${repo.name}`, () => repo.git.git(['ls-files', '-z']));
          for (const path of (listed ?? '').split('\0').filter(isRepoDoc)) {
            if (signal?.aborted) break;
            files++;
            const text = await guarded(report, path, async () => {
              const abs = join(repo.root, path);
              const st = await fsp.stat(abs);
              if (st.size > MAX_DOC_BYTES) throw new Error('too large to read');
              return fsp.readFile(abs, 'utf8');
            });
            if (text === undefined) continue;
            const lines = text.split(/\r?\n/);
            const by = supersededBy(lines);
            const shown = qualify(env.repos, repo, path);
            if (by) env.facts.superseded.push({ path: shown, by });
            for (const sec of sections(lines)) {
              const low = sec.lines.join('\n').toLowerCase();
              const matched = terms.filter((t) => low.includes(t));
              if (matched.length === 0) continue;
              const hitsN = matched.reduce((n, t) => n + low.split(t).length - 1, 0);
              const body = sec.lines.slice(0, 14);
              const to = sec.start + body.length - 1;
              hits.push({
                file: shown,
                heading: sec.heading,
                anchor: String(sec.start),
                score: matched.length * 3 + Math.min(hitsN, 6),
                snippet: body.map((l, i) => `${sec.start + i}: ${l}`).join('\n'),
                ref: `${shown}:${sec.start}-${to}`,
                ...(by ? { extraFlags: ['superseded' as const], note: `superseded by ${by}` } : {}),
              });
            }
          }
        }
        hits.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
        // A decision record that was superseded must not crowd out the one that replaced it: keep the best of each group in order.
        const blocks = docsBlocksFromHits(hits, { maxHits: env.caps.maxDocHits, maxHitChars: env.caps.maxDocChars }, 'repo-docs');
        if (blocks.length === 0) {
          report.oneLine = files === 0 ? 'nothing found: the repository has no README, docs, ADR or CHANGELOG' : `nothing found in ${files} doc file${files === 1 ? '' : 's'} for: ${terms.slice(0, 4).join(', ') || 'no search words'}`;
          return [];
        }
        const top = blocks[0]!;
        report.citation = top.ref;
        const lead = hits[0]!;
        report.oneLine = `${top.ref} · ${oneLineOf(lead.snippet.replace(/^\d+:\s*/, '').replace(/\s\d+:\s/g, ' ')).slice(0, 80)}`;
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        report.failed = true;
        report.failures.push(err instanceof Error ? err.message : String(err));
        report.oneLine = `The docs could not be read: ${report.failures[0]!.slice(0, 120)}`;
        return [];
      }
    },
  };
}
