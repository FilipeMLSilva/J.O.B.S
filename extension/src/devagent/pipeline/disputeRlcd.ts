// The RLCD resolver for the dispute chain (the `rlcd` port of disputes.ts). RLCD decides FIRST, but only when the sidecar's `review-dispute` kind
// has cleared its data gate and its Wilson-bound gate: until then `rlcd/decide` answers "ask" and this is undecided, so the chain goes on to the Planner, then
// the person. A calibrated model may decide the REVERSIBLE verdicts (Fix now, Disregard); a follow-up story is a Jira write and ALWAYS goes to the person (the
// sidecar already refuses it by its action, and this refuses it again). `vscode`-free.

import { DISPUTE_VERDICTS, VERDICT_LABEL, disputeFeatures, proposeVerdict, type DisputeFeatures } from './disputeProposer.js';
import type { DisputeCase, DisputeResolver, DisputeVerdict } from './disputes.js';
import type { RlcdLabel } from './disputePerson.js';

export const REVIEW_DISPUTE_KIND = 'review-dispute';
/** The action the follow-up story option names: a Jira write, never an internal action, so the sidecar always asks for it. */
export const STORY_ACTION = 'create_story';

export interface RlcdDisputeSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** The typed features as the ledger stores them: short strings only (jobs-rlcd `REVIEW_DISPUTE_FEATURES`). The finding's text is never one. */
export function featureMap(f: DisputeFeatures): Record<string, string> {
  return { severity: f.severity, reach: String(f.reach), test_fails: f.testFails ? 'yes' : 'no', fix_size: f.fixSize, rounds: String(f.rounds), cites_criterion: f.citesCriterion ? 'yes' : 'no', decision_kind: REVIEW_DISPUTE_KIND };
}

/** The request body for a dispute, shared by the decision and the person's label so both describe the same thing. */
export function disputeRequestParts(c: DisputeCase): { features: Record<string, string>; options: { label: string; confidence: number; action?: string }[] } {
  const f = disputeFeatures(c);
  const p = proposeVerdict(f);
  return { features: featureMap(f), options: p.options.map((o) => ({ label: o.label, confidence: o.confidence, ...(o.label === 'follow_up' ? { action: STORY_ACTION } : {}) })) };
}

/** The person's tie-break as an RLCD training row (`rlcd/label`): the same typed features and options the decision used, the person's own choice. Never throws: a label that cannot be written is traced, the run goes on. */
export function createRlcdLabeler(d: { sidecar: RlcdDisputeSidecar; storagePath: string; trace?: (line: string) => void }): (l: RlcdLabel) => Promise<void> {
  return async (l) => {
    try {
      await d.sidecar.request('rlcd/label', { storagePath: d.storagePath, id: l.id, ticketId: l.case.key, kind: REVIEW_DISPUTE_KIND, ...disputeRequestParts(l.case), choice: l.choice, ...(l.why ? { why: l.why } : {}) });
    } catch (err) {
      d.trace?.(`[jobs-devagent] dispute: the RLCD label could not be written (${err instanceof Error ? err.message : String(err)})`);
    }
  };
}

let seq = 0;
export interface RlcdResolverDeps {
  sidecar: RlcdDisputeSidecar;
  storagePath: string;
  /** `jobs.localDecisions.enabled`: false unless the person turned it on. Off: always undecided. */
  enabled: () => boolean;
  trace?: (line: string) => void;
}

export function createRlcdResolver(d: RlcdResolverDeps): DisputeResolver {
  return {
    id: 'rlcd',
    async decide(c: DisputeCase): Promise<DisputeVerdict> {
      if (!d.enabled()) return { decision: 'undecided' };
      const parts = disputeRequestParts(c);
      let r: { verdict?: string; optionIndex?: number; probability?: number } | undefined;
      try {
        r = await d.sidecar.request('rlcd/decide', { storagePath: d.storagePath, id: `dispute:${c.key}:${Date.now().toString(36)}:${(seq += 1)}`, ticketId: c.key, kind: REVIEW_DISPUTE_KIND, ...parts, enabled: true });
      } catch (err) {
        d.trace?.(`[jobs-devagent] dispute: RLCD could not be asked (${err instanceof Error ? err.message : String(err)}); undecided`);
        return { decision: 'undecided' };
      }
      if (r?.verdict !== 'act' || typeof r.optionIndex !== 'number') return { decision: 'undecided' };
      const verdict = DISPUTE_VERDICTS[r.optionIndex - 1];
      const why = (v: string): string => `RLCD (calibrated${typeof r?.probability === 'number' ? `, ${Math.round(r.probability * 100)}% sure` : ''}) chose ${v}`;
      if (verdict === 'fix_now') return { decision: 'reviewer', reason: why(VERDICT_LABEL.fix_now) };
      if (verdict === 'disregard') return { decision: 'writer', reason: why(VERDICT_LABEL.disregard) };
      return { decision: 'undecided' }; // a follow-up story always asks; so does anything unknown
    },
  };
}
