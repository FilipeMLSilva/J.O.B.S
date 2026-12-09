// One assembly, three consumers. A PROFILE says what each consumer reads and how much: the Dev pipeline (`dev`), the
// backlog / PO refine step (`refine`) and the Review dispatch (`review`). The table is pure; `resolveProfile` fills the numbers from the
// tunables at call time (resilience/tunables.ts, keys `research.*`), so a changed value applies to the next run without a reload.
//
// Every profile has its own caps and the same RELEVANCE FLOOR rule for archive and docs: under the floor they return NOTHING, not their
// closest match ("empty is a real answer"). `vscode`-free.

import { tunable } from '../resilience/tunables.js';
import type { ResearchBlock, ResearchSourceId } from './sources.js';
import type { TermKind } from './terms.js';

export type ResearchProfileId = 'dev' | 'refine' | 'review';

/** Which block kinds each consumer reads (the pure table the tests pin). */
export const PROFILE_SOURCES: Readonly<Record<ResearchProfileId, readonly ResearchSourceId[]>> = {
  dev: ['jira-comments', 'jira-links', 'jira-subtasks', 'jira-attachments', 'archive', 'docs', 'pr-reviews', 'confluence', 'itsm', 'aws', 'actions'],
  refine: ['jira-comments', 'jira-links', 'jira-subtasks', 'archive', 'docs'],
  review: ['criteria', 'jira-comments', 'docs', 'archive', 'itsm', 'aws', 'actions'],
};

/** What each consumer searches for: dev wants the code area; refine wants the business language; review wants architecture and conventions
 * from the docs and past work in the same area from the archive. */
export const PROFILE_TERMS: Readonly<Record<ResearchProfileId, { archive: TermKind; docs: TermKind }>> = {
  dev: { archive: 'code', docs: 'code' },
  refine: { archive: 'domain', docs: 'domain' },
  review: { archive: 'code', docs: 'domain' },
};

/** Fixed per-profile shape numbers (hits kept and the characters of one hit); the totals, the timeout and the floors are tunables. */
const SHAPE: Readonly<Record<ResearchProfileId, { archiveHits: number; docsHits: number; hitChars: number; perSource: Partial<Record<ResearchSourceId, number>> }>> = {
  dev: { archiveHits: 4, docsHits: 4, hitChars: 600, perSource: { 'jira-comments': 5_000, 'jira-attachments': 4_000, archive: 2_500, docs: 3_000, 'pr-reviews': 8_000, confluence: 3_000, itsm: 3_000, aws: 4_000, actions: 7_000 } },
  refine: { archiveHits: 3, docsHits: 3, hitChars: 400, perSource: { 'jira-comments': 3_000, archive: 1_500, docs: 1_500 } },
  review: { archiveHits: 3, docsHits: 4, hitChars: 500, perSource: { criteria: 2_000, 'jira-comments': 2_500, archive: 1_500, docs: 2_500, itsm: 1_500, aws: 2_000, actions: 3_000 } },
};

export interface ResearchProfile {
  id: ResearchProfileId;
  sources: readonly ResearchSourceId[];
  terms: { archive: TermKind; docs: TermKind };
  totalMaxChars: number;
  perSourceMaxChars: number;
  timeoutMs: number;
  sourceMaxChars: Partial<Record<ResearchSourceId, number>>;
  archive: { maxHits: number; maxHitChars: number; minTermShare: number };
  docs: { maxHits: number; maxHitChars: number; minScore: number };
}

export function resolveProfile(id: ResearchProfileId): ResearchProfile {
  const shape = SHAPE[id];
  const totalKey = id === 'dev' ? 'research.dev.totalMaxChars' : id === 'refine' ? 'research.refine.totalMaxChars' : 'research.review.totalMaxChars';
  return {
    id,
    sources: PROFILE_SOURCES[id],
    terms: PROFILE_TERMS[id],
    totalMaxChars: tunable(totalKey),
    perSourceMaxChars: tunable('research.perSourceMaxChars'),
    timeoutMs: tunable('research.timeoutMs'),
    sourceMaxChars: shape.perSource,
    archive: { maxHits: shape.archiveHits, maxHitChars: shape.hitChars, minTermShare: tunable('research.archive.minTermPct') / 100 },
    docs: { maxHits: shape.docsHits, maxHitChars: shape.hitChars, minScore: tunable('research.docs.minScore') },
  };
}

/** The ticket's acceptance criteria as a block, for the Review profile. The lines come from the SAME assembly as the checker (R1). */
export function criteriaBlock(lines: readonly string[], origin: string): ResearchBlock[] {
  if (lines.length === 0) return [];
  return [{ source: 'criteria', title: `Acceptance criteria (${origin})`, text: lines.join('\n'), flags: [] }];
}
