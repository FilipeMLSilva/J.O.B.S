// What the Agents screen reads from the check store: ONE amber line per step row (`AgentsInput.checkLines`). `vscode`-free; the host (wizard/agentsPanel.ts) calls it
// asynchronously and keeps the answer. The agent and the model come from pick.ts (the runner's own resolution) and the key from tool.ts `comparisonFor` (-> `keyOfRun`, the
// runner's own key): the screen cannot read under a different key than the run wrote.

import type { SlotId } from '../contract/types.js';
import type { RosterMap } from '../roster/map.js';
import { checkLine } from './compare.js';
import { stepPick } from './pick.js';
import { comparisonFor, type CheckDeps } from './tool.js';
import { CHECKABLE_SLOTS } from './types.js';

export type CheckLines = Partial<Record<SlotId, string>>;

/**
 * The amber line of each checkable step row at the "All repositories" level. A step at parity, better, with no result, no baseline, no agent file, or whose lookup failed has NO entry
 * (the screen draws nothing). Dev mode only: the PO rows have no checks.
 */
export async function checkLinesFor(input: { mode: 'dev' | 'po'; all: unknown; map: RosterMap }, deps: Pick<CheckDeps, 'fixtures' | 'store' | 'agentText'> | undefined): Promise<CheckLines> {
  const out: CheckLines = {};
  if (!deps || input.mode !== 'dev') return out;
  for (const slot of CHECKABLE_SLOTS) {
    const { agent, model } = stepPick(input.all, input.map, slot);
    const line = checkLine(await comparisonFor(deps, agent, slot, model).catch(() => undefined));
    if (line !== undefined) out[slot] = line;
  }
  return out;
}

/** Two sets of lines are the same (the host redraws only when they differ). */
export const sameCheckLines = (a: CheckLines, b: CheckLines): boolean => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());
