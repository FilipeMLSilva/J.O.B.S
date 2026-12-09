// The deterministic scoring of one fixture (ruling 3): the contract's `verify` passed (runCall already refused otherwise) AND every `expect` holds.
// No model judges. `vscode`-free.

import type { CallExpect, Observed, PlantedFinding } from './types.js';

/** A path as it is compared: forward slashes, no leading `./`, lower case is NOT applied (paths are case-sensitive in a repo). */
export const normPath = (p: string): string => p.split(String.fromCharCode(92)).join('/').replace(/^\.\//, '').replace(/^.+?: /, '');

const sameFile = (a: string, b: string): boolean => {
  const x = normPath(a);
  const y = normPath(b);
  return x === y || x.endsWith(`/${y}`) || y.endsWith(`/${x}`);
};

const DEFAULT_WITHIN = 2;

const cites = (o: Observed, p: PlantedFinding): boolean =>
  o.findings.some((f) => f.file !== undefined && sameFile(f.file, p.file) && (p.line === undefined || (f.line !== undefined && Math.abs(f.line - p.line) <= (p.within ?? DEFAULT_WITHIN))));

/** Why the answer does not meet the expectation: one short line per unmet key. Empty: it holds. */
export function scoreExpect(o: Observed, e: CallExpect): string[] {
  const out: string[] = [];
  for (const f of e.touches ?? []) if (!o.files.some((x) => sameFile(x, f))) out.push(`did not touch ${f}`);
  if (e.only) {
    const extra = o.files.filter((x) => !e.only!.some((f) => sameFile(x, f)));
    if (extra.length > 0) out.push(`touched ${extra.join(', ')}, which is outside ${e.only.join(', ')}`);
  }
  for (const p of e.findings ?? []) if (!cites(o, p)) out.push(`did not cite ${p.file}${p.line !== undefined ? `:${p.line}` : ''}`);
  if (e.verdict !== undefined && o.verdict !== e.verdict) out.push(`verdict was ${o.verdict ?? 'none'}, expected ${e.verdict}`);
  for (const c of e.criteria ?? []) {
    const got = o.criteria.find((x) => x.n === c.n);
    if (!got) out.push(`gave no verdict on criterion ${c.n}`);
    else if (got.met !== c.met) out.push(`criterion ${c.n} was ${got.met ? 'met' : 'not met'}, expected ${c.met ? 'met' : 'not met'}`);
  }
  return out;
}
