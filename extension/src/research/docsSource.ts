// The docs index as a `ResearchSource`. It asks the sidecar's existing `docs/search` for the ticket's terms and keeps only
// hits above a RELEVANCE FLOOR (BM25 score at least `minScore`, and at least one searched term in the heading, path or snippet). Under
// the floor it returns NOTHING ("empty is a real answer").
//
// Index health: when the index is missing (never indexed, no files) or the workspace has markdown it lacks (`docs/verify`, which compares
// the workspace's markdown, minus the indexer's ignores, with the indexed paths), the person is asked ONCE per session, without waiting,
// "Docs are not fully indexed. Re-index docs?", and a yes runs the existing `jobs.reindexDocs`. Research carries on without the docs
// while the question is open. Every block goes through the R4 safety pass. Never throws; a failure is reported once per episode.
// No `vscode` import.

import type { DocsSidecar } from '../docs/ports.js';
import type { DocsStatusAnswer, DocsVerifyAnswer } from './ports.js';
import { addFlag, capTotal, cutText, EpisodeOnce, errorText, safeLabel, safetyPass } from './safety.js';
import type { ResearchBlock, ResearchBudget, ResearchFlag, ResearchSource, ResearchSourceId, ResearchTicket } from './sources.js';
import { researchTerms, type TermKind } from './terms.js';
import { committedOnly } from './uncommitted.js';

export interface DocsSourceOptions {
  maxHits: number;
  maxHitChars: number;
  /** BM25 score a hit must reach. */
  minScore: number;
  maxTerms: number;
  terms: TermKind;
}

export const DOCS_DEFAULTS: DocsSourceOptions = { maxHits: 4, maxHitChars: 700, minScore: 3, maxTerms: 6, terms: 'code' };

export const REINDEX_QUESTION = 'Docs are not fully indexed. Re-index docs?';

interface DocsHit {
  file: string;
  heading: string;
  anchor: string;
  score: number;
  snippet: string;
}

/** A documentation hit as a block maker needs it. `ref` (when given) replaces `file#anchor`, `extraFlags` are added, `source` defaults to `docs`. */
export interface DocsHitLike extends DocsHit {
  ref?: string;
  extraFlags?: ResearchFlag[];
  /** Shown after the heading, e.g. "superseded by ADR-0004". */
  note?: string;
}

/**
 * The ONE way a documentation hit becomes a block (the safety pass, label masking, the per-hit cut, the "more hits than shown" flag). The sidecar docs index
 * (`createDocsSource`) and the PO research's repo-docs source (research/po/sources/repoDocs.ts, which reads a temporary checkout the index does not know)
 * both come through here, so what counts as masked, flagged and cut is decided once.
 */
export function docsBlocksFromHits(hits: readonly DocsHitLike[], o: Pick<DocsSourceOptions, 'maxHits' | 'maxHitChars'>, source: ResearchSourceId = 'docs'): ResearchBlock[] {
  const blocks: ResearchBlock[] = [];
  for (const h of hits.slice(0, o.maxHits)) {
    const flags: ResearchFlag[] = [...(h.extraFlags ?? [])];
    const ref = safeLabel(h.ref ?? `${h.file}#${h.anchor}`);
    const title = safeLabel(`${h.file} - ${h.heading}${h.note ? ` (${h.note})` : ''}`);
    const body = safetyPass(String(h.snippet ?? '').replace(/\s+/g, ' ').trim());
    for (const f of body.flags) addFlag(flags, f);
    if (ref.redacted || title.redacted) addFlag(flags, 'secret-redacted');
    const c = cutText(body.text, o.maxHitChars);
    if (c.truncated) addFlag(flags, 'truncated');
    blocks.push({ source, title: `Docs: ${title.text}`, text: c.text, ref: ref.text, flags });
  }
  if (hits.length > o.maxHits && blocks.length > 0) addFlag(blocks[blocks.length - 1]!.flags, 'truncated');
  return blocks;
}

export interface DocsSourceDeps {
  sidecar: DocsSidecar;
  storagePath: string;
  workspaceRoot: () => string | undefined;
  /** Non-blocking question; resolves true on a yes. The source never awaits it inside `gather`. */
  ask: (question: string, action: string) => Promise<boolean>;
  /** The existing `jobs.reindexDocs`. */
  reindex: () => Promise<unknown>;
  report: (what: string) => void;
  options?: Partial<DocsSourceOptions>;
  /** Is this file changed and not committed? Such a hit is left out (the host passes live/gitUncommitted.ts; absent: no check). */
  uncommitted?: (absPath: string) => Promise<boolean>;
  /** Told which docs were left out because they are not committed. */
  trace?: (line: string) => void;
}

export function createDocsSource(deps: DocsSourceDeps): ResearchSource {
  const o: DocsSourceOptions = { ...DOCS_DEFAULTS, ...(deps.options ?? {}) };
  const episode = new EpisodeOnce(deps.report);
  let asked = false;

  /** At most once per session; fire and forget. */
  const offerReindex = (): void => {
    if (asked) return;
    asked = true;
    void (async () => {
      try {
        if (await deps.ask(REINDEX_QUESTION, 'Re-index docs')) await deps.reindex();
      } catch (err) {
        episode.failed(`docs re-index offer failed: ${errorText(err).slice(0, 200)}`);
      }
    })();
  };

  return {
    id: 'docs',
    async gather(ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      try {
        const root = deps.workspaceRoot();
        if (!root || signal?.aborted) return [];
        const params = { storagePath: deps.storagePath, workspaceRoot: root };
        const status = await deps.sidecar.request<DocsStatusAnswer>('docs/status', params);
        const missing = !status || status.lastIndexed === null || status.fileCount === 0;
        let lacking = false;
        if (!missing) {
          const verify = await deps.sidecar.request<DocsVerifyAnswer>('docs/verify', params).catch(() => undefined);
          lacking = (verify?.unindexedFiles?.length ?? 0) > 0;
        }
        if (missing || lacking) offerReindex();
        if (missing) {
          episode.ok();
          return [];
        }
        const terms = researchTerms(ticket, o.terms, o.maxTerms);
        if (terms.length === 0 || signal?.aborted) {
          episode.ok();
          return [];
        }
        const found = await deps.sidecar.request<{ hits: DocsHit[] }>('docs/search', { ...params, query: terms.join(' '), limit: o.maxHits * 3 + 3 });
        episode.ok();
        const relevant = (found?.hits ?? []).filter((h) => {
          if (!(h.score >= o.minScore)) return false;
          const hay = `${h.file} ${h.heading} ${h.snippet}`.toLowerCase();
          return terms.some((t) => hay.includes(t));
        });
        // Only what is committed counts; an uncommitted doc (a run's own edit, too) would feed research its own guess as a fact.
        const { kept: hits, dropped } = deps.uncommitted ? await committedOnly(relevant, root, deps.uncommitted) : { kept: relevant, dropped: [] as string[] };
        if (dropped.length) deps.trace?.(`[jobs-research] docs: left out ${dropped.length} uncommitted file(s): ${dropped.slice(0, 5).join(', ')}`);
        const blocks = docsBlocksFromHits(hits, o);
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        episode.failed(`docs research failed: ${errorText(err).slice(0, 200)}`);
        return [];
      }
    },
  };
}
