// The amber line of the live view ("Docs and code disagree so far. If that holds, a Flag will be raised for you.") BEFORE the model has spoken.
// A cheap, deterministic hint only: a decided document or page and the code state a quantity (days, minutes, hours, weeks) about the same thing and the numbers
// differ. It never becomes a finding by itself (the model and the verifier do that); documents that say they were superseded are left out. Pure.

import { contentWords } from './similarity.js';
import type { Facts } from './sourceKit.js';
import type { ResearchBlock } from '../sources.js';

const QUANTITY = /\b(\d{1,4})\s*(day|week|hour|minute|second)s?\b/gi;

function quantities(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(QUANTITY)) out.add(`${m[1]} ${m[2]!.toLowerCase()}`);
  return out;
}

const INTENDED = new Set(['repo-docs', 'confluence']);
const CURRENT = new Set(['codebase']);

export function disagreementHint(blocks: readonly ResearchBlock[], facts: Pick<Facts, 'superseded'>): string | undefined {
  const old = new Set(facts.superseded.map((s) => s.path));
  const said = blocks.filter((b) => INTENDED.has(b.source) && !b.flags.includes('superseded') && !(b.ref && old.has(b.ref.replace(/:\d+-\d+$/, ''))));
  const code = blocks.filter((b) => CURRENT.has(b.source));
  for (const a of said) {
    const qa = quantities(a.text);
    if (qa.size === 0) continue;
    const wa = contentWords(`${a.title} ${a.text}`.replace(/\d+/g, ' '));
    for (const c of code) {
      const qc = quantities(c.text);
      if (qc.size === 0) continue;
      const wc = contentWords(`${c.title} ${c.text}`.replace(/\d+/g, ' '));
      let shared = 0;
      for (const w of wa) if (wc.has(w)) shared++;
      const sameUnit = [...qa].some((x) => [...qc].some((y) => x.split(' ')[1] === y.split(' ')[1]));
      const equal = [...qa].some((x) => qc.has(x));
      if (shared >= 2 && sameUnit && !equal) return 'Docs and code disagree so far. If that holds, a Flag will be raised for you.';
    }
  }
  return undefined;
}
