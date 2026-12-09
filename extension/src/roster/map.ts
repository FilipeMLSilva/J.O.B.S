// The repo -> agent map. Pure and `vscode`-free.
//
// The map is the source of truth for which agent works in which repo. It is chosen by the person in the Agents
// view's per-repo dropdown and is never re-derived silently (drift only PROPOSES a re-map). Before Expose it lives
// in J.O.B.S's own VS Code storage, so no `~/.copilot/jobs` folder exists yet. A map that fails validation is not
// trusted: the caller falls back to an empty one and says so.

import { SLOT_IDS } from '../contract/types.js';
import { agentStem, DEFAULT_AGENT_INFO, JOBS_AGENT_FILES, RETIRED_STACK_DEFAULTS } from './agents.js';

export type AgentSource = 'default' | 'yours';

/** The person's pick for one step slot at one level. Each value is `Default` (a pointer: defer to the next level) or a name. Absent: the same as `Default`. */
export interface SlotPick {
  agent?: string;
  model?: string;
}

export interface MapEntry {
  /** The agent's name: a J.O.B.S default, or the file stem of one of the person's agents in `~/.copilot/agents`. */
  agent: string;
  /** `default` for a J.O.B.S agent, `yours` for one of the person's own (which makes it integrated). */
  source: AgentSource;
  /** The stack signature when it was mapped. A different signature later is drift. */
  signature: string;
  mappedAt: string;
  /** Set by J.O.B.S, not chosen: no agent is compatible with the repo's stack, so J.O.B.S Dev works it. Any pick replaces it. */
  fallback?: true;
  /**
   * This repo's per-slot picks (the repo level of slot resolution, roster/slots.ts). `agent` above is the DEVELOPMENT slot's agent when `slots.development.agent`
   * is not set (what an older map file means). Absent in an older map file: the version stays 1.
   */
  slots?: Record<string, SlotPick>;
}

export interface RosterMap {
  version: 1;
  repos: Record<string, MapEntry>;
}

export const EMPTY_MAP: RosterMap = { version: 1, repos: {} };

export interface ParsedMap {
  map: RosterMap;
  /** Set when the stored text was unusable and an empty map was used instead. */
  warning?: string;
}

/** The slot picks of a stored entry: only known slot ids, only string values; anything else is dropped without a warning (the map is the person's, hand-editable). */
function cleanSlots(v: unknown): Record<string, SlotPick> | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: Record<string, SlotPick> = {};
  for (const id of SLOT_IDS) {
    const p = (v as Record<string, unknown>)[id];
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const { agent, model } = p as { agent?: unknown; model?: unknown };
    const pick: SlotPick = { ...(typeof agent === 'string' && agent.trim() !== '' ? { agent } : {}), ...(typeof model === 'string' && model.trim() !== '' ? { model } : {}) };
    if (pick.agent !== undefined || pick.model !== undefined) out[id] = pick;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function isEntry(v: unknown): v is MapEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.agent === 'string' &&
    e.agent.length > 0 &&
    (e.source === 'default' || e.source === 'yours') &&
    typeof e.signature === 'string' &&
    typeof e.mappedAt === 'string'
  );
}

/** Read stored text. Missing text is an empty map without a warning; broken text is an empty map WITH one. */
export function parseMap(text: string | undefined): ParsedMap {
  if (text === undefined || text.trim() === '') return { map: { version: 1, repos: {} } };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { map: { version: 1, repos: {} }, warning: 'The saved agent map is not valid JSON, so it was ignored. Pick the agents again in the Agents view.' };
  }
  const obj = raw as { version?: unknown; repos?: unknown } | null;
  if (!obj || obj.version !== 1 || !obj.repos || typeof obj.repos !== 'object' || Array.isArray(obj.repos)) {
    return { map: { version: 1, repos: {} }, warning: 'The saved agent map has an unknown shape, so it was ignored. Pick the agents again in the Agents view.' };
  }
  const repos: Record<string, MapEntry> = {};
  const dropped: string[] = [];
  for (const [repo, entry] of Object.entries(obj.repos as Record<string, unknown>)) {
    if (isEntry(entry)) {
      const slots = cleanSlots((entry as { slots?: unknown }).slots);
      repos[repo] = { agent: entry.agent, source: entry.source, signature: entry.signature, mappedAt: entry.mappedAt, ...((entry as { fallback?: unknown }).fallback === true ? { fallback: true as const } : {}), ...(slots ? { slots } : {}) };
    } else dropped.push(repo);
  }
  return {
    map: { version: 1, repos },
    ...(dropped.length > 0 ? { warning: `The saved agent map had ${dropped.length} unusable ${dropped.length === 1 ? 'entry' : 'entries'} (${dropped.join(', ')}); ${dropped.length === 1 ? 'it was' : 'they were'} dropped.` } : {}),
  };
}

export function serializeMap(map: RosterMap): string {
  const repos: Record<string, MapEntry> = {};
  for (const k of Object.keys(map.repos).sort()) repos[k] = map.repos[k]!;
  return JSON.stringify({ version: 1, repos }, null, 2) + '\n';
}

/** The repo's slot picks, carried over when its agent is re-picked (re-picking the agent never erases the other picks). */
const keepSlots = (map: RosterMap, repo: string): { slots?: Record<string, SlotPick> } => (map.repos[repo]?.slots ? { slots: map.repos[repo]!.slots! } : {});

/** Re-picking the repo's agent re-picks the DEVELOPMENT slot's agent too (it would otherwise outrank the new `agent`); its model and the other slots stay. */
const keepSlotsReplacingDevAgent = (map: RosterMap, repo: string): { slots?: Record<string, SlotPick> } => {
  const old = map.repos[repo]?.slots;
  if (!old) return {};
  const slots: Record<string, SlotPick> = { ...old };
  const dev = slots.development;
  if (dev && dev.agent !== undefined) {
    if (dev.model !== undefined) slots.development = { model: dev.model };
    else delete slots.development;
  }
  return Object.keys(slots).length > 0 ? { slots } : {};
};

/** A new map with `repo` pointed at `agent`. The old map is not changed. */
export function setAgent(map: RosterMap, repo: string, agent: string, source: AgentSource, signature: string, now: string): RosterMap {
  return { version: 1, repos: { ...map.repos, [repo]: { agent, source, signature, mappedAt: now, ...keepSlotsReplacingDevAgent(map, repo) } } };
}

/** `repo` falls back to `agent` (J.O.B.S Dev) because no agent is compatible with its stack. Marked, so a pick of the person's replaces it. */
export function setFallback(map: RosterMap, repo: string, agent: string, signature: string, now: string): RosterMap {
  return { version: 1, repos: { ...map.repos, [repo]: { agent, source: 'default', signature, mappedAt: now, fallback: true, ...keepSlots(map, repo) } } };
}

export function clearRepo(map: RosterMap, repo: string): RosterMap {
  const repos = { ...map.repos };
  delete repos[repo];
  return { version: 1, repos };
}

/**
 * J.O.B.S's own agents, never "integrated": J.O.B.S Dev, the retired stack defaults, the shipped `jobs-*` files and the `Default` pick. Decided by name, the way the roster
 * already tells them apart (agents.ts: FALLBACK_AGENT, DEFAULT_AGENT_INFO, RETIRED_STACK_DEFAULTS, JOBS_AGENT_FILES; the pick screen's `isDefaultName`).
 */
export const isShippedAgentName = (name: string): boolean =>
  name === 'Default' || DEFAULT_AGENT_INFO.some((d) => d.name === name) || RETIRED_STACK_DEFAULTS.includes(name) || JOBS_AGENT_FILES.some((f) => agentStem(f) === name) || /^jobs-/.test(name);

/**
 */
export function integratedAgents(map: RosterMap): string[] {
  const out = new Set<string>();
  for (const e of Object.values(map.repos)) {
    if (e.source === 'yours' && e.agent) out.add(e.agent);
    for (const pick of Object.values(e.slots ?? {})) {
      const name = (pick as { agent?: unknown } | undefined)?.agent;
      if (typeof name === 'string' && name && !isShippedAgentName(name)) out.add(name);
    }
  }
  return [...out].sort();
}

/**
 * The agent a repo's roster row names, and whether it is the person's own (same rule as `integratedAgents`): an entry of source `yours` is as it is; otherwise
 * the non-shipped agents picked in the repo's steps (the Agents screen writes them as slot picks, not in `agent`) make the row "yours" and name them (the
 * development step's pick when it is one, else every such agent, sorted); with none, the entry's own `agent` and `source`.
 */
export function rosterRowOf(entry: MapEntry): { agent: string; source: AgentSource } {
  if (entry.source === 'yours' && entry.agent) return { agent: entry.agent, source: 'yours' };
  const own = new Map<string, string>();
  for (const [slot, pick] of Object.entries(entry.slots ?? {})) {
    const name = (pick as { agent?: unknown } | undefined)?.agent;
    if (typeof name === 'string' && name && !isShippedAgentName(name)) own.set(slot, name);
  }
  if (own.size === 0) return { agent: entry.agent, source: entry.source };
  return { agent: own.get('development') ?? [...new Set(own.values())].sort().join(', '), source: 'yours' };
}

/** The repos that share one agent. */
export function reposOf(map: RosterMap, agent: string): string[] {
  return Object.entries(map.repos)
    .filter(([, e]) => e.agent === agent)
    .map(([r]) => r)
    .sort();
}
