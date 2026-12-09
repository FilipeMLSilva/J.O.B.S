// The ticket archive as a `ResearchSource`. It asks the sidecar's existing `research/archive` (the decision ledger, run
// traces and the editor record) for the ticket's terms and keeps only hits that clear a RELEVANCE FLOOR: at least `minTermShare` of the
// searched terms must occur in the hit. Under the floor it returns NOTHING, not the closest match ("empty is a real answer").
// Every block goes through the R4 safety pass (secret scan, injection label, caps). It never throws and reports a failure once per
// episode. The ticket's own earlier runs are left out (its text is already in the prompt). No `vscode` import.

import type { ArchiveAnswer, ArchiveHit, ResearchSidecar } from './ports.js';
import { addFlag, capTotal, cutText, EpisodeOnce, errorText, safeLabel, safetyPass } from './safety.js';
import type { ResearchBlock, ResearchBudget, ResearchFlag, ResearchSource, ResearchTicket } from './sources.js';
import { researchTerms, type TermKind } from './terms.js';

export interface ArchiveSourceOptions {
  /** Most hits kept. */
  maxHits: number;
  /** Characters kept of one hit's snippet. */
  maxHitChars: number;
  /** 0..1: the share of the searched terms a hit must contain. 0.5 with 6 terms = 3. Always at least one term. */
  minTermShare: number;
  /** Most terms searched. */
  maxTerms: number;
  terms: TermKind;
}

export const ARCHIVE_DEFAULTS: ArchiveSourceOptions = { maxHits: 4, maxHitChars: 600, minTermShare: 0.5, maxTerms: 6, terms: 'code' };

export interface ArchiveSourceDeps {
  sidecar: ResearchSidecar;
  storagePath: string;
  /** Where a failure is reported (once per episode); a sanitised line, no text of the archive. */
  report: (what: string) => void;
  options?: Partial<ArchiveSourceOptions>;
}

/** How many of `n` searched terms a hit must match. */
export function requiredTerms(n: number, share: number): number {
  return Math.min(n, Math.max(1, Math.ceil(n * share - 1e-9)));
}

export function createArchiveSource(deps: ArchiveSourceDeps): ResearchSource {
  const o: ArchiveSourceOptions = { ...ARCHIVE_DEFAULTS, ...(deps.options ?? {}) };
  const episode = new EpisodeOnce(deps.report);
  return {
    id: 'archive',
    async gather(ticket: ResearchTicket, budget: ResearchBudget, signal?: AbortSignal): Promise<ResearchBlock[]> {
      try {
        if (signal?.aborted) return [];
        const terms = researchTerms(ticket, o.terms, o.maxTerms);
        if (terms.length === 0) return [];
        const answer = await deps.sidecar.request<ArchiveAnswer>('research/archive', { storagePath: deps.storagePath, query: terms.join(' '), limit: o.maxHits * 3 + 3 });
        episode.ok();
        if (signal?.aborted) return [];
        const need = requiredTerms(terms.length, o.minTermShare);
        const hits = (answer?.hits ?? []).filter((h: ArchiveHit) => h.score >= need && h.ticketId !== ticket.key);
        const blocks: ResearchBlock[] = [];
        for (const h of hits.slice(0, o.maxHits)) {
          const flags: ResearchFlag[] = [];
          const title = safeLabel(`${h.ticketId ?? h.source}: ${String(h.title ?? '').replace(/\s+/g, ' ').trim()}`);
          const body = safetyPass(String(h.snippet ?? '').replace(/\s+/g, ' ').trim());
          for (const f of body.flags) addFlag(flags, f);
          if (title.redacted) addFlag(flags, 'secret-redacted');
          const c = cutText(body.text, o.maxHitChars);
          if (c.truncated) addFlag(flags, 'truncated');
          const ref = h.ticketId ?? h.runId ?? undefined;
          blocks.push({ source: 'archive', title: `Archive: ${title.text}`, text: c.text, ...(ref ? { ref: safeLabel(ref).text } : {}), flags });
        }
        if (hits.length > o.maxHits && blocks.length > 0) addFlag(blocks[blocks.length - 1]!.flags, 'truncated');
        return capTotal(blocks, budget.maxChars);
      } catch (err) {
        episode.failed(`archive research failed: ${errorText(err).slice(0, 200)}`);
        return [];
      }
    },
  };
}
