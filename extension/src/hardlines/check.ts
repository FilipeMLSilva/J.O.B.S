// Enforce / Warn for the RULES of the hardlines registry (registry.ts). `hardlines.check(id, where)` is called by an enforcement site at the moment its
// rule fired and is about to refuse; it answers 'refuse' (the default, and always for a floor item) or 'warn' (the person put the rule id in `jobs.rules.warn`).
// A warned rule is never silent: it writes ONE amber trace line where it fired and is counted (`warnCounts`). The site then lets the action through.
// The setting is read per call (the person changes it live), through `configureHardlines`; unset, nothing is warned. A floor id or an unknown id in the setting is
// ignored, with an amber line saying so (once per id). `vscode`-free; the editor wires the setting in hardlines/vscodeSetting.ts.

import { isFloorId, isRuleId, isStructuralId } from './registry.js';

export type HardlineDecision = 'refuse' | 'warn';

export interface HardlineSource {
  /** The value of `jobs.rules.warn` (anything: it is validated here). */
  warn(): unknown;
  /** Trace line sink; default `console.log`. */
  trace?: (line: string) => void;
}

let source: HardlineSource = { warn: () => [] };
const counts = new Map<string, number>();
const noted = new Set<string>();

const AMBER = '[jobs-hardline] AMBER';

function emit(line: string): void {
  try {
    (source.trace ?? ((l: string) => console.log(l)))(line);
  } catch {
    // a trace sink never stops a check
  }
}

/** Points the registry at the setting. Called once at activation (vscodeSetting.ts); tests call it with fakes. */
export function configureHardlines(s: HardlineSource): void {
  source = s;
  noted.clear();
}

/** Back to the defaults: nothing warned, counters at zero (tests). */
export function resetHardlines(): void {
  source = { warn: () => [] };
  counts.clear();
  noted.clear();
}

/** The rule ids the person switched to Warn. Anything that is not a rule id is ignored; a floor id gets an amber line (once) saying it cannot be warned. */
export function warnedRules(): ReadonlySet<string> {
  let raw: unknown;
  try {
    raw = source.warn();
  } catch {
    raw = [];
  }
  const out = new Set<string>();
  if (!Array.isArray(raw)) return out;
  for (const v of raw) {
    if (typeof v !== 'string') continue;
    const id = v.trim();
    if (isRuleId(id)) out.add(id);
    else if (!noted.has(id)) {
      noted.add(id);
      emit(isFloorId(id) || isStructuralId(id) ? `${AMBER} ${id} is ${isFloorId(id) ? 'on the floor' : 'structural'} and is ALWAYS enforced: it was left in jobs.rules.warn and is ignored.` : `${AMBER} "${id.slice(0, 60)}" in jobs.rules.warn is not a hardline id and is ignored.`);
    }
  }
  return out;
}

function check(id: string, where = ''): HardlineDecision {
  if (!isRuleId(id)) {
    if (isStructuralId(id)) warnedRules(); // a structural id left in jobs.rules.warn: say so on an amber line (once), here where it matters
    return 'refuse'; // a floor or structural id, or one the registry does not know: always enforced
  }
  if (!warnedRules().has(id)) return 'refuse';
  counts.set(id, (counts.get(id) ?? 0) + 1);
  emit(`${AMBER} ${id} would refuse here but is set to Warn (jobs.rules.warn): the action goes ahead${where ? `. ${where.replace(/\s+/g, ' ').slice(0, 300)}` : ''}`);
  return 'warn';
}

/** How many times each rule fired while warned, since the window opened. */
export function warnCounts(): ReadonlyMap<string, number> {
  return new Map(counts);
}

/** Reports the setting once at activation: a floor id left in it is said so right away. */
export function reportHardlineSetting(): void {
  warnedRules();
}

export const hardlines = { check, warnedRules, warnCounts, configure: configureHardlines, reset: resetHardlines, report: reportHardlineSetting };
