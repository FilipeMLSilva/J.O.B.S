// Capabilities -> tools. `toolsFor(capabilities)` returns EXACTLY the catalogue tools whose capability is granted, plus `jobs_submit` (every session
// can finish). Deterministic: sorted by tool name, no duplicates. An unknown capability is refused (it throws), never ignored: a typo in a plan must not become
// "no tools" or, worse, "all tools". A tool whose entry is 'ungranted' is never returned. The runner's session loop (runner/session.ts) offers ONLY this list and
// refuses any call outside it; B8's conductor builds the grant from the approved plan.

import { CATALOGUE, type CatalogueEntry } from './catalogue.js';
import { CAPABILITIES, isCapability, type Capability } from './types.js';

export class UnknownCapabilityError extends Error {
  constructor(readonly capability: string) {
    super(`"${capability}" is not a capability J.O.B.S has (the closed list: ${CAPABILITIES.join(', ')}), so no tools were resolved.`);
    this.name = 'UnknownCapabilityError';
  }
}

/** The capabilities, validated: each must be on the closed list. Returns the unique set, sorted. */
export function checkCapabilities(capabilities: readonly string[]): Capability[] {
  for (const c of capabilities) if (!isCapability(c)) throw new UnknownCapabilityError(String(c));
  return [...new Set(capabilities as readonly Capability[])].sort();
}

export function toolsFor(capabilities: readonly string[], catalogue: readonly CatalogueEntry[] = CATALOGUE): CatalogueEntry[] {
  const granted = new Set<string>([...checkCapabilities(capabilities), 'submit']);
  return catalogue.filter((e) => e.kind === 'tool' && granted.has(e.capability)).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** The names of those tools. */
export function toolNamesFor(capabilities: readonly string[], catalogue: readonly CatalogueEntry[] = CATALOGUE): string[] {
  return toolsFor(capabilities, catalogue).map((e) => e.id);
}
