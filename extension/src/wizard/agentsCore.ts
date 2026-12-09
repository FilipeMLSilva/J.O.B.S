// The host side of the Agents screen, free of `vscode` so a test can drive it with fakes (as settingsCore.ts does for Settings). One message in, the
// answers out. A pick is written to `jobs.agents.slots` ("All repositories") or to the roster map's per-slot picks (one repo); `Default` removes the pick.

import { SLOT_IDS, type SlotId } from '../contract/types.js';
import type { RosterMap } from '../roster/map.js';
import { allSlotsAfter, allSlotsWithout, clearRepoPick, setRepoPick, type PickField } from '../roster/slotWrites.js';
import { normaliseModels, reprobeText, type CopilotModelProbe } from './modelChoices.js';
import { agentsBodyHtml, laneRowHtml, pendingKey, repoAgentFellBack, slotLabel, type AgentsInput, type AgentsMode } from './agentsScreen.js';
import { unregisteredText, writeErrorText, type SettingsStore } from './settingsModel.js';
import type { SettingsExtras } from './settingsHtml.js';

export const SLOTS_KEY = 'jobs.agents.slots';
export const LANE_KEY = 'jobs.pipeline.laneThresholds';

export interface AgentsPorts {
  store: SettingsStore;
  readMap(): RosterMap;
  writeMap(map: RosterMap): Promise<void> | void;
  userAgents(): string[];
  mode(): AgentsMode;
  extras: SettingsExtras;
  /** The amber check lines per step, as the host last computed them (agentChecks/screen.ts `checkLinesFor`; async, so the host keeps the answer here). Absent: none. */
  checkLines?(): Partial<Record<SlotId, string>>;
}

export interface AgentsState {
  /** Rows the person added in a repo and has not picked in yet. */
  pending: Set<string>;
}

export type AgentsAnswer =
  | { type: 'section'; id: 'agents-body'; html: string; saved?: boolean }
  | { type: 'row'; key: string; html: string }
  | { type: 'reprobe'; text: string }
  /** "New agent": the top button sends no `slot` (`Scaffold Agent - <repo>`); a step row sends its slot (`Scaffold Agent - <repo> - <action>`). */
  | { type: 'newAgent'; slot?: SlotId };

/** What "New agent" needs from the window (wizard/agentsPanel.ts supplies the real ones): the routing repos to pick from, and the flow that asks and opens the chat. */
export interface NewAgentDeps {
  /** The configured routing repos (`jobs.routing.repos`), not the roster map: the map only holds repos that already have a saved choice. */
  repos(): readonly string[];
  flow(repos: readonly string[], action?: string): Promise<unknown>;
}

/** The `newAgent` answer: the top button (no slot: `Scaffold Agent - <repo>`) or a step row (`Scaffold Agent - <repo> - <step label>`). */
export async function openNewAgent(slot: SlotId | undefined, deps: NewAgentDeps): Promise<void> {
  await deps.flow(deps.repos(), slot ? slotLabel(slot) : undefined);
}

export function modelsOf(extras: SettingsExtras): { id: string; name: string }[] {
  const p = extras.copilotModels;
  return Array.isArray(p) ? normaliseModels(p).map((m) => ({ id: m.id, name: m.name })) : [];
}

export function modelsNote(extras: SettingsExtras): string {
  const p = extras.copilotModels;
  if (p === undefined) return '';
  return p === 'failed' || p.length === 0 ? "Couldn't list Copilot models, so only Default and a model already picked are offered. Try Re-probe models." : `${p.length} Copilot model${p.length === 1 ? '' : 's'} listed.`;
}

export function inputOf(ports: AgentsPorts, state: AgentsState): AgentsInput {
  const checkLines = ports.checkLines?.();
  return {
    ...(checkLines && Object.keys(checkLines).length > 0 ? { checkLines } : {}),
    mode: ports.mode(),
    all: ports.store.read(SLOTS_KEY).value,
    map: ports.readMap(),
    userAgents: ports.userAgents(),
    models: modelsOf(ports.extras),
    modelsNote: modelsNote(ports.extras),
    pending: state.pending,
    lane: ports.store.read(LANE_KEY).value,
  };
}

const section = (ports: AgentsPorts, state: AgentsState, saved = false): AgentsAnswer => ({ type: 'section', id: 'agents-body', html: agentsBodyHtml(inputOf(ports, state)), ...(saved ? { saved: true } : {}) });

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// One queue per screen: every slot and lane write reads, changes and writes a whole setting (or the map file), so two quick edits would drop one if they overlapped.
const queues = new WeakMap<AgentsState, Promise<unknown>>();
function serial<T>(state: AgentsState, job: () => Promise<T>): Promise<T> {
  const run = (queues.get(state) ?? Promise.resolve()).then(job, job);
  queues.set(state, run.catch(() => undefined));
  return run;
}

export function handleAgentsMessage(ports: AgentsPorts, state: AgentsState, message: unknown): Promise<AgentsAnswer[]> {
  if (isObj(message) && message.type === 'newAgent') return Promise.resolve([{ type: 'newAgent' }]);
  return serial(state, () => handleOne(ports, state, message));
}

async function handleOne(ports: AgentsPorts, state: AgentsState, message: unknown): Promise<AgentsAnswer[]> {
  if (!isObj(message)) return [];
  const msg = message;
  try {
    if (msg.type === 'slot') {
      const slot = typeof msg.slot === 'string' ? msg.slot : '';
      const repo = typeof msg.repo === 'string' && msg.repo !== '' ? msg.repo : undefined;
      if (!(SLOT_IDS as readonly string[]).includes(slot as SlotId)) return [];
      // a step row's "New agent": the chat is for that step (the repo is asked for by the panel)
      if (msg.op === 'newAgent') return [{ type: 'newAgent', slot: slot as SlotId }];
      // the repo comes from the page: only a repo the map holds (`__proto__`, `constructor` and a stranger are not)
      if (repo !== undefined && !Object.hasOwn(ports.readMap().repos, repo)) return [];
      if (msg.op === 'add') {
        if (repo === undefined) return [];
        state.pending.add(pendingKey(repo, slot));
        return [section(ports, state)];
      }
      if (msg.op === 'set' && (msg.field === 'agent' || msg.field === 'model')) {
        const field: PickField = msg.field;
        if (field === 'agent' && slot === 'validation') return []; // Validation is model only: its instructions are the fixed Self mode section
        const value = typeof msg.value === 'string' ? msg.value : undefined;
        if (repo === undefined) {
          const refused = unregisteredText(ports.store, SLOTS_KEY);
          if (refused) return [{ type: 'reprobe', text: refused }, section(ports, state)];
          await ports.store.write(SLOTS_KEY, allSlotsAfter(ports.store.read(SLOTS_KEY).value, slot, field, value));
        } else {
          await ports.writeMap(setRepoPick(ports.readMap(), repo, slot, field, value));
          const after = ports.readMap().repos[repo]?.slots;
          if (after && Object.hasOwn(after, slot)) state.pending.delete(pendingKey(repo, slot));
        }
        return [section(ports, state, true)];
      }
      // "Keep <default agent>" on a repo row whose agent pick is gone: the pick is dropped (the mapping changes), so the dot is gone for good and only a new bad pick brings it back.
      // A click on a row that has no such dot (a stale page) writes nothing.
      if (msg.op === 'keep') {
        if (repo === undefined) return [];
        if (repoAgentFellBack(inputOf(ports, state), repo, slot as SlotId)) {
          await ports.writeMap(setRepoPick(ports.readMap(), repo, slot, 'agent', undefined));
          return [section(ports, state, true)];
        }
        return [section(ports, state)];
      }
      if (msg.op === 'reset') {
        if (repo === undefined) await ports.store.write(SLOTS_KEY, allSlotsWithout(ports.store.read(SLOTS_KEY).value, slot));
        else {
          await ports.writeMap(clearRepoPick(ports.readMap(), repo, slot));
          state.pending.delete(pendingKey(repo, slot));
        }
        return [section(ports, state, true)];
      }
      return [];
    }
    if (msg.type === 'lane') {
      const cur = ports.store.read(LANE_KEY).value;
      let next: Record<string, number> = isObj(cur) ? Object.fromEntries(Object.entries(cur).filter(([, v]) => typeof v === 'number')) as Record<string, number> : {};
      if (msg.op === 'reset') next = {};
      else if (msg.op === 'set' && (msg.field === 'files' || msg.field === 'lines')) {
        const raw = typeof msg.value === 'string' ? msg.value.trim() : '';
        const n = Number(raw);
        if (raw === '') delete next[msg.field];
        else if (Number.isInteger(n) && n >= 1) next[msg.field] = n;
        else return [{ type: 'row', key: LANE_KEY, html: laneRowHtml(inputOf(ports, state)) }];
      } else return [];
      const refused = unregisteredText(ports.store, LANE_KEY);
      if (refused) return [{ type: 'reprobe', text: refused }];
      await ports.store.write(LANE_KEY, Object.keys(next).length > 0 ? next : undefined);
      return [{ type: 'row', key: LANE_KEY, html: laneRowHtml(inputOf(ports, state)) }];
    }
  } catch (err) {
    return [{ type: 'reprobe', text: `Could not save: ${writeErrorText(err, SLOTS_KEY, ports.store.installedVersion)}` }];
  }
  return [];
}

/** "Re-probe models": the same probe the Settings page runs; the model selects are drawn again from the new list. */
export async function handleAgentsReprobe(ports: AgentsPorts, state: AgentsState, probe: () => Promise<CopilotModelProbe>): Promise<AgentsAnswer[]> {
  const before = ports.extras.copilotModels;
  const after = await probe();
  ports.extras.copilotModels = after;
  return [section(ports, state), { type: 'reprobe', text: reprobeText(before, after) }];
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0]!.slice(0, 200);

/** `handleAgentsMessage` that never rejects: a throw (a locked map file, a refused write) becomes a notice with the reason and the section as it really is. */
export async function handleAgentsMessageSafely(ports: AgentsPorts, state: AgentsState, message: unknown): Promise<AgentsAnswer[]> {
  try {
    return await handleAgentsMessage(ports, state, message);
  } catch (err) {
    return [{ type: 'reprobe', text: `Could not complete that: ${reasonOf(err)}. Nothing else was changed.` }, section(ports, state)];
  }
}

/** `handleAgentsReprobe` that never rejects (the probe or a redraw can throw): the notice names the reason. */
export async function handleAgentsReprobeSafely(ports: AgentsPorts, state: AgentsState, probe: () => Promise<CopilotModelProbe>): Promise<AgentsAnswer[]> {
  try {
    return await handleAgentsReprobe(ports, state, probe);
  } catch (err) {
    return [{ type: 'reprobe', text: `Could not ask Copilot which models it offers: ${reasonOf(err)}.` }];
  }
}
