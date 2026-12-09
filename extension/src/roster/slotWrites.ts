// The writes behind the Agents screen's per-slot picks. Pure and `vscode`-free. A pick's value is `Default` (a pointer) or a name; choosing `Default`
// REMOVES the field (and an emptied slot, and an emptied `slots` object), so a resolved value is never stored where a pointer belongs.
// The repo level goes through the entry's `slots` object, never `setAgent` (which is the old one-agent dropdown).

import { setFallback, type MapEntry, type RosterMap, type SlotPick } from './map.js';
import { FALLBACK_AGENT } from './agents.js';

export type PickField = 'agent' | 'model';

const isPointer = (v: string | undefined): boolean => v === undefined || v.trim() === '' || v.trim().toLowerCase() === 'default';

/** `picks` (one level's slot -> pick object) with `field` of `slot` set to `value`; a pointer removes it. Unknown keys of the object are kept. */
export function withPick(picks: Record<string, SlotPick>, slot: string, field: PickField, value: string | undefined): Record<string, SlotPick> {
  const out: Record<string, SlotPick> = { ...picks };
  const next: SlotPick = { ...(Object.hasOwn(out, slot) ? out[slot] : {}) };
  if (isPointer(value)) delete next[field];
  else next[field] = value!.trim();
  if (next.agent === undefined && next.model === undefined) delete out[slot];
  else out[slot] = next;
  return out;
}

/** The `jobs.agents.slots` value after an edit; `undefined` when nothing is left (the setting is removed: back to its default). */
export function allSlotsAfter(raw: unknown, slot: string, field: PickField, value: string | undefined): Record<string, SlotPick> | undefined {
  const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, SlotPick>) : {};
  const out = withPick(base, slot, field, value);
  return Object.keys(out).length > 0 ? out : undefined;
}

/** The "All" value with one slot's pick removed whole. */
export function allSlotsWithout(raw: unknown, slot: string): Record<string, SlotPick> | undefined {
  const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Record<string, SlotPick>) } : {};
  delete base[slot];
  return Object.keys(base).length > 0 ? base : undefined;
}

/** The repo's own entry, or undefined: `__proto__`, `constructor` and a repo the map does not hold are never an entry (they would pass a plain `map.repos[repo]`). */
const entryOf = (map: RosterMap, repo: string): MapEntry | undefined => (Object.hasOwn(map.repos, repo) ? map.repos[repo] : undefined);

/**
 * The legacy development agent: an entry with `agent` and no `slots.development.agent` still names the development slot's agent for the resolver (roster/slots.ts repoPick),
 * unless J.O.B.S set it as a fallback. Listed on the Agents screen as a repo override of the Development row.
 */
export function legacyDevAgent(entry: MapEntry | undefined): string | undefined {
  if (!entry || entry.fallback === true || entry.slots?.development?.agent !== undefined) return undefined;
  return entry.agent.trim() !== '' ? entry.agent : undefined;
}

/**
 * The entry with its legacy `agent` cleared. `agent` is a REQUIRED field of a map entry (parseMap drops an entry without it), so it cannot be deleted: the entry is set
 * the way J.O.B.S sets "no pick" (roster/map.ts `setFallback`: the default agent, `fallback: true`), which the resolver does not read as a pick. Signature, mappedAt and slots stay.
 * Writer used: the existing `setFallback`; roster/map.ts is not edited.
 */
export function clearLegacyAgent(map: RosterMap, repo: string): RosterMap {
  const entry = entryOf(map, repo);
  return entry && legacyDevAgent(entry) !== undefined ? neutralise(map, repo, entry) : map;
}

const neutralise = (map: RosterMap, repo: string, entry: MapEntry): RosterMap => setFallback(map, repo, FALLBACK_AGENT, entry.signature, entry.mappedAt);

/**
 * A new map with one repo's slot pick edited. The repo must already be in the map (the map is the Agents view's: a repo is added by choosing its agent).
 * Writing the development slot's AGENT also clears the legacy `agent`, so a later Reset cannot bring the old value back.
 */
export function setRepoPick(map: RosterMap, repo: string, slot: string, field: PickField, value: string | undefined): RosterMap {
  const entry = entryOf(map, repo);
  if (!entry) return map;
  const slots = withPick(entry.slots ?? {}, slot, field, value);
  const { slots: _drop, ...rest } = entry;
  void _drop;
  const next: RosterMap = { version: 1, repos: { ...map.repos, [repo]: { ...rest, ...(Object.keys(slots).length > 0 ? { slots } : {}) } } };
  // the legacy check is on the entry BEFORE the write (after it, `slots.development.agent` is set and the legacy no longer counts)
  return slot === 'development' && field === 'agent' && legacyDevAgent(entry) !== undefined ? neutralise(next, repo, entry) : next;
}

/**
 * A new map with one repo's slot override removed whole (both fields). For the development slot with only the legacy agent, it is the legacy `agent` that is cleared
 * (nothing else).
 */
export function clearRepoPick(map: RosterMap, repo: string, slot: string): RosterMap {
  const entry = entryOf(map, repo);
  if (!entry) return map;
  if (slot === 'development' && legacyDevAgent(entry) !== undefined) return clearLegacyAgent(map, repo);
  if (!entry.slots || !Object.hasOwn(entry.slots, slot)) return map;
  const slots = { ...entry.slots };
  delete slots[slot];
  const { slots: _drop, ...rest } = entry;
  void _drop;
  return { version: 1, repos: { ...map.repos, [repo]: { ...rest, ...(Object.keys(slots).length > 0 ? { slots } : {}) } } };
}
