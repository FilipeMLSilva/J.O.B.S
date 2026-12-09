// Source precedence and honesty. Pure rules over findings, decided in code, not left to the model:
//   - CURRENT behaviour: code and tests outrank docs, Confluence and comments. A contradiction that rests on docs alone cannot settle how the system behaves today:
//     it stays, but as inconclusive and should-fix (the developers can settle it).
//   - INTENDED behaviour: the most recent DECIDED source (an accepted ticket's criteria, a Confluence spec, an ADR) outranks older ones. A decision record that says it was
//     superseded is history: a citation of it never supports a finding, so a finding that rests only on a superseded document disappears (counted as `stale`).
//   - When sources disagree, do not pick silently: `sources-disagree` is a blocker until someone decides, and it is never "settled".
//   - A contradiction of current behaviour (code, test) or of a decided ticket is a blocker.
// No `vscode` import.

import type { Facts } from './sourceKit.js';
import type { Citation, Finding } from './types.js';
import { isDocPath as isKnownDoc, isTestPath } from '../../knowledge/languages.js';

export interface PrecedenceResult {
  kept: Finding[];
  /** Findings dropped because they rested only on superseded documents. */
  stale: { finding: Finding; why: string }[];
  notes: string[];
}

const supersededPaths = (facts: Pick<Facts, 'superseded'>): Map<string, string> => new Map(facts.superseded.map((s) => [s.path, s.by]));

const isFile = (c: Citation): c is Extract<Citation, { kind: 'code' }> => c.kind === 'code';
// Tests and documents as the shared knowledge knows them, in any language (knowledge/languages.json).
const isDocPath = (p: string): boolean => isKnownDoc(p) || /(^|\/)(docs?|adrs?|decisions?)\//i.test(p);

/** A citation that is CURRENT behaviour: source code or a test (not a document). */
export const isCurrentBehaviour = (c: Citation): boolean => isFile(c) && (isTestPath(c.path) || (!isDocPath(c.path) && !/(^|\/)CODEOWNERS$/.test(c.path)));

export function applyPrecedence(findings: readonly Finding[], facts: Pick<Facts, 'superseded'>): PrecedenceResult {
  const old = supersededPaths(facts);
  const kept: Finding[] = [];
  const stale: PrecedenceResult['stale'] = [];
  const notes: string[] = [];
  for (const f of findings) {
    // A superseded document supports nothing: strip those citations.
    const evidence = f.evidence.filter((c) => !(isFile(c) && old.has(c.path)));
    const removed = f.evidence.length - evidence.length;
    let next: Finding = removed > 0 ? { ...f, evidence } : f;
    if (removed > 0) {
      const only = evidence.filter((c) => c.kind !== 'po-text');
      const stillSays = f.kind === 'sources-disagree' ? new Set(only.map((c) => (isFile(c) ? c.path : JSON.stringify(c)))).size >= 2 : only.length > 0;
      if (!stillSays) {
        stale.push({ finding: f, why: `it rested on ${[...old.entries()].filter(([p]) => f.evidence.some((c) => isFile(c) && c.path === p)).map(([p, by]) => `${p} (superseded by ${by})`).join(', ')}` });
        continue;
      }
      notes.push(`${f.id}: a superseded document was left out of the evidence`);
    }
    const current = next.evidence.some(isCurrentBehaviour);
    const decidedTicket = next.evidence.some((c) => c.kind === 'ticket');
    if (next.kind === 'sources-disagree') {
      next = { ...next, severity: 'blocker', confidence: 'inconclusive' };
    } else if (next.kind === 'contradiction') {
      next = current || decidedTicket ? { ...next, severity: 'blocker' } : { ...next, severity: next.severity === 'blocker' ? 'should-fix' : next.severity, confidence: 'inconclusive' };
    }
    kept.push(next);
  }
  return { kept, stale, notes };
}
