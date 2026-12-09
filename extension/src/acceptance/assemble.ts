// The ONE assembly of a ticket's acceptance criteria. The cockpit's Criteria tab and the pipeline's checker both
// read their list from here, so the cockpit can never show criteria the checker does not verify (producer and judge share one
// assembly). Pure and `vscode`-free.
//
// Rules: the deterministic rungs (field, description, checklist) are the ticket's own and are always used. A deduced or
// code-inferred list is used ONLY once the person confirmed it (`acc.confirmed`). Anything else falls back to one criterion:
// the ticket's own request.

import { accId, type AccItem, type AccResult, type AccSource } from './extract.js';

export interface AssembledCriteria {
  items: AccItem[];
  /** `fallback`: nothing usable was written or confirmed, so the list is the ticket's own request. */
  source: AccSource | 'fallback';
  /** The person confirmed a proposed or inferred list. */
  confirmed: boolean;
}

/**
 * A Bug's title says what is WRONG ("Back leads to the main page instead of the details page"); as a criterion
 * the checker read it as the behaviour to build and failed the fix. A Bug (by its type, or with no type, a title that reads as a defect)
 * becomes "the reported bug no longer happens".
 */
export function isBugReport(title: string, type?: string): boolean {
  if (type) return /\b(bug|defect|incident|problem)\b/i.test(type);
  return /\binstead of\b|\b(does|do|is|are|was|were)\s*(n['’]?t|not)\b|\b(can['’]?t|cannot|won['’]?t)\b|\bcrash(es|ed|ing)?\b|\bbroken\b/i.test(title);
}

export function assembleCriteria(acc: AccResult | undefined, title: string, type?: string): AssembledCriteria {
  if (acc && acc.items.length > 0) {
    const s = acc.source;
    if (s === 'field' || s === 'description' || s === 'checklist') return { items: acc.items, source: s, confirmed: false };
    if ((s === 'deduced' || s === 'code') && acc.confirmed === true) return { items: acc.items, source: s, confirmed: true };
  }
  const plain = title.replace(/\s+/g, ' ').trim();
  const text = isBugReport(plain, type)
    ? `The reported bug no longer happens: "${plain}" (the ticket's title describes what is wrong, not what to build)`
    : `${plain} (the ticket's own request)`;
  return { items: [{ id: accId(text), text }], source: 'fallback', confirmed: false };
}

/** A label the ticket wrote itself (`ACC-2: ...`) is dropped: the checker's label is the position, so it never doubles. */
const OWN_LABEL = /^ACC[-_ ]?\d+\s*[:.)-]\s*/i;

/** The labelled lines the checker is given and reports against. `ACC-n` is the position in the list, so it is stable for the same list. */
export function checkerLines(items: readonly AccItem[]): string[] {
  return items.map((i, n) => `ACC-${n + 1}: ${i.text.replace(OWN_LABEL, '')}`);
}
