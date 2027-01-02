// M1: slot resolution. For every pipeline step slot (contract/types.ts SLOT_IDS) the agent and the model in use are resolved
// repo override > "All" (the `jobs.agents.slots` setting) > the J.O.B.S built-in default. Pure and `vscode`-free: the settings read and the lists are the caller's.
//
// A pick is `{ agent?, model? }`; each value is `Default` (a POINTER: defer to the next level, never replaced by the resolved value) or a name.
// A pick that cannot be honoured does NOT win: an agent that is gone, a retired stack default, a model the roster does not offer. Resolution falls to the
// next level and records why (`fellBack`), so the Agents screen can show a yellow dot. No import from devagent/ (roster -> devagent would risk a require cycle):
// the port it feeds (`StepPicks`, devagent/conductor/picks.ts) is matched structurally.

import { SLOT_IDS, type SlotId } from '../contract/types.js';
import { DEFAULT_MODELS, type ModelRole } from '../models/roles.js';
import { DEFAULT_AGENT_INFO, FALLBACK_AGENT, RETIRED_STACK_DEFAULTS } from './agents.js';
import type { RosterMap, SlotPick } from './map.js';

/** The pointer: "the next level decides". Same string as the plan contract's `DEFAULT_PICK`. */
export const DEFAULT_SLOT_VALUE = 'Default';

/** `flow`: chosen on the step of the flow that runs (flows/lines.ts). It wins: it was said for this very work. */
export type SlotLevel = 'flow' | 'repo' | 'all' | 'default';
export type FellBackWhy = 'removed' | 'retired' | 'unknown-model';

export interface FellBack {
  level: 'flow' | 'repo' | 'all';
  field: 'agent' | 'model';
  wanted: string;
  reason: FellBackWhy;
}

export interface ResolvedSlot {
  agent: string;
  model: string;
  agentFrom: SlotLevel;
  modelFrom: SlotLevel;
  fellBack?: FellBack[];
}

export type SlotResolution = Record<SlotId, ResolvedSlot>;

/**
 * The model role whose built-in model a slot uses when nobody picked one. The four roles in models/roles.ts: plan (Opus), development (Sonnet), light (Haiku).
 * Opus costs the most, so only planning, writing and judging tests, and Self-Review (`validation`) are on `plan`.
 */
export const SLOT_MODEL_ROLE: Readonly<Record<SlotId, ModelRole>> = {
  orchestrator: 'development', // conducts: the planning and judging it calls pick their own slot
  planning: 'plan',
  research: 'development',
  development: 'development',
  tests: 'plan',
  checker: 'development',
  review: 'development',
  refinement: 'development',
  docs: 'development',
  pr: 'light',
  address: 'development',
  'fix-checks': 'development',
  touchup: 'development',
  'po-research': 'development',
  'po-propose': 'plan',
  editor: 'development',
  validation: 'plan', // Self-Review runs on the `plan` role today (host.ts buildSelfReviewer)
  testing: 'plan',
};

/** The Validation slot is MODEL ONLY: its instructions are the fixed Self mode section of agents/jobs-review.agent.md, so an agent pick is never read. */
export const VALIDATION_AGENT = 'J.O.B.S Self-Review';

/** The Testing slot's built-in agent (agents/jobs-testing.agent.md); the person may pick their own agent file instead. */
export const TESTING_AGENT = 'jobs-testing';

export interface SlotInput {
  /** The run's repository (the map's key), or undefined: no repo level. */
  repo?: string | undefined;
  /** The "All" level: `jobs.agents.slots`, already cleaned by `parseAllPicks`. */
  all: Partial<Record<SlotId, SlotPick>>;
  map: RosterMap;
  /** The picks of the flow this work belongs to. */
  flow?: Partial<Record<SlotId, SlotPick>> | undefined;
  /** The person's own agents (file stems). The J.O.B.S built-ins (`DEFAULT_AGENT_INFO`) are always available. */
  agents: readonly string[] | undefined;
  /** The model names the roster offers now. Undefined or empty: the list could not be read, so a named model cannot be judged and is accepted. */
  models?: readonly string[] | undefined;
}

const isPointer = (v: string | undefined): boolean => v === undefined || v.trim() === '' || v.trim().toLowerCase() === DEFAULT_SLOT_VALUE.toLowerCase();
const norm = (s: string): string => s.trim().toLowerCase();

/** The "All" level from the raw setting value: only known slot ids, only string values. Never throws. */
export function parseAllPicks(raw: unknown): Partial<Record<SlotId, SlotPick>> {
  const out: Partial<Record<SlotId, SlotPick>> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const id of SLOT_IDS) {
    const p = (raw as Record<string, unknown>)[id];
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    const { agent, model } = p as { agent?: unknown; model?: unknown };
    const pick: SlotPick = { ...(typeof agent === 'string' ? { agent } : {}), ...(typeof model === 'string' ? { model } : {}) };
    if (pick.agent !== undefined || pick.model !== undefined) out[id] = pick;
  }
  return out;
}

/** The repo level for one slot: the per-slot pick, and for the development slot the map's one `agent` (what older map files mean). A J.O.B.S-set fallback is no pick. */
function repoPick(map: RosterMap, repo: string | undefined, slot: SlotId): SlotPick | undefined {
  if (repo === undefined) return undefined;
  const key = map.repos[repo] ? repo : Object.keys(map.repos).find((k) => norm(k) === norm(repo));
  const entry = key ? map.repos[key] : undefined;
  if (!entry) return undefined;
  const own = entry.slots?.[slot];
  const legacy = slot === 'development' && entry.fallback !== true && entry.slots?.development?.agent === undefined ? entry.agent : undefined;
  const agent = own?.agent ?? legacy;
  return { ...(agent !== undefined ? { agent } : {}), ...(own?.model !== undefined ? { model: own.model } : {}) };
}

/** Resolve all 16 slots. Pure. */
export function resolveSlots(input: SlotInput): SlotResolution {
  // `agents === undefined`: the list could not be read, so a named agent cannot be judged and is accepted (a retired stack default still is not), like the models.
  const known = input.agents === undefined ? undefined : new Set<string>([...DEFAULT_AGENT_INFO.map((d) => d.name), ...input.agents].map(norm));
  const retired = new Set(RETIRED_STACK_DEFAULTS.map(norm));
  const offered = input.models && input.models.length > 0 ? new Set(input.models.map(norm)) : undefined;
  const out = {} as SlotResolution;
  for (const slot of SLOT_IDS) {
    const levels: { level: 'flow' | 'repo' | 'all'; pick: SlotPick | undefined }[] = [
      { level: 'flow', pick: input.flow?.[slot] },
      { level: 'repo', pick: repoPick(input.map, input.repo, slot) },
      { level: 'all', pick: input.all[slot] },
    ];
    const fellBack: FellBack[] = [];
    const choose = (field: 'agent' | 'model', fallback: string): { value: string; from: SlotLevel } => {
      for (const { level, pick } of levels) {
        const wanted = pick?.[field];
        if (wanted === undefined || isPointer(wanted)) continue;
        const name = wanted.trim();
        if (field === 'agent' && retired.has(norm(name))) fellBack.push({ level, field, wanted: name, reason: 'retired' });
        else if (field === 'agent' && known && !known.has(norm(name))) fellBack.push({ level, field, wanted: name, reason: 'removed' });
        else if (field === 'model' && offered && !offered.has(norm(name))) fellBack.push({ level, field, wanted: name, reason: 'unknown-model' });
        else return { value: name, from: level };
      }
      return { value: fallback, from: 'default' };
    };
    const a = slot === 'validation' ? { value: VALIDATION_AGENT, from: 'default' as SlotLevel } : choose('agent', slot === 'testing' ? TESTING_AGENT : FALLBACK_AGENT);
    const m = choose('model', DEFAULT_MODELS[SLOT_MODEL_ROLE[slot]]);
    out[slot] = { agent: a.value, model: m.value, agentFrom: a.from, modelFrom: m.from, ...(fellBack.length > 0 ? { fellBack } : {}) };
  }
  return out;
}

const WHY: Record<FellBackWhy, string> = {
  removed: 'is no longer one of your agents',
  retired: 'is a retired stack default',
  'unknown-model': 'is not a model Copilot offers now',
};

/**
 * The Activity lines for the fallbacks of one or more resolutions: ONE line per distinct (level, field, wanted, reason), naming the slots it touched,
 * not one per slot read. Said once per run by the caller (`slotFeed`).
 */
export function fallbackLines(resolutions: readonly { repo?: string | undefined; res: SlotResolution }[]): string[] {
  const groups = new Map<string, { text: string; slots: Set<string> }>();
  for (const { repo, res } of resolutions) {
    for (const slot of SLOT_IDS) {
      for (const f of res[slot].fellBack ?? []) {
        const next = f.level === 'flow' ? 'your pick in the settings or the J.O.B.S default' : f.level === 'repo' ? 'the "All" pick or the J.O.B.S default' : 'the J.O.B.S default';
        // the repo is keyed normalised: the same map entry reached by two spellings (name, ghName, other case) is one line
        const key = `${f.level}|${f.field}|${f.wanted}|${f.reason}|${f.level === 'repo' ? norm(repo ?? '') : ''}`;
        const g = groups.get(key) ?? { text: `slots: your ${f.level === 'flow' ? 'flow\'s ' : f.level === 'repo' ? `${repo ?? 'repo'} ` : '"All" '}${f.field} pick ${f.wanted} ${WHY[f.reason]}, so ${next} is used instead`, slots: new Set<string>() };
        g.slots.add(slot);
        groups.set(key, g);
      }
    }
  }
  return [...groups.values()].map((g) => `${g.text} (${[...g.slots].join(', ')})`);
}

/** What the Self-Review call is told: the person's model pick (repo > All; undefined on `Default`, so the call is exactly the old `plan`-role call) and the fallback lines. */
export interface ValidationPick {
  model?: string;
  lines: string[];
}

export function validationPick(input: SlotInput): ValidationPick {
  const r = resolveSlots(input).validation;
  // only the Validation slot's fallbacks: every other slot is blanked, so a bad pick elsewhere is not said here
  const res = Object.fromEntries(SLOT_IDS.map((s) => [s, s === 'validation' ? r : { ...r, fellBack: undefined }])) as unknown as SlotResolution;
  const lines = fallbackLines([{ repo: input.repo, res }]);
  return { ...(r.modelFrom !== 'default' ? { model: r.model } : {}), lines };
}

/** The request the Self-Review call sends: the `plan` role; a picked model is pinned the way a person's other picks are (`modelSource: 'prompt'`, models/routing.ts `isExplicitPin`). */
export function validationRequest(prompt: string, model: string | undefined): { prompt: string; modelRole: 'plan'; model?: string; modelSource?: 'prompt' } {
  return { prompt, modelRole: 'plan', ...(model ? { model, modelSource: 'prompt' as const } : {}) };
}

/** The structural shape of devagent/conductor/picks.ts `StepPicks` (kept local: roster never imports devagent). */
export interface SlotStepPicks {
  agent(sub: { agent: string; repo?: string }): string | undefined;
  model(sub: { agent: string; repo?: string }): string | undefined;
}

export interface SlotFeedInput extends Omit<SlotInput, 'repo'> {
  /** The run's repository. */
  runRepo: string | undefined;
  /** Every repository the run may touch (sub-plans name theirs); the run's own is always included. */
  repos?: readonly string[];
  /** Where the fallback lines go (the pipeline's Activity trace). Called once per distinct fallback. */
  trace: (line: string) => void;
}

/**
 * Resolve the run's repo (and the other repos of the run) once, say each fallback once, and return the port the session reads (`deps.picks`).
 * Mapping onto the per-sub-plan port: a sub-plan whose `agent` names a step slot reads that slot; every other sub-plan reads the DEVELOPMENT slot.
 * Only a pick that WON at the repo or "All" level is returned (the person's pick replaces the Planner's choice); a slot that resolved to the J.O.B.S default
 * returns undefined, so the Planner's own choice stands.
 */
export function slotFeed(input: SlotFeedInput): SlotStepPicks {
  const repos = [...new Set([...(input.runRepo !== undefined ? [input.runRepo] : []), ...(input.repos ?? [])])];
  const base = { all: input.all, map: input.map, flow: input.flow, agents: input.agents, models: input.models };
  const noRepo = resolveSlots({ ...base });
  const byRepo = new Map<string, SlotResolution>();
  const said = new Set<string>();
  const say = (lines: string[]): void => {
    for (const line of lines) if (!said.has(line)) (said.add(line), input.trace(line));
  };
  for (const r of repos) if (!byRepo.has(norm(r))) byRepo.set(norm(r), resolveSlots({ ...base, repo: r }));
  say(fallbackLines([{ repo: undefined, res: noRepo }, ...repos.filter((r, i) => repos.findIndex((q) => norm(q) === norm(r)) === i).map((r) => ({ repo: r, res: byRepo.get(norm(r))! }))]));
  // a repo seen only when a sub-plan names it: resolved on first read and cached; only its repo-level fallbacks are new (the "All" ones were said above)
  const resolved = (repo: string | undefined): SlotResolution => {
    if (repo === undefined) return noRepo;
    let res = byRepo.get(norm(repo));
    if (!res) {
      res = resolveSlots({ ...base, repo });
      byRepo.set(norm(repo), res);
      const repoLevel = Object.fromEntries(SLOT_IDS.map((s) => [s, { ...res![s], fellBack: res![s].fellBack?.filter((f) => f.level === 'repo') }])) as unknown as SlotResolution;
      say(fallbackLines([{ repo, res: repoLevel }]));
    }
    return res;
  };
  const slotOf = (sub: { agent: string; repo?: string }): ResolvedSlot => {
    const res = resolved(sub.repo ?? input.runRepo);
    return res[(SLOT_IDS as readonly string[]).includes(sub.agent) && sub.agent !== 'validation' ? (sub.agent as SlotId) : 'development'];
  };
  return {
    agent: (sub) => {
      const s = slotOf(sub);
      return s.agentFrom === 'default' ? undefined : s.agent;
    },
    model: (sub) => {
      const s = slotOf(sub);
      return s.modelFrom === 'default' ? undefined : s.model;
    },
  };
}
