// The findings research makes WITHOUT a model, from what the sources gathered. Deterministic: the same ticket and sources give the same findings.
//   - untestable-ac: an acceptance criterion the story checker's own detector calls vague or open-ended (`acChecker.ts`; no word list here).
//   - duplicate:     a probable duplicate ticket, by text similarity AND the same component or epic. A near-miss in another component is NOT one (it is only noted).
//   - unknown-term:  a domain phrase of the ticket found nowhere in the code, the docs or Confluence (the PO may mean something else).
// Every finding is plain language, carries citations the verifier can check, and never writes anything. No `vscode` import.

import { createHash } from 'node:crypto';
import type { AcChecker } from './acChecker.js';
import type { SimilarTicket } from './sourceKit.js';
import type { Citation, Confidence, Finding, FindingKind, PoTicketText, Severity } from './types.js';

export function findingId(kind: FindingKind, subject: string): string {
  return `${kind}:${createHash('sha1').update(`${kind}|${subject.toLowerCase()}`).digest('hex').slice(0, 8)}`;
}

export function mk(kind: FindingKind, severity: Severity, title: string, meaning: string, evidence: Citation[], confidence: Confidence, subject: string, fix?: Finding['fix']): Finding {
  return { id: findingId(kind, subject), kind, severity, title, meaning, evidence, confidence, ...(fix ? { fix } : {}), by: 'rule' };
}

const short = (s: string, n = 90): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// ------------------------------------------------------------------------------------------------------------------ untestable-ac

export async function untestableAcFindings(po: PoTicketText, checker: AcChecker | undefined): Promise<{ findings: Finding[]; note?: string }> {
  if (!checker) return { findings: [], note: 'The story checker was not reachable, so vague wording in the criteria was not checked.' };
  const findings: Finding[] = [];
  let unreachable = false;
  for (const ac of po.accs) {
    const words = await checker.vague(ac);
    if (words === undefined) {
      unreachable = true;
      continue;
    }
    if (words.length === 0) continue;
    const list = words.map((w) => `"${w}"`).join(' and ');
    findings.push(
      mk(
        'untestable-ac',
        'should-fix',
        `A tester cannot check "${short(ac, 60)}"`,
        `${list} cannot be measured, so nobody can say whether this is met. Say what the customer can observe, with a number where there is one, for example "within 2 seconds".`,
        [{ kind: 'po-text', quote: ac }],
        'settled',
        ac,
        { field: 'acc', text: `Rewrite this criterion so it has an observable outcome instead of ${list}.` },
      ),
    );
  }
  return { findings, ...(unreachable ? { note: 'The story checker could not be reached for some criteria, so they were not checked.' } : {}) };
}

// ------------------------------------------------------------------------------------------------------------------ duplicate

const DONE = /^(done|closed|resolved|released|cancel+ed|rejected|won't do|wont do)$/i;
const IN_FLIGHT = /progress|review|testing|qa|doing|developing/i;

export interface DuplicateOutcome {
  findings: Finding[];
  /** Near misses that were looked at and NOT reported, with why (for the run log). */
  considered: string[];
}

/** Similarity at which two tickets in the same component or epic are a probable duplicate, and the higher bar when nothing says where either belongs. */
export const DUPLICATE_SAME_PLACE = 0.5;
export const DUPLICATE_NO_PLACE = 0.7;

export function duplicateFindings(po: PoTicketText, similar: readonly SimilarTicket[]): DuplicateOutcome {
  const findings: Finding[] = [];
  const considered: string[] = [];
  const mine = (po.components ?? []).map((c) => c.toLowerCase());
  for (const s of similar) {
    if (s.key === po.key) continue;
    const theirs = s.components.map((c) => c.toLowerCase());
    const sameComponent = mine.length > 0 && theirs.some((c) => mine.includes(c));
    const sameEpic = !!po.epic && s.epic === po.epic;
    const differentPlace = mine.length > 0 && theirs.length > 0 && !sameComponent && !sameEpic;
    const bar = sameComponent || sameEpic ? DUPLICATE_SAME_PLACE : differentPlace ? Infinity : DUPLICATE_NO_PLACE;
    if (s.similarity < bar) {
      if (s.similarity >= DUPLICATE_SAME_PLACE) considered.push(`${s.key} reads ${Math.round(s.similarity * 100)}% alike but is in ${differentPlace ? `another component (${s.components.join(', ')})` : 'no shared place'}: not a duplicate`);
      continue;
    }
    if (DONE.test(s.status.trim())) {
      considered.push(`${s.key} is ${s.status}${s.resolution ? ` (${s.resolution})` : ''}: shown as "already exists" or history, not as a duplicate`);
      continue;
    }
    const inFlight = IN_FLIGHT.test(s.status);
    findings.push(
      mk(
        'duplicate',
        inFlight ? 'blocker' : 'should-fix',
        `${s.key} looks like the same request`,
        `${s.key} ("${short(s.summary, 70)}") is ${s.status.toLowerCase() || 'open'} and reads ${Math.round(s.similarity * 100)}% like this ticket${sameComponent ? ', in the same area' : sameEpic ? ', in the same epic' : ''}. ${inFlight ? 'Someone is already working on it, so a second ticket would duplicate work in progress.' : 'Check whether this ticket is needed, or whether the two should be one.'} Nothing was closed or linked.`,
        [{ kind: 'ticket', key: s.key, quote: short(s.summary, 80) }],
        s.similarity >= 0.7 ? 'settled' : 'inconclusive',
        s.key,
      ),
    );
  }
  return { findings, considered };
}

// ------------------------------------------------------------------------------------------------------------------ unknown-term

const FIRST_WORD_NOT_A_TERM = new Set(['given', 'when', 'then', 'and', 'the', 'a', 'an', 'as', 'i', 'if', 'customers', 'customer', 'users', 'user', 'refund', 'returns', 'return', 'show', 'check']);

/** Capitalised phrases of two or three words and quoted phrases: the words a PO uses as names of things. */
export function domainPhrases(po: PoTicketText): string[] {
  const texts = [po.title, po.what, po.why, ...po.accs, ...po.edgeCases];
  const out: string[] = [];
  const add = (p: string): void => {
    const phrase = p.replace(/\s+/g, ' ').trim();
    if (phrase.length >= 4 && !out.some((x) => x.toLowerCase() === phrase.toLowerCase())) out.push(phrase);
  };
  for (const text of texts) {
    for (const m of text.matchAll(/"([^"\n]{3,40})"|“([^”\n]{3,40})”/g)) add(m[1] ?? m[2]!);
    for (const m of text.matchAll(/\b([A-Z][a-z]{2,}(?:\s+[A-Z][a-z]{2,}){1,2})\b/g)) {
      let words = m[1]!.split(/\s+/);
      while (words.length > 0 && FIRST_WORD_NOT_A_TERM.has(words[0]!.toLowerCase())) words = words.slice(1);
      if (words.length >= 2) add(words.join(' '));
    }
  }
  return out.slice(0, 6);
}

export type AbsentFn = (term: string, places: readonly ('code' | 'docs' | 'confluence')[]) => Promise<boolean>;

export async function unknownTermFindings(po: PoTicketText, absent: AbsentFn, confluenceReadable: boolean): Promise<Finding[]> {
  const out: Finding[] = [];
  const places: ('code' | 'docs' | 'confluence')[] = confluenceReadable ? ['code', 'docs', 'confluence'] : ['code', 'docs'];
  for (const phrase of domainPhrases(po)) {
    if (!(await absent(phrase, places))) continue;
    // The whole phrase is nowhere. It is a made-up name only if some word of it is nowhere either ("Gift Card Refund" is made of words the code knows).
    const words = phrase.split(/\s+/).filter((w) => w.length >= 3);
    let someWordMissing = words.length === 0;
    for (const w of words) {
      if (await absent(w, places)) {
        someWordMissing = true;
        break;
      }
    }
    if (!someWordMissing) continue;
    out.push(
      mk(
        'unknown-term',
        'should-fix',
        `"${phrase}" was not found anywhere`,
        `Nobody can find "${phrase}" in the code, the docs${confluenceReadable ? ' or Confluence' : ''}, so it may mean something different from what you intend. Say what it means in your own words, or ask the developers.${confluenceReadable ? '' : ' Confluence was not searched (no token), so this is less certain.'}`,
        [{ kind: 'absence', term: phrase, searched: places }, { kind: 'po-text', quote: phrase }],
        confluenceReadable ? 'settled' : 'inconclusive',
        phrase,
      ),
    );
  }
  return out;
}
