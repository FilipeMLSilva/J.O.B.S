// The deterministic cost-benefit proposer for a disputed review finding. Before `review-dispute` is calibrated (jobs-rlcd) this proposes the
// verdict from the SAME typed features RLCD learns from; the person confirms it (the needs-you card preselects it). It is a rule, never a model output, and
// it is never a training label: only the person's answer is. `vscode`-free.

import type { DisputeCase } from './disputes.js';

/** The verdicts, in the option order of the RLCD ledger row (jobs-rlcd `REVIEW_DISPUTE_VERDICTS`). */
export const DISPUTE_VERDICTS = ['fix_now', 'follow_up', 'disregard'] as const;
export type DisputeVerdictId = (typeof DISPUTE_VERDICTS)[number];

export const VERDICT_LABEL: Record<DisputeVerdictId, string> = { fix_now: 'Fix now', follow_up: 'Follow-up story', disregard: 'Disregard' };

/** The typed features of a dispute (jobs-rlcd `REVIEW_DISPUTE_FEATURES`): severity, evidence (reach, a failing test), fix size, rounds spent, a cited criterion. */
export interface DisputeFeatures {
  severity: 'blocking' | 'minor';
  /** How many files the call graph links to the finding. */
  reach: number;
  testFails: boolean;
  fixSize: 'small' | 'large';
  rounds: number;
  citesCriterion: boolean;
}

/** A fix of more than this many lines (the reviewer's own suggested fix, as text) is a large one. */
export const LARGE_FIX_LINES = 6;
/** This many rounds or more is "many rounds spent". */
export const MANY_ROUNDS = 3;

const CITES = /\b(acceptance criteri(?:on|a)|criteri(?:on|a)\s*#?\d+|\bAC\s?-?\d+)\b/i;

/** Reads the features from the case, by code. A finding that quotes one of the ticket's criteria word for word also cites it. */
export function disputeFeatures(c: DisputeCase): DisputeFeatures {
  const text = `${c.finding.problem}\n${c.finding.fix}`;
  const quoted = c.criteria.some((k) => k.trim().length >= 12 && text.toLowerCase().includes(k.trim().toLowerCase()));
  const lines = c.finding.fix.split(/\r?\n/).filter((l) => l.trim()).length;
  return {
    severity: c.finding.severity,
    reach: Math.max(0, Math.floor(c.reach ?? 0)),
    testFails: c.testFails === true,
    fixSize: lines > LARGE_FIX_LINES ? 'large' : 'small',
    rounds: Math.max(1, Math.floor(c.rounds ?? 1)),
    citesCriterion: CITES.test(c.finding.problem) || quoted,
  };
}

export interface Proposal {
  verdict: DisputeVerdictId;
  reason: string;
  /** Every verdict scored (RLCD wants a confidence on each option), the proposal highest. A stated rule, not a probability of being right. */
  options: { label: DisputeVerdictId; confidence: number }[];
}

/** The rule, in order: the first that applies. */
export function proposeVerdict(f: DisputeFeatures): Proposal {
  const pick = (verdict: DisputeVerdictId, reason: string): Proposal => ({ verdict, reason, options: DISPUTE_VERDICTS.map((label) => ({ label, confidence: label === verdict ? 0.7 : 0.15 })) });
  if (f.severity === 'blocking' && (f.testFails || f.citesCriterion)) return pick('fix_now', f.testFails ? 'a blocking finding with a failing test' : 'a blocking finding that cites an acceptance criterion');
  if (f.severity === 'minor' && f.fixSize === 'large' && f.rounds >= MANY_ROUNDS) return pick('follow_up', `a minor finding with a large fix, after ${f.rounds} rounds: real, not worth blocking`);
  if (f.reach === 0 && !f.testFails && !f.citesCriterion) return pick('disregard', 'no evidence: no call-graph reach, no failing test, no criterion cited');
  if (f.severity === 'blocking') return pick('fix_now', 'a blocking finding with call-graph evidence');
  if (f.testFails || f.citesCriterion) return pick('follow_up', 'a minor finding with a failing test or a cited criterion: real, but it does not block');
  return pick('disregard', 'a minor finding with only call-graph reach');
}
