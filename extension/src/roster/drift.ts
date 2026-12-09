// drift. When a repo's stack signature no longer matches the one its agent was mapped under (a new framework
// arrived, a lockfile changed), J.O.B.S PROPOSES a re-map. It never re-maps by itself: the map changes only when the
// person accepts a proposal or picks another agent in the dropdown. Pure.

import { agentLabel } from './agents.js';
import { setAgent, type RosterMap } from './map.js';

export interface CurrentStack {
  repo: string;
  /** False when the checkout is not on this machine: nothing can be said about it. */
  exists: boolean;
  signature: string;
  /** The default agent that handles this stack, or `null` for an unhandled stack. */
  agent: string | null;
}

export interface DriftProposal {
  repo: string;
  fromAgent: string;
  /** The default agent for the new stack, or `null`: the stack has none and a definition has to be scaffolded. */
  toAgent: string | null;
  oldSignature: string;
  newSignature: string;
  reason: string;
}

export function proposeRemaps(map: RosterMap, current: readonly CurrentStack[]): DriftProposal[] {
  const out: DriftProposal[] = [];
  for (const c of current) {
    const entry = map.repos[c.repo];
    if (!entry || !c.exists) continue;
    if (entry.signature === c.signature) continue;
    // The same agent still fits the new stack: nothing to re-map, the signature is simply brought up to date on accept.
    if (c.agent !== null && c.agent === entry.agent) continue;
    out.push({
      repo: c.repo,
      fromAgent: entry.agent,
      toAgent: c.agent,
      oldSignature: entry.signature,
      newSignature: c.signature,
      reason:
        c.agent !== null
          ? `${c.repo} changed from ${entry.signature} to ${c.signature}, which ${agentLabel(c.agent)} handles. Re-map it to ${agentLabel(c.agent)}?`
          : `${c.repo} changed from ${entry.signature} to ${c.signature}, which no default agent handles. Add a new definition for it?`,
    });
  }
  return out.sort((a, b) => a.repo.localeCompare(b.repo));
}

/** The person accepted a proposal that has a default agent: re-map the repo. */
export function acceptProposal(map: RosterMap, p: DriftProposal, now: string): RosterMap {
  if (p.toAgent === null) return map;
  return setAgent(map, p.repo, p.toAgent, 'default', p.newSignature, now);
}

/** The person said "keep my agent": remember the new signature so the same drift is not proposed again. */
export function keepAgent(map: RosterMap, p: DriftProposal, now: string): RosterMap {
  const e = map.repos[p.repo];
  if (!e) return map;
  return setAgent(map, p.repo, e.agent, e.source, p.newSignature, now);
}
