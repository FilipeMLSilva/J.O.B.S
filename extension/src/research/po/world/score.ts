// Scoring what a run reported against the world's answer key, as plain counts. A reported finding is RIGHT when it is the planted finding of a key
// entry (same kind, and its evidence satisfies every citation the entry wants); a key entry is FOUND when some reported finding is right for it. Recall = found /
// key size, precision = right / reported. A zero denominator is never a pass: the caller asserts the denominators are what they should be. Test/rig code.

import type { Citation, Finding } from '../types.js';
import { DECOYS, type CiteWant, type KeyEntry, type ResearchWorld } from './researchWorld.js';

export function satisfies(c: Citation[], want: CiteWant, world: ResearchWorld): boolean {
  if ('code' in want) return c.some((x) => x.kind === 'code' && x.path === want.code);
  if ('ticket' in want) return c.some((x) => x.kind === 'ticket' && x.key === want.ticket);
  if ('page' in want) return c.some((x) => x.kind === 'page' && x.id === want.page);
  if ('commit' in want) return c.some((x) => x.kind === 'commit' && x.sha.startsWith((world.shas[want.commit] ?? '?').slice(0, 7)));
  if ('po' in want) return c.some((x) => x.kind === 'po-text' && x.quote.toLowerCase().includes(want.po.toLowerCase()));
  if ('absence' in want) return c.some((x) => x.kind === 'absence' && x.term.toLowerCase() === want.absence.toLowerCase());
  const q = want.quote.toLowerCase();
  return c.some((x) => 'quote' in x && typeof x.quote === 'string' && x.quote.toLowerCase().includes(q));
}

export const isFor = (f: Pick<Finding, 'kind' | 'evidence'>, e: KeyEntry, world: ResearchWorld): boolean => f.kind === e.kind && e.cites.every((w) => satisfies(f.evidence, w, world));

export interface Score {
  keySize: number;
  reported: number;
  found: string[];
  missing: string[];
  right: number;
  /** Reported findings that are no key entry's planted finding. */
  wrong: Finding[];
  decoyHits: { decoy: string; finding: Finding }[];
  recall: string;
  precision: string;
}

export function scoreAgainstKey(world: ResearchWorld, findings: readonly Finding[]): Score {
  const found = new Set<string>();
  let right = 0;
  const wrong: Finding[] = [];
  for (const f of findings) {
    const hit = world.key.find((e) => isFor(f, e, world));
    if (hit) {
      found.add(hit.id);
      right++;
    } else wrong.push(f);
  }
  const decoyHits = findings.flatMap((f) => DECOYS.filter((d) => d.hit(f)).map((d) => ({ decoy: d.id, finding: f })));
  return {
    keySize: world.key.length,
    reported: findings.length,
    found: [...found].sort(),
    missing: world.key.filter((e) => !found.has(e.id)).map((e) => e.id),
    right,
    wrong,
    decoyHits,
    recall: `${found.size}/${world.key.length}`,
    precision: `${right}/${findings.length}`,
  };
}
