// A research run's snapshot as the focus panel draws it (frame `v23-w-focus-agent`): "Looking for ... now in <source>, k of n places", one row per place with
// a state dot and a one-line result, the Evidence tab growing ("3 so far"), numbered citations, the amber line while sources disagree, "Sources read (n)", and, when the
// run is done, the findings in plain words with their citations underneath. Pure: no `vscode`.

import type { Overrule } from '../../research/po/readiness.js';
import { PLACE_LABEL, type Citation, type Finding, type FindingKind, type RunSnapshot } from '../../research/po/types.js';
import type { FindingCard, PoResearchPatch, ResearchPlace } from './types.js';

const KIND_WORD: Readonly<Record<FindingKind, string>> = {
  contradiction: 'Contradiction',
  'sources-disagree': 'Sources disagree',
  'already-exists': 'Already exists',
  duplicate: 'Possible duplicate',
  'missing-edge-case': 'Missing edge case',
  'untestable-ac': 'Cannot be tested',
  scope: 'Needs another team',
  'unknown-term': 'Unknown term',
  'unsupported-claim': 'Unsupported claim',
};

const q = (s: string | undefined): string => (s ? ` "${s.replace(/\s+/g, ' ').slice(0, 90)}"` : '');

/** One citation as a technical line for the Evidence tab. */
export function citationLine(c: Citation): string {
  switch (c.kind) {
    case 'code':
      return `${c.path}:${c.line}${c.endLine && c.endLine !== c.line ? `-${c.endLine}` : ''} -${q(c.quote)}`;
    case 'commit':
      return `commit ${c.sha.slice(0, 10)}${q(c.quote)}`;
    case 'ticket':
      return `${c.key}${q(c.quote)}`;
    case 'page':
      return `Confluence page ${c.id}${q(c.quote)}`;
    case 'po-text':
      return `The ticket says${q(c.quote)}`;
    case 'absence':
      return `Searched ${c.searched.join(', ')} for "${c.term}": found nowhere`;
  }
}

export const findingCard = (f: Finding, overrule?: Overrule, draft = false): FindingCard => ({
  id: f.id,
  kind: KIND_WORD[f.kind],
  severity: f.severity,
  title: f.title,
  meaning: f.meaning,
  confidence: f.confidence,
  evidence: f.evidence.map(citationLine),
  ...(f.fix ? { fix: f.fix.text, ...(draft && (f.fix.field === 'acc' || f.fix.field === 'edgeCase') ? { fixAcceptable: true } : {}) } : {}),
  ...(overrule ? { overruled: { by: overrule.by, reason: overrule.reason } } : {}),
});

const NEXT_WORD: Record<string, string> = { 'code-history': 'git log and blame · next', codebase: 'the code · next', 'repo-docs': 'README, docs and decisions · next', confluence: 'the Confluence spaces · next', 'jira-related': 'links and similar tickets · next' };

/** A run that ended without finishing, in the words the research row says (the busy state is gone; the note says why). */
export function endedWords(s: RunSnapshot): string | undefined {
  if (s.status !== 'stopped' && s.status !== 'failed' && s.status !== 'budget-stopped') return undefined;
  const why = (s.stoppedBecause ?? '').replace(/^Stopped\.\s*/, '').trim();
  const head = s.status === 'failed' ? 'Research failed.' : 'Research stopped.';
  return `${head}${why ? ` ${why}` : s.status === 'failed' ? '' : ' What it found so far is kept.'}${/Run it again/.test(why) ? '' : ' Run it again or skip it.'}`;
}

export function researchPatch(s: RunSnapshot, o: { asker?: string; question?: string; overrules?: readonly Overrule[]; draft?: boolean } = {}): PoResearchPatch {
  const running = s.status === 'running' || s.status === 'pending';
  const read = s.rows.filter((r) => r.state === 'done').length;
  const places: ResearchPlace[] = s.rows.map((r) => ({
    label: PLACE_LABEL[r.place],
    state: r.state === 'reading' ? 'now' : r.state,
    detail: r.state === 'reading' ? `${r.result || PLACE_LABEL[r.place]} · reading now` : r.state === 'next' ? (NEXT_WORD[r.place] ?? 'next') : r.result || (r.state === 'failed' ? 'could not be read' : 'nothing found'),
  }));
  const blockers = s.findings.filter((f) => f.severity === 'blocker').length;
  const where = s.now ? `now in ${PLACE_LABEL[s.now.place]}, ${s.now.k} of ${s.now.n} places` : `${read} of ${s.rows.length} places read${s.status === 'stopped' ? ', stopped' : s.status === 'answered-now' ? ', answered now' : ''}`;
  const partial = s.partial ? (s.stoppedBecause ?? 'This answer is partial: not every place was read.') : undefined;
  const dropped = s.dropped.unsupported > 0 || s.dropped.stale > 0 ? `${s.dropped.unsupported} possible finding${s.dropped.unsupported === 1 ? ' was' : 's were'} left out because ${s.dropped.unsupported === 1 ? 'its' : 'their'} citations could not be checked${s.dropped.stale > 0 ? `, and ${s.dropped.stale} because it rested only on a document a newer decision replaced` : ''}.` : undefined;
  const impact = running
    ? `Until this finishes, the question is unanswered. If the docs and the code disagree, you get a Flag.`
    : s.findings.length === 0
      ? 'Research is done and found nothing that needs your attention.'
      : `Research is done: ${s.findings.length} finding${s.findings.length === 1 ? '' : 's'}${blockers > 0 ? `, ${blockers} of them blocking` : ''}. Each says what it means for the customer; the evidence is in the Evidence tab.`;
  return {
    research: {
      looking: s.looking[0] ?? '',
      where,
      places,
      running,
      ...(o.asker ? { asker: o.asker } : {}),
      ...(o.question ? { question: o.question } : {}),
      ...(s.disagreement ? { caution: s.disagreement } : {}),
      ...(partial ? { partial } : {}),
      ...(endedWords(s) ? { ended: endedWords(s)! } : {}),
      sources: { count: s.sourcesRead.length, line: s.sourcesLine, items: s.sourcesRead },
      ...(running ? {} : { findings: s.findings.map((f) => findingCard(f, o.overrules?.find((x) => x.findingId === f.id), o.draft === true)) }),
      ...(s.notes.length > 0 ? { notes: s.notes } : {}),
      ...(dropped ? { droppedLine: dropped } : {}),
    },
    evidence: s.evidence.map((e) => ({ ref: String(e.n), text: `${e.citation} · ${e.text}` })),
    impact,
  };
}
