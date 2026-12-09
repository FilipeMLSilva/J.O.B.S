// From candidates to what the panel may show. Candidates (the rules' findings and the model's raw ones) are shaped, masked, put through
// source precedence, and then EVERY citation is verified by code. Only what survives is returned; what does not is counted and logged as `unsupported` (or
// `stale`), never shown as fact. No `vscode` import.

import { maskSecrets } from '../../record/masking.js';
import { applyPrecedence } from './precedence.js';
import type { Facts } from './sourceKit.js';
import { place, readsLikeInstruction } from './researchSection.js';
import { shapeFinding, type RawEdgeVerdict } from './synthesis.js';
import { structureProblem, verifyFinding, type VerifyEnv } from './verifier.js';
import { FINDING_KINDS, type Citation, type EdgeVerdict, type Finding, type RawFinding, type Severity } from './types.js';

export interface FinalizeInput {
  rule: readonly Finding[];
  raw: readonly RawFinding[];
  facts: Pick<Facts, 'superseded'>;
  venv: VerifyEnv;
  /** Test seam (mutation checks): a verifier that is broken on purpose. Never set in production. */
  verify?: typeof verifyFinding;
}

export interface FinalizeResult {
  findings: Finding[];
  unsupported: number;
  stale: number;
  /** Plain reasons for the run log (masked). Never shown as findings. */
  reasons: string[];
}

const RANK: Record<Severity, number> = { blocker: 0, 'should-fix': 1, note: 2 };

const maskCitation = (c: Citation): Citation => {
  switch (c.kind) {
    case 'code':
      return { ...c, quote: maskSecrets(c.quote) };
    case 'commit':
    case 'ticket':
    case 'page':
      return c.quote === undefined ? c : { ...c, quote: maskSecrets(c.quote) };
    case 'po-text':
      return { ...c, quote: maskSecrets(c.quote) };
    case 'absence':
      return c;
  }
};

/** Everything a finding carries is masked: a secret never reaches the panel, whatever the model copied. */
export function maskFinding(f: Finding): Finding {
  return { ...f, title: maskSecrets(f.title), meaning: maskSecrets(f.meaning), evidence: f.evidence.map(maskCitation), ...(f.fix ? { fix: { ...f.fix, text: maskSecrets(f.fix.text) } } : {}) };
}

/** What a finding is ABOUT, so the same thing said twice (by the rules and the model, or twice by the model) is one finding. */
function subjectKey(f: Finding): string {
  const where = f.evidence
    .filter((c) => c.kind !== 'po-text')
    .map((c) => (c.kind === 'code' ? `code:${c.path}` : c.kind === 'commit' ? `commit:${c.sha.slice(0, 7)}` : c.kind === 'ticket' ? `ticket:${c.key}` : c.kind === 'page' ? `page:${c.id}` : `absence:${c.term.toLowerCase()}`))
    .sort();
  const po = f.evidence.filter((c) => c.kind === 'po-text').map((c) => (c.kind === 'po-text' ? c.quote.toLowerCase().replace(/\s+/g, ' ').slice(0, 40) : ''));
  return `${f.kind}|${[...new Set(where)].join(',')}|${po.join(',')}`;
}

export async function finalizeFindings(input: FinalizeInput): Promise<FinalizeResult> {
  const reasons: string[] = [];
  let unsupported = 0;
  const candidates: Finding[] = [...input.rule];
  for (const raw of input.raw) {
    const s = shapeFinding(raw);
    if (!s.finding) {
      unsupported++;
      reasons.push(maskSecrets(`dropped: ${s.problem ?? 'unreadable'}`));
      continue;
    }
    candidates.push(s.finding);
  }
  const masked = candidates.map(maskFinding);
  const prec = applyPrecedence(masked, input.facts);
  for (const s of prec.stale) reasons.push(`stale: ${s.finding.kind} "${s.finding.title.slice(0, 60)}" ${s.why}`);
  const kept: Finding[] = [];
  const seen = new Set<string>();
  for (const f of prec.kept) {
    const v = await (input.verify ?? verifyFinding)(f, input.venv);
    if (!v.ok) {
      unsupported++;
      reasons.push(maskSecrets(`unsupported: ${f.kind} "${f.title.slice(0, 60)}": ${v.why}`));
      continue;
    }
    const key = subjectKey(f);
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(f);
  }
  kept.sort((a, b) => RANK[a.severity] - RANK[b.severity] || FINDING_KINDS.indexOf(a.kind) - FINDING_KINDS.indexOf(b.kind) || a.title.localeCompare(b.title));
  return { findings: kept, unsupported, stale: prec.stale.length, reasons: reasons.slice(0, 40) };
}

/**
 * research's verdict on every edge case of the ticket. A "settled" verdict stands only when its evidence names a real source (not only the ticket's
 * own words) and every citation checks out; anything else, or an edge case the model said nothing about, is "inconclusive". Plain `why`; one place to look.
 */
export async function verifyEdgeVerdicts(edgeCases: readonly string[], raw: readonly RawEdgeVerdict[], venv: VerifyEnv, verify: typeof verifyFinding = verifyFinding): Promise<EdgeVerdict[]> {
  const out: EdgeVerdict[] = [];
  for (const [i, text] of edgeCases.entries()) {
    const v = raw.find((r) => r.n === i + 1);
    const why = v?.why && !readsLikeInstruction(v.why) ? v.why : '';
    if (v?.state === 'settled') {
      const probe = { kind: 'missing-edge-case' as const, evidence: v.evidence };
      // the ticket's own words never settle an edge case: a real source is needed whatever checker runs
      const checked = structureProblem(probe) ? { ok: false as const } : await verify(probe, venv).catch(() => ({ ok: false as const }));
      const at = v.evidence.map(place).find(Boolean);
      if (checked.ok) {
        out.push({ n: i + 1, text, state: 'settled', why: why || 'The sources decide what happens in this case.', ...(at ? { place: at } : {}) });
        continue;
      }
    }
    out.push({ n: i + 1, text, state: 'inconclusive', why: v?.state === 'inconclusive' && why ? why : 'The sources research read do not decide it: a developer looks at it.' });
  }
  return out;
}
