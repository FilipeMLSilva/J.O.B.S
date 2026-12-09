// The Split step of a batch: one pasted list in, one ticket per line out. Pure (no Jira, no model, no clock). The rules, from the brief:
//   - one ticket per line / list item, at most BATCH_CAP lines; a longer list is refused in words BEFORE anything is drafted;
//   - a line that repeats an earlier one (the same words, ignoring case, punctuation and spacing) is merged into the FIRST line it repeats ("Merged into Ticket #14");
//   - "maybe SHOP-44" in a line is the person's hint that SHOP-44 may already cover it: it is lifted out of the text and kept beside the line (a Gap to answer);
//   - nothing here decides anything about an existing Jira ticket: a hint is only a hint.

import { BATCH_CAP } from '../tracker/drafts.js';

export { BATCH_CAP };

/** Longest a line is kept (a pasted paragraph is clipped; the person sees the clipped text). */
export const LINE_MAX = 400;

export interface SplitLine {
  /** 0-based position among the kept lines. */
  order: number;
  /** The line without its bullet or number, and without the "maybe KEY" hint. */
  text: string;
  /** The key the person hinted ("maybe SHOP-44"), upper case. */
  maybe?: string;
  /** The `order` of the first line this one repeats. */
  mergedInto?: number;
}

export type SplitResult =
  | { ok: true; lines: SplitLine[]; /** How many lines are not repeats. */ unique: number }
  | { ok: false; message: string };

const BULLET = /^\s*(?:[-*•◦]|\d{1,3}[.)])\s+/;
const MAYBE = /[\s,;(–—-]*\bmaybe\s+([A-Za-z][A-Za-z0-9]{1,9}-\d{1,9})\b\)?[\s.,;]*/i;

/** The words of a line, for telling a repeat: lower case, letters and digits only, one space between. */
export const lineKey = (text: string): string =>
  text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

/** The pasted text as the person's lines: no blank lines, no bullets or numbers. */
export function rawLines(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(BULLET, '').trim())
    .filter(Boolean);
}

export function splitSource(text: string): SplitResult {
  const raw = rawLines(text);
  if (raw.length === 0) return { ok: false, message: 'There is nothing to split: paste one item per line. Nothing was drafted.' };
  if (raw.length > BATCH_CAP) {
    return { ok: false, message: `This list has ${raw.length} lines. A batch holds at most ${BATCH_CAP}, so nothing was drafted. Split the list in two and start a batch for each.` };
  }
  const first = new Map<string, number>();
  const lines: SplitLine[] = [];
  let unique = 0;
  raw.forEach((l, order) => {
    const m = MAYBE.exec(l);
    const without = (m ? `${l.slice(0, m.index)} ${l.slice(m.index + m[0].length)}` : l).replace(/\s+/g, ' ').trim();
    const clipped = without.length > LINE_MAX ? `${without.slice(0, LINE_MAX - 1).trimEnd()}…` : without;
    const text2 = clipped || l.slice(0, LINE_MAX);
    const k = lineKey(text2);
    const seen = k ? first.get(k) : undefined;
    if (seen === undefined) {
      if (k) first.set(k, order);
      unique += 1;
    }
    lines.push({ order, text: text2, ...(m ? { maybe: m[1]!.toUpperCase() } : {}), ...(seen !== undefined ? { mergedInto: seen } : {}) });
  });
  return { ok: true, lines, unique };
}
