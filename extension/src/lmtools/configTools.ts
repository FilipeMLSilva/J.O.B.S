// The configurator's three new tools (the existing four stay in setupTools.ts). `vscode`-free; the ports come in on `SetupToolDeps.config`.
//   jobs_configCatalog  every setting, the Agents screen state, the probed models, the mode, the docs (configCatalog.ts); read only
//   jobs_agentsAssign   step, repo or All, agent, model: the Agents screen's own message handler (wizard/agentsCore.ts), the same path a click takes
//   jobs_modelsReprobe  the Agents screen's Re-probe models

import { SLOT_IDS, type SlotId } from '../contract/types.js';
import { handleAgentsMessage, type AgentsState } from '../wizard/agentsCore.js';
import { DEV_ROWS, PO_ROWS } from '../wizard/agentsScreen.js';
import { DEFAULT_AGENT_INFO, agentLabel } from '../roster/agents.js';
import { normaliseModels, type CopilotModelProbe } from '../wizard/modelChoices.js';
import { buildCatalog } from './configCatalog.js';
import type { SetupToolDef } from './setupTools.js';

const NOT_AVAILABLE = 'The configurator is not available in this window (its Agents screen ports are not wired).';

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** "Tests", "tests", "po research" or a slot id to a slot id; undefined when it is none. */
export function slotOfStep(step: unknown): SlotId | undefined {
  const t = typeof step === 'string' ? norm(step) : '';
  if (t === '') return undefined;
  const byLabel = [...DEV_ROWS, ...PO_ROWS].find((r) => r.slot && norm(r.label) === t);
  if (byLabel?.slot) return byLabel.slot;
  const byId = SLOT_IDS.find((id) => norm(id) === t);
  if (byId) return byId;
  return t === 'checks' ? 'checker' : t === 'selfreview' ? 'validation' : t === 'proposal' ? 'po-propose' : undefined;
}

const stepNames = (): string => [...DEV_ROWS, ...PO_ROWS].filter((r) => r.slot).map((r) => `${r.label} (${r.slot})`).join(', ');

const isDefault = (v: unknown): boolean => typeof v === 'string' && /^(default|none|reset|j\.?o\.?b\.?s default)$/i.test(v.trim());

/** The pick the person named, matched case-insensitively against what the screen offers; Default for a pointer; undefined (with a reason) otherwise. */
function resolvePick(value: unknown, offered: readonly { id: string; label: string }[], what: string): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (value === undefined || value === null || isDefault(value)) return { ok: true, value: undefined };
  if (typeof value !== 'string' || value.trim() === '') return { ok: false, error: `${what} must be a name or "Default".` };
  const t = norm(value);
  const hit = offered.find((o) => norm(o.id) === t || norm(o.label) === t);
  if (hit) return { ok: true, value: hit.id };
  return { ok: false, error: `${value} is not ${what === 'agent' ? 'an' : 'a'} ${what} the Agents screen offers. It offers: ${offered.map((o) => o.label).join(', ') || '(nothing)'}.` };
}

const states = new WeakMap<object, AgentsState>();
const stateOf = (key: object): AgentsState => {
  let s = states.get(key);
  if (!s) states.set(key, (s = { pending: new Set() }));
  return s;
};

const catalog: SetupToolDef = {
  name: 'jobs_configCatalog',
  async run(input, deps) {
    if (!deps.config) return NOT_AVAILABLE;
    const list = Array.isArray(input.keys) ? input.keys : typeof input.keys === 'string' ? [input.keys] : [];
    return buildCatalog({
      defs: deps.defs,
      store: deps.store,
      config: deps.config,
      query: { ...(typeof input.query === 'string' ? { query: input.query } : {}), keys: list as string[], ...(typeof input.screen === 'string' ? { screen: input.screen } : {}), ...(typeof input.section === 'string' ? { section: input.section } : {}) },
    });
  },
};

const agentsAssign: SetupToolDef = {
  name: 'jobs_agentsAssign',
  confirmation: (input) => {
    const slot = slotOfStep(input.step);
    const repo = typeof input.repo === 'string' && input.repo.trim() !== '' && !/^all/i.test(input.repo.trim()) ? input.repo.trim() : 'all repositories';
    if (!slot) return { title: 'J.O.B.S Agents: refused', message: `The step is one of ${stepNames()}. Nothing will be saved.` };
    const parts = [input.agent !== undefined ? `agent ${typeof input.agent === 'string' ? input.agent : 'Default'}` : '', input.model !== undefined ? `model ${typeof input.model === 'string' ? input.model : 'Default'}` : ''].filter(Boolean);
    return { title: 'J.O.B.S Agents: assign', message: `On the Agents screen, set ${parts.join(' and ') || '(nothing)'} for the ${typeof input.step === 'string' ? input.step : slot} step in ${repo}. "Default" removes the pick.` };
  },
  async run(input, deps) {
    const cfg = deps.config;
    if (!cfg) return NOT_AVAILABLE;
    const slot = slotOfStep(input.step);
    if (!slot) return `Refused: the step is one of ${stepNames()}. Nothing was saved.`;
    if (input.agent === undefined && input.model === undefined) return 'Refused: give an agent, a model, or both. Nothing was saved.';
    const map = cfg.agents.readMap();
    let repo: string | undefined;
    const repoIn = typeof input.repo === 'string' ? input.repo.trim() : '';
    if (repoIn !== '' && !/^all( repositories)?$/i.test(repoIn)) {
      const names = Object.keys(map.repos);
      repo = names.find((n) => n === repoIn) ?? names.find((n) => n.toLowerCase() === repoIn.toLowerCase()) ?? names.find((n) => n.toLowerCase().endsWith(`/${repoIn.toLowerCase()}`));
      if (!repo) return `Refused: ${repoIn} has no roster entry. The repositories are: ${names.join(', ') || '(none)'}. Use "All" for every repository. Nothing was saved.`;
    }
    const picks: { field: 'agent' | 'model'; value: string | undefined }[] = [];
    if (input.agent !== undefined) {
      if (slot === 'validation') return 'Refused: Validation (Self-Review) takes a model only; its instructions are fixed. Nothing was saved.';
      const names = [...DEFAULT_AGENT_INFO.map((d) => d.name), ...cfg.agents.userAgents()];
      const a = resolvePick(input.agent, [...new Set(names)].map((n) => ({ id: n, label: agentLabel(n) })), 'agent');
      if (!a.ok) return `Refused: ${a.error} Nothing was saved.`;
      picks.push({ field: 'agent', value: a.value });
    }
    if (input.model !== undefined) {
      const probe = await cfg.models().catch(() => undefined);
      const list = Array.isArray(probe) ? normaliseModels(probe as Exclude<CopilotModelProbe, 'failed'>) : [];
      const m = resolvePick(input.model, list.map((x) => ({ id: x.id, label: x.name && x.name !== x.id ? x.name : x.id })), 'model');
      if (!m.ok) return `Refused: ${m.error}${list.length === 0 ? ' Copilot lists no models now: call jobsModelsReprobe first.' : ''} Nothing was saved.`;
      picks.push({ field: 'model', value: m.value });
    }
    const state = stateOf(cfg);
    for (const p of picks) {
      const answers = await handleAgentsMessage(cfg.agents, state, { type: 'slot', slot, op: 'set', field: p.field, value: p.value, ...(repo ? { repo } : {}) });
      const refusal = answers.find((a) => a.type === 'reprobe');
      if (refusal && refusal.type === 'reprobe') return `Not saved: ${refusal.text}`;
      if (answers.length === 0) return `Not saved: the Agents screen did not accept the ${p.field} pick.`;
    }
    deps.trace(`[jobs-config] assigned ${slot} in ${repo ?? 'all repositories'}`);
    return `Saved on the Agents screen: ${picks.map((p) => `${p.field} ${p.value ?? 'Default'}`).join(', ')} for ${slot} in ${repo ?? 'all repositories'}.`;
  },
};

const modelsReprobe: SetupToolDef = {
  name: 'jobs_modelsReprobe',
  async run(_input, deps) {
    const cfg = deps.config;
    if (!cfg) return NOT_AVAILABLE;
    const after = await cfg.reprobe();
    deps.trace('[jobs-config] re-probed the Copilot models');
    return after.text;
  },
};

export const CONFIG_TOOLS: readonly SetupToolDef[] = [catalog, agentsAssign, modelsReprobe];
