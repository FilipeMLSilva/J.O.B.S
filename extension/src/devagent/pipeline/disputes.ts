// When Development DISPUTES a Self-Review finding (it answered with evidence and the reviewer still holds the finding), the dispute goes down a FIXED
// chain of resolvers: RLCD first (B6 fills it: it decides only once its `review-dispute` kind clears its data and Wilson gate), then the Planner (B8 fills it: it
// rules against the approved plan), then the person (Needs you). In B5a both model resolvers are stubs that answer "undecided", so a dispute always reaches the person.
// A resolver that says "decided" is respected. The chain order is data (`DISPUTE_ORDER`), not a parameter. `vscode`-free.

import type { SelfReviewFinding } from './selfReview.js';

/** RLCD, then the Planner, then the person. Never reordered. */
export const DISPUTE_ORDER = ['rlcd', 'planner'] as const;
export type DisputeResolverId = (typeof DISPUTE_ORDER)[number];

export interface DisputeCase {
  key: string;
  finding: SelfReviewFinding;
  /** The writer's answer, and the lines it cited (verified by code). */
  answer: string;
  cited: string[];
  criteria: string[];
  plan?: string;
  /** The evidence RLCD and the proposer read, all filled by code: the review round, how many files the call graph links to the finding, a failing test. */
  rounds?: number;
  reach?: number;
  testFails?: boolean;
}

/** `writer`: the writer is right, drop the finding. `reviewer`: the reviewer is right, the finding goes back to Development. `undecided`: pass it on. */
export type DisputeVerdict = { decision: 'writer' | 'reviewer' | 'undecided'; reason?: string };

export interface DisputeResolver {
  id: DisputeResolverId;
  decide(c: DisputeCase): Promise<DisputeVerdict>;
}

/** The empty stub B5a ships for RLCD and the Planner: undecided, always. */
export const stubResolver = (id: DisputeResolverId): DisputeResolver => ({ id, decide: async () => ({ decision: 'undecided' }) });

export type DisputeOutcome =
  | { decision: 'writer' | 'reviewer'; by: DisputeResolverId; reason?: string; tried: DisputeResolverId[] }
  /** No resolver decided: the person breaks the tie (Needs you). */
  | { decision: 'person'; tried: DisputeResolverId[] };

export type DisputeChain = (c: DisputeCase) => Promise<DisputeOutcome>;

/** The chain over the two model ports (each defaults to its stub). A resolver that throws counts as undecided: a dispute is never lost to an error. */
export function createDisputeChain(ports: Partial<Record<DisputeResolverId, DisputeResolver>> = {}): DisputeChain {
  return async (c) => {
    const tried: DisputeResolverId[] = [];
    for (const id of DISPUTE_ORDER) {
      tried.push(id);
      const v = await (ports[id] ?? stubResolver(id)).decide(c).catch((): DisputeVerdict => ({ decision: 'undecided' }));
      if (v.decision === 'writer' || v.decision === 'reviewer') return { decision: v.decision, by: id, ...(v.reason ? { reason: v.reason } : {}), tried };
    }
    return { decision: 'person', tried };
  };
}
