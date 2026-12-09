// The Copilot model list changed (`vscode.lm.onDidChangeChatModels`: a model appeared after a sign-in or an entitlement change,
// or went away). Selection by role is run again at once, so the new list is what the next call and the status read, not the probe from
// up to ten minutes ago and a "was missing a moment ago" memory of up to four. vscode-free.

import { MODEL_ROLES, type ModelRole, type ProbeBook, type RoleProbe } from './roles.js';

export interface ModelRefreshDeps {
  book: Pick<ProbeBook, 'clear' | 'all'>;
  provider: { probeAll(roles?: readonly ModelRole[]): Promise<RoleProbe[]>; forgetDecisions(): void };
  /** Other caches of the old list (the context meter's model cache). */
  clearCaches?: () => void;
  log?: (line: string) => void;
}

const idOf = (p: RoleProbe | undefined): string => p?.resolved?.id ?? 'none';

/** Forgets the old probes, probes every role against the list as it is now, and says which roles now resolve to another model. */
export async function refreshModels(deps: ModelRefreshDeps): Promise<string[]> {
  const before = new Map(deps.book.all().map((p) => [p.role, idOf(p)]));
  deps.book.clear();
  deps.provider.forgetDecisions();
  deps.clearCaches?.();
  const probes = await deps.provider.probeAll(MODEL_ROLES);
  const changes: string[] = [];
  for (const p of probes) {
    const was = before.get(p.role);
    if (was !== undefined && was !== idOf(p)) changes.push(`${p.role} now ${p.resolved ? (p.resolved.name ?? p.resolved.id) : 'has no model'}`);
  }
  if (changes.length > 0) deps.log?.(`[jobs-models] the model list changed: ${changes.join('; ')}`);
  return changes;
}
