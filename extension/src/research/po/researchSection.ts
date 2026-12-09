// The "PO Research" section the created / backlog-ready write puts in the description, for the developers. DIRECTION, not how-tos: what the research found that stood,
// what the PO overruled and why (and who), skipped research and why, with the places to look. About twelve lines at most; no implementation steps, no code excerpts (a citation is a
// place to look: a file and line, a ticket, a page). Pure.

import type { Citation, EdgeVerdict, Finding, FindingKind } from './types.js';
import type { Overrule, SkippedResearch } from './readiness.js';

export const SECTION_HEAD = '## PO Research';
const MAX_LINES = 12;
/** The edge-case verdicts beside the findings, at most this many. */
const MAX_EDGE_LINES = 8;

/** A place to look, never an excerpt. */
export function place(c: Citation): string | undefined {
  switch (c.kind) {
    case 'code':
      return `${c.path}:${c.line}`;
    case 'commit':
      return `commit ${c.sha.slice(0, 8)}`;
    case 'ticket':
      return c.key;
    case 'page':
      return `Confluence page ${c.id}`;
    default:
      return undefined;
  }
}

/** Text that reads like an instruction to a developer ("add a check in X", "refactor Y", "use Z") or carries code. It would bias the development, so it is never written as it is. */
const INSTRUCTION = /^\s*(?:please\s+)?(?:add|use|refactor|change|implement|create|write|replace|move|extract|rename|fix|update|remove|call|wrap|switch|make|build|introduce|ensure|guard|validate|throw|return|set|call|migrate|split|inline|delete|handle|expose|cache|log|test|mock)\b|\b(?:should|needs? to|must|have to|ought to|you can|we should|we could|could be|can be)\s+(?:be\s+)?(?:add|use|refactor|chang|implement|creat|writ|replac|mov|extract|renam|fix|updat|remov|call|wrap|switch|mak|build|introduc|ensur|guard|validat|migrat|split|handl|expos|cach)|\b(?:in|inside|within)\s+(?:the\s+)?(?:function|method|class|module|file|component|handler|service|controller)\b|`|\w\(\)|[{};]|=>/i;

export const readsLikeInstruction = (text: string): boolean => INSTRUCTION.test(text);

/** What each kind says as a plain fact when its own words would have read as an instruction. */
const KIND_FACT: Readonly<Record<FindingKind, string>> = {
  contradiction: 'What the ticket says differs from what the product does or what was decided',
  'sources-disagree': 'The code, the docs and Confluence do not agree with each other',
  'already-exists': 'This behaviour already exists, is in progress, or was tried before',
  duplicate: 'A very similar ticket exists',
  'missing-edge-case': 'A case the criteria do not cover exists in the product',
  'untestable-ac': 'A criterion has no outcome a tester can see',
  scope: 'The change reaches another team or a shared contract',
  'unknown-term': 'A term in the ticket appears nowhere in the code, docs or Confluence',
  'unsupported-claim': 'A fact stated in the Why is not supported by the sources',
};

/** The finding as ONE plain line of what is true or open: its title when that reads as a fact, else the kind's own fact (never an instruction, never code). */
export const factOf = (f: Pick<Finding, 'title' | 'kind'>): string => {
  const t = f.title.replace(/\s+/g, ' ').trim().replace(/[.:;]+$/, '');
  return t && !readsLikeInstruction(t) ? t : KIND_FACT[f.kind];
};

const SEVERITY: Record<Finding['severity'], number> = { blocker: 0, 'should-fix': 1, note: 2 };

/**
 * `edges` and `fixes`: 2.5.5, for a ticket already in Jira (a draft takes them into its own fields instead): research's verdict on each edge case, and the edge
 * case or criterion a finding proposes, so the developers read what research settled without J.O.B.S rewriting the product owner's own lines.
 */
export function researchSection(o: { findings: readonly Finding[]; overrules: readonly Overrule[]; skipped?: SkippedResearch; partial?: boolean; edges?: readonly EdgeVerdict[]; fixes?: boolean }): string | undefined {
  const lines: string[] = [];
  const over = new Map(o.overrules.map((x) => [x.findingId, x]));
  if (o.skipped) lines.push(`- Research was skipped by the product owner${o.skipped.reason.trim() ? `: ${o.skipped.reason.trim()}` : '.'}`);
  const stood = [...o.findings].filter((f) => !over.has(f.id)).sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  for (const f of stood) {
    const where = [...new Set(f.evidence.map(place).filter((x): x is string => !!x))].slice(0, 3).join(', ');
    const fix = o.fixes && f.fix && (f.fix.field === 'edgeCase' || f.fix.field === 'acc') ? ` ${f.fix.field === 'acc' ? 'Proposed criterion' : 'Proposed edge case'}: "${f.fix.text.replace(/\s+/g, ' ').trim()}".` : '';
    lines.push(`- ${f.severity === 'blocker' ? 'Blocking' : f.severity === 'should-fix' ? 'To settle' : 'Note'}: ${factOf(f)}.${f.confidence === 'inconclusive' ? ' Not settled by research; developers to decide.' : ''}${fix}${where ? ` See ${where}.` : ''}`);
  }
  for (const f of o.findings) {
    const x = over.get(f.id);
    if (x) lines.push(`- Overruled by ${x.by}${x.at ? ` on ${new Date(x.at).toISOString().slice(0, 10)}` : ''}: ${factOf(f)}. Reason: ${x.reason.trim()}`);
  }
  if (o.partial) lines.push('- The research was partial: not every place was read.');
  const edges = (o.edges ?? []).slice(0, MAX_EDGE_LINES).map((e) => `- Edge case "${e.text.replace(/\s+/g, ' ').trim()}": ${e.state === 'settled' ? 'settled by research' : 'for a developer'}. ${e.why}${e.place ? ` See ${e.place}.` : ''}`);
  if (lines.length === 0 && edges.length === 0 && !o.skipped) return `${SECTION_HEAD}\nResearch found nothing that needs the developers' attention.`;
  const shown = lines.slice(0, MAX_LINES - 1);
  if (lines.length > shown.length) shown.push(`- ${lines.length - shown.length} more finding${lines.length - shown.length === 1 ? '' : 's'} in J.O.B.S.`);
  return `${SECTION_HEAD}\n${[...shown, ...edges].join('\n')}`;
}

const HEADING = /^\s*(?:#{1,6}\s+|h[1-6]\.\s+)\S/;
const OURS = /^\s*(?:#{1,6}\s+|h[1-6]\.\s+)PO Research\s*$/i;

/** The description with its "PO Research" section replaced (or added at the end). Everything else is kept line for line, so a second write never doubles the section. */
export function withResearchSection(description: string, section: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of description.split('\n')) {
    if (OURS.test(line.replace(/\r$/, ''))) {
      skipping = true;
      continue;
    }
    if (skipping && HEADING.test(line)) skipping = false;
    if (!skipping) out.push(line);
  }
  const kept = out.join('\n').replace(/\s+$/, '');
  return kept ? `${kept}\n\n${section}\n` : `${section}\n`;
}
