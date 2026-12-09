// One assembly, three consumers. The profile table is pure and pinned; the floors and caps reach the sources.

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setTunableSource } from '../resilience/tunables.js';
import { gatherResearch } from './gather.js';
import { defaultSources } from './pipelineSources.js';
import { criteriaBlock, PROFILE_SOURCES, PROFILE_TERMS, resolveProfile } from './profiles.js';
import { runResearch } from './step.js';

afterEach(() => setTunableSource(undefined));

test('the table: which block kinds each consumer reads', () => {
  assert.deepEqual(PROFILE_SOURCES.dev, ['jira-comments', 'jira-links', 'jira-subtasks', 'jira-attachments', 'archive', 'docs', 'pr-reviews', 'confluence', 'itsm', 'aws', 'actions'], '+ the open pull requests\' review comments; 2.4.3: + read-only Confluence, ITSM and AWS; 2.5.5: + the GitHub Actions run the ticket links');
  assert.deepEqual(PROFILE_SOURCES.refine, ['jira-comments', 'jira-links', 'jira-subtasks', 'archive', 'docs']);
  assert.deepEqual(PROFILE_SOURCES.review, ['criteria', 'jira-comments', 'docs', 'archive', 'itsm', 'aws', 'actions']);
  for (const id of ['confluence', 'itsm', 'aws', 'actions'] as const) assert.ok((resolveProfile('dev').sourceMaxChars[id] ?? 0) > 0, `dev caps ${id}`);
  assert.ok(!PROFILE_SOURCES.refine.includes('jira-attachments'), 'refine does not read attachments');
  assert.ok(!PROFILE_SOURCES.review.includes('jira-links') && !PROFILE_SOURCES.review.includes('jira-attachments'));
});

test('the table: what each consumer searches by (dev the code area, refine the domain language, review architecture docs)', () => {
  assert.deepEqual(PROFILE_TERMS.dev, { archive: 'code', docs: 'code' });
  assert.deepEqual(PROFILE_TERMS.refine, { archive: 'domain', docs: 'domain' });
  assert.deepEqual(PROFILE_TERMS.review.docs, 'domain');
});

test('every profile has its own caps, a relevance floor, and reads the tunables at call time', () => {
  const [dev, refine, review] = [resolveProfile('dev'), resolveProfile('refine'), resolveProfile('review')];
  assert.deepEqual([dev.totalMaxChars, refine.totalMaxChars, review.totalMaxChars], [12_000, 6_000, 8_000]);
  assert.ok(dev.totalMaxChars > review.totalMaxChars && review.totalMaxChars > refine.totalMaxChars);
  assert.ok(refine.archive.maxHits < dev.archive.maxHits);
  assert.equal(dev.archive.minTermShare, 0.5);
  assert.equal(dev.docs.minScore, 3);
  setTunableSource((k) => ({ 'research.refine.totalMaxChars': 1_000, 'research.docs.minScore': 9, 'research.archive.minTermPct': 80, 'research.timeoutMs': 2_000 })[k]);
  const again = resolveProfile('refine');
  assert.equal(again.totalMaxChars, 1_000);
  assert.equal(again.docs.minScore, 9);
  assert.equal(again.archive.minTermShare, 0.8);
  assert.equal(again.timeoutMs, 2_000);
  assert.equal(resolveProfile('dev').totalMaxChars, 12_000, 'other profiles are unchanged');
});

const TICKET = { key: 'ABC-1', title: 'Fix checkoutTotal rounding', description: 'checkoutTotal rounds invoiceLines wrongly in taxCalculator.' };

function sidecarWith(archiveScore: number, docsScore: number) {
  return {
    async request<T>(method: string): Promise<T> {
      if (method === 'research/archive') return { query: '', searched: 5, totalHits: 1, tickets: [], notes: [], hits: [{ source: 'ledger', ticketId: 'ABC-9', runId: null, at: 1, score: archiveScore, title: 'Old fix', snippet: 'taxCalculator rounding' }] } as T;
      if (method === 'docs/status') return { lastIndexed: 'now', fileCount: 2, chunkCount: 4, staleCount: 0 } as T;
      if (method === 'docs/verify') return { ok: true, unindexedFiles: [] } as T;
      if (method === 'docs/search') return { hits: [{ file: 'docs/tax.md', heading: 'Tax', anchor: 'tax', score: docsScore, snippet: 'taxCalculator rounds each line' }] } as T;
      throw new Error(method);
    },
  };
}
const deps = (sidecar: ReturnType<typeof sidecarWith>) => ({ sidecar, storagePath: '<s>', workspaceRoot: () => '/ws', ask: async () => false, reindex: async () => undefined, report: () => undefined });

test('the floor reaches the sources through the profile, both ways: weak archive and docs hits give NOTHING, strong ones are used', async () => {
  const weak = defaultSources(deps(sidecarWith(1, 1)), 'review');
  const r1 = await gatherResearch(weak, TICKET, { totalMaxChars: 5_000, perSourceMaxChars: 2_000, timeoutMs: 1_000 });
  assert.deepEqual(r1.blocks, [], 'empty is a real answer');
  const strong = defaultSources(deps(sidecarWith(6, 8)), 'review');
  const r2 = await gatherResearch(strong, TICKET, { totalMaxChars: 5_000, perSourceMaxChars: 2_000, timeoutMs: 1_000 });
  assert.deepEqual(r2.blocks.map((b) => b.source), ['archive', 'docs']);
});

test('the review profile adds the criteria block, from the same lines as the checker', async () => {
  const lines: string[] = [];
  const out = await runResearch(
    { profile: 'review', sources: () => defaultSources(deps(sidecarWith(1, 1)), 'review'), extraBlocks: () => criteriaBlock(['ACC-1: one', 'ACC-2: two'], 'as written on the ticket'), trace: (l) => lines.push(l) },
    TICKET,
  );
  assert.deepEqual(out.blocks.map((b) => b.source), ['criteria']);
  assert.match(out.text, /\[criteria\] Acceptance criteria \(as written on the ticket\)/);
  assert.match(out.text, /ACC-1: one\nACC-2: two/);
  assert.match(out.line, /^Research: 1 criterion$/);
  assert.deepEqual(criteriaBlock([], 'x'), []);
});

test('the profile drops block kinds it does not read, even from a source that returns them', async () => {
  const jira = { id: 'jira-context', async gather() { return [{ source: 'jira-attachments' as const, title: 'a.txt', text: 'att', flags: [] }, { source: 'jira-comments' as const, title: 'c', text: 'com', flags: [] }]; } };
  const refine = await runResearch({ profile: 'refine', sources: () => [jira], trace: () => undefined }, TICKET);
  assert.deepEqual(refine.blocks.map((b) => b.source), ['jira-comments']);
  const dev = await runResearch({ profile: 'dev', sources: () => [jira], trace: () => undefined }, TICKET);
  assert.deepEqual(dev.blocks.map((b) => b.source), ['jira-comments', 'jira-attachments']);
});

test('zero sources, and no extra blocks: the step does nothing (the old behaviour) for every profile', async () => {
  for (const p of ['dev', 'refine', 'review'] as const) {
    const lines: string[] = [];
    const out = await runResearch({ profile: p, sources: () => [], trace: (l) => lines.push(l) }, TICKET);
    assert.equal(out.text, '');
    assert.deepEqual(lines, []);
  }
});

test('the step never throws, even when the source factory does', async () => {
  const out = await runResearch({ profile: 'dev', sources: () => { throw new Error('x'); }, trace: () => undefined }, TICKET);
  assert.equal(out.text, '');
});
