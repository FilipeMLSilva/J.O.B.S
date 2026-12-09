// The ONE place that turns "the picks" into the (agent, model) a step runs with, for the checks. The runner (runnerVscode.ts `targets`, `baselineTargets`) keys its
// store with what this gives, and the Agents screen (screen.ts) reads the store with what this gives: the producer and the judge share one assembly. `agents: undefined`
// means a named agent is not judged against the roster here (its own file decides, in `agentText`), exactly as the pipeline's slot lookup does. `vscode`-free.

import type { SlotId } from '../contract/types.js';
import type { RosterMap } from '../roster/map.js';
import { parseAllPicks, resolveSlots, type SlotResolution } from '../roster/slots.js';

/** `all` is the raw `jobs.agents.slots` value, `map` the roster map, `repo` a repo's own level (absent: All repositories). */
export function resolveForChecks(all: unknown, map: RosterMap, repo?: string): SlotResolution {
  return resolveSlots({ ...(repo ? { repo } : {}), all: parseAllPicks(all), map, agents: undefined });
}

/** The agent and the model one step resolves to at the All level (or a repo's). */
export function stepPick(all: unknown, map: RosterMap, slot: SlotId, repo?: string): { agent: string; model: string } {
  const r = resolveForChecks(all, map, repo)[slot];
  return { agent: r.agent, model: r.model };
}
