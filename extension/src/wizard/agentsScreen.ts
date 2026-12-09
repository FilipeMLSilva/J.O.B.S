// M2: the Agents screen, a sibling of Settings drawn by the SAME page code (settingsHtml.ts `buildSettingsHtml` / `renderGroups` / `renderIndex` /
// `renderRow`) with its own group list. The ordinary rows are real settings (settingsModel.ts `agentsScreenGroup`); what is drawn here are the VIRTUAL rows:
// one per pipeline step (Agent + Model, backed by `jobs.agents.slots`), the per-repo overrides (backed by the roster map's per-slot picks) and the lane
// thresholds. Pure and `vscode`-free: the host (agentsPanel.ts) reads the settings, the map, the agents and the models, and hands them in as `AgentsInput`.
//
// Row -> slot (the call site is in the handover): Research research, Planning planning, Development development, Validation validation (MODEL ONLY: the Self-Review
// step, host.ts buildSelfReviewer, runs the fixed Self mode section of agents/jobs-review.agent.md, so its agent cell is fixed text), Tests tests, Checks checker,
// Review review, Documentation docs.
// PO mode: Research po-research, Proposal po-propose, Refinement refinement, Editor editor.

import type { SlotId } from '../contract/types.js';
import { SLOT_IDS } from '../contract/types.js';
import { DEFAULT_AGENT_INFO, agentLabel } from '../roster/agents.js';
import type { RosterMap } from '../roster/map.js';
import { legacyDevAgent, setRepoPick } from '../roster/slotWrites.js';
import { parseAllPicks, resolveSlots, VALIDATION_AGENT, type FellBack, type FellBackWhy, type SlotResolution } from '../roster/slots.js';
import { STARTER_THRESHOLDS } from '../devagent/conductor/lane.js';
import { buildSettingsHtml, esc, type SectionSpec, type SettingsExtras } from './settingsHtml.js';
import { AGENTS_GROUPS, agentsScreenGroup, type SettingDef, type SettingsStore } from './settingsModel.js';
import type { UiOptions } from '../ui/theme.js';

export type AgentsMode = 'dev' | 'po';

export interface StepRow {
  label: string;
  /** The slot the row reads and writes; undefined: read-only ("J.O.B.S default"). */
  slot?: SlotId;
  hint?: string;
}

export const DEV_ROWS: readonly StepRow[] = [
  { label: 'Research', slot: 'research' },
  { label: 'Planning', slot: 'planning' },
  { label: 'Development', slot: 'development' },
  { label: 'Tests', slot: 'tests', hint: 'Writes the tests' },
  // The Testing agent proves the criteria on this machine; your own agent file can replace it
  { label: 'Testing', slot: 'testing', hint: 'Proves the criteria: the suites, a local sandbox, safe probes' },
  // the Self-Review slot keeps its historical id `validation`
  { label: 'Self-Review', slot: 'validation' },
  { label: 'Checks', slot: 'checker', hint: 'Judges the criteria, then the checklist' },
  { label: 'Review', slot: 'review', hint: 'Also reviews every run before it pushes' },
  { label: 'Documentation', slot: 'docs' },
];

export const PO_ROWS: readonly StepRow[] = [
  { label: 'Research', slot: 'po-research' },
  { label: 'Proposal', slot: 'po-propose' },
  { label: 'Refinement', slot: 'refinement' },
  { label: 'Editor', slot: 'editor' },
];

const SLOT_LABEL: Record<string, string> = Object.fromEntries([...DEV_ROWS, ...PO_ROWS].filter((r) => r.slot).map((r) => [r.slot!, r.label]));
export const slotLabel = (slot: string): string => SLOT_LABEL[slot] ?? slot;

export interface AgentsInput {
  mode: AgentsMode;
  /** The raw `jobs.agents.slots` value ("All repositories"). */
  all: unknown;
  map: RosterMap;
  /** The person's own agents (file stems). */
  userAgents: readonly string[];
  /** What Copilot lists now (empty: the list could not be read). */
  models: readonly { id: string; name: string }[];
  /** The line beside "Re-probe models". */
  modelsNote?: string;
  /** Rows the person added in a repo and has not picked in yet: `repo` + NUL + `slot`. */
  pending?: ReadonlySet<string>;
  /** The raw `jobs.pipeline.laneThresholds` value. */
  lane: unknown;
  /** The words for where the derived thresholds come from, when known (past runs); absent: the starter values. */
  laneDerived?: { files: number; lines: number; label: string };
  /**
   * M5b: the one amber line of a step row from the agent checks (agentChecks/screen.ts `checkLinesFor`, filled by the host): "Warning: X tests failed, degraded performance"
   * or "Checks not run: ...". A step with no entry (parity, better, no result, no baseline) draws nothing.
   */
  checkLines?: Partial<Record<SlotId, string>>;
}

export const pendingKey = (repo: string, slot: string): string => `${repo}\u0000${slot}`;

/** The name a repo row shows: project/repo, without the host (`git.example.com/ORG/web-app` shows `ORG/web-app`). The full key stays in the tooltip and the data. */
export function repoDisplayName(repo: string): string {
  const parts = repo.split('/').filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : repo;
}

const WHY: Record<FellBackWhy, string> = {
  removed: 'is no longer one of your agents',
  retired: 'is a retired stack default',
  'unknown-model': 'is not a model Copilot offers now',
};
const fellText = (f: FellBack): string => `your ${f.field} pick ${f.wanted} ${WHY[f.reason]}`;

/**
 * R5: the agent pick of this repo for this slot cannot be used now (removed or retired), so the J.O.B.S default works the step and the row shows the dot.
 * Only this case gets "Keep": a model that is not offered is not an agent. `agentsCore` asks the same question before it clears anything, so a stale click never drops a pick that is fine.
 */
export function repoAgentFellBack(input: AgentsInput, repo: string, slot: SlotId): boolean {
  if (slot === 'validation' || !Object.hasOwn(input.map.repos, repo)) return false;
  const res = resolveSlots({ repo, all: parseAllPicks(input.all), map: input.map, agents: input.userAgents, models: input.models.flatMap((m) => [m.id, m.name]) });
  return (res[slot].fellBack ?? []).some((f) => f.level === 'repo' && f.field === 'agent');
}

/** The name "Keep" shows: the agent the step uses once that repo pick is gone (the All pick if there is one, else the J.O.B.S default). */
export function keepAgentLabel(input: AgentsInput, repo: string, slot: SlotId): string {
  const map = setRepoPick(input.map, repo, slot, 'agent', undefined);
  const res = resolveSlots({ repo, all: parseAllPicks(input.all), map, agents: input.userAgents, models: input.models.flatMap((m) => [m.id, m.name]) });
  return agentLabel(res[slot].agent);
}

const isPointer = (v: string | undefined): boolean => v === undefined || v.trim() === '' || v.trim().toLowerCase() === 'default';

interface Opt {
  value: string;
  label: string;
}

function agentOptions(input: AgentsInput): Opt[] {
  const names = [...DEFAULT_AGENT_INFO.map((d) => d.name), ...input.userAgents.filter((a) => !DEFAULT_AGENT_INFO.some((d) => d.name === a))];
  return names.map((n) => ({ value: n, label: agentLabel(n) }));
}

function modelOptions(input: AgentsInput): Opt[] {
  return input.models.map((m) => ({ value: m.id, label: m.name }));
}

function pick(current: string | undefined, options: readonly Opt[], gone: string, attrs: string, aria: string): string {
  const cur = isPointer(current) ? undefined : current!.trim();
  const listed = cur === undefined || options.some((o) => o.value === cur || o.label === cur);
  const all: Opt[] = [{ value: 'Default', label: 'Default' }, ...(listed ? [] : [{ value: cur!, label: `${cur} (${gone})` }]), ...options];
  const items = all.map((o) => `<option value="${esc(o.value)}"${(cur === undefined ? o.value === 'Default' : o.value === cur || o.label === cur) ? ' selected' : ''}>${esc(o.label)}</option>`).join('');
  return `<select class="pg-inp slot-sel" ${attrs} aria-label="${esc(aria)}">${items}</select>`;
}

const dot = (why: string): string => `<span class="pg-dot pg-ty" data-fellback title="${esc(why)}"></span>`;

function selects(input: AgentsInput, slot: string, repo: string | undefined, agent: string | undefined, model: string | undefined): string {
  const base = `data-slot-sel="set" data-slot="${esc(slot)}"${repo !== undefined ? ` data-repo="${esc(repo)}"` : ''}`;
  // Validation is model only: the agent is the fixed Self-Review instructions, shown as text, not a select
  if (slot === 'validation') return `<span class="pg-hint slot-fixed" data-fixed-agent title="Its instructions are fixed; you pick the model">${esc(VALIDATION_AGENT)}</span>` + pick(model, modelOptions(input), 'not listed by Copilot now', `${base} data-field="model"`, 'Model');
  return pick(agent, agentOptions(input), 'not one of your agents now', `${base} data-field="agent"`, 'Agent') + pick(model, modelOptions(input), 'not listed by Copilot now', `${base} data-field="model"`, 'Model');
}

/** One "All repositories" step row. */
function stepRow(input: AgentsInput, row: StepRow, res: SlotResolution): string {
  const text = esc(`${row.label} ${row.slot ?? ''} agent model`.toLowerCase());
  if (!row.slot) {
    return `<div class="set setting" data-key="jobs.agents.step.${esc(row.label.toLowerCase())}" data-text="${text}" data-kind="static" data-changed="0"><div class="tx"><div class="nm">${esc(row.label)}</div><div class="hp">${esc(row.hint ?? '')}</div></div><div class="ct w"><span class="pg-hint">J.O.B.S default</span></div></div>`;
  }
  const slots = parseAllPicks(input.all);
  const mine = slots[row.slot];
  const fell = (res[row.slot].fellBack ?? []).filter((f) => f.level === 'all');
  const set = mine !== undefined;
  const warn = fell.length > 0 ? `<span class="agt-warn" role="status">Warning: ${esc(fell.map(fellText).join('; '))}, so the J.O.B.S default is used</span>` : '';
  const checked = input.checkLines?.[row.slot];
  const checkWarn = checked ? `<span class="agt-warn" role="status" data-check-line>${esc(checked)}</span>` : '';
  const hint = [row.hint ? esc(row.hint) : '', warn, checkWarn].filter(Boolean).join(' ');
  const reset = set ? `<button type="button" class="pg-rst" data-slot-act="reset" data-slot="${esc(row.slot)}" title="Back to the J.O.B.S default">Reset</button>` : '';
  // No per-row New agent link (the head has the button); Reset sits in a fixed-width cell so the selects line up under the Agent / Model headings
  return `<div class="set setting" data-key="jobs.agents.slots.${esc(row.slot)}" data-text="${text}" data-kind="slot" data-changed="${set ? '1' : '0'}"><div class="tx"><div class="nm">${fell.length > 0 ? dot(fell.map(fellText).join('; ')) : ''}${esc(row.label)}${set ? '<span class="pg-pill pg-tb">Changed</span>' : ''}</div>${hint ? `<div class="hp">${hint}</div>` : ''}</div><div class="ct w">${selects(input, row.slot, undefined, mine?.agent, mine?.model)}<span class="agt-act">${reset}</span></div></div>`;
}

/** The Agent / Model headings above the step rows, in the same cells as the selects. */
const columnsHead = (): string =>
  '<div class="set agt-cols" data-cols aria-hidden="true"><div class="tx"></div><div class="ct w"><span class="agt-col">Agent</span><span class="agt-col">Model</span><span class="agt-act"></span></div></div>';

/** One override row inside a repo's group. */
function overrideRow(input: AgentsInput, repo: string, slot: string, res: SlotResolution, agent: string | undefined, model: string | undefined, legacy = false): string {
  const fell = (res[slot as SlotId]?.fellBack ?? []).filter((f) => f.level === 'repo');
  // R5 (TODO-2.5.0 decision "Keep J.O.B.S Dev"): a link-style control like Reset; it drops the unusable agent pick, which is what clears the dot
  const keepName = repoAgentFellBack(input, repo, slot as SlotId) ? keepAgentLabel(input, repo, slot as SlotId) : undefined;
  const keep = keepName !== undefined ? `<button type="button" class="pg-rst" data-slot-act="keep" data-slot="${esc(slot)}" data-repo="${esc(repo)}" title="Stop asking for the missing agent: ${esc(keepName)} works this step for ${esc(repo)}">Keep ${esc(keepName)}</button>` : '';
  const text = esc(`${repo} ${slotLabel(slot)} ${slot}`.toLowerCase());
  return `<div class="set setting agt-ovr" data-key="jobs.agents.repo.${esc(repo)}.${esc(slot)}" data-text="${text}" data-kind="override" data-changed="1"><div class="tx"><div class="nm">${fell.length > 0 ? dot(fell.map(fellText).join('; ')) : ''}${esc(slotLabel(slot))}</div>${legacy ? '<div class="hp" data-legacy-agent>An older setting: the one agent of this repo. Reset clears it.</div>' : ''}</div><div class="ct w">${selects(input, slot, repo, agent, model)}<button type="button" class="pg-rst" data-slot-act="reset" data-slot="${esc(slot)}" data-repo="${esc(repo)}" title="${legacy ? 'Clear the older agent setting' : 'Back to All repos'}">Reset</button>${keep}</div></div>`;
}

const addSelect = (repo: string, rows: readonly StepRow[], taken: ReadonlySet<string>): string => {
  const opts = rows.filter((r) => r.slot && !taken.has(r.slot)).map((r) => `<option value="${esc(r.slot!)}">${esc(r.label)}</option>`).join('');
  return opts ? `<select class="pg-inp slot-sel" data-slot-sel="add" data-repo="${esc(repo)}" aria-label="Override a step for ${esc(repo)}"><option value="">Override a step…</option>${opts}</select>` : '';
};

function overridesHtml(input: AgentsInput): string {
  const repos = Object.keys(input.map.repos).sort();
  const rows = input.mode === 'po' ? PO_ROWS : DEV_ROWS;
  const all = parseAllPicks(input.all);
  const agents = input.userAgents;
  const models = input.models.flatMap((m) => [m.id, m.name]);
  let withOwn = 0;
  const blocks = repos.map((repo) => {
    const entry = input.map.repos[repo]!;
    const own = new Set(Object.keys(entry.slots ?? {}));
    const legacy = legacyDevAgent(entry); // the older one-agent setting: the Development row's repo override
    if (legacy !== undefined) own.add('development');
    for (const p of input.pending ?? []) {
      const [r, s] = p.split('\u0000');
      if (r === repo && s) own.add(s);
    }
    const order = [...SLOT_IDS].filter((s) => own.has(s));
    const add = addSelect(repo, rows, own);
    const text = esc(repo.toLowerCase());
    const name = `<span class="mono" title="${esc(repo)}">${esc(repoDisplayName(repo))}</span>`;
    if (order.length === 0) return `<div class="set setting agt-repo" data-key="jobs.agents.repo.${esc(repo)}" data-text="${text}" data-kind="repo" data-changed="0"><div class="tx"><div class="nm">${name}</div></div><div class="ct w"><span class="pg-hint">uses All repos</span>${add}</div></div>`;
    withOwn++;
    const res = resolveSlots({ repo, all, map: input.map, agents, models });
    const fellAny = order.some((s) => (res[s].fellBack ?? []).some((f) => f.level === 'repo'));
    const inner = order.map((s) => overrideRow(input, repo, s, res, entry.slots?.[s]?.agent ?? (s === 'development' ? legacy : undefined), entry.slots?.[s]?.model, s === 'development' && legacy !== undefined)).join('');
    return `<details class="pg-adv tgroup" data-repo="${esc(repo)}" data-text="${text}"><summary><span class="pg-caret" aria-hidden="true">›</span><div class="tx"><div class="nm">${fellAny ? dot('A pick of this repo cannot be used now; the next level is used instead') : ''}${name}</div></div><span class="pg-hint">${order.length} override${order.length === 1 ? '' : 's'}</span></summary>${inner}<div class="set"><div class="ct">${add}</div></div></details>`;
  });
  const lead = repos.length === 0 ? 'No repository is mapped yet: pick agents per repo in the setup scan.' : `${withOwn} repo${withOwn === 1 ? ' has' : 's have'} its own pick. A repo override beats All repos, which beats the J.O.B.S default.`;
  return `<div class="pg-hr" role="separator"></div><div class="set setting" data-key="jobs.agents.overrides" data-text="per repo overrides" data-kind="overrides" data-changed="0"><div class="tx"><div class="nm">Per repo overrides</div><div class="hp">${esc(lead)}</div></div></div>${blocks.join('')}`;
}

/** The inner HTML of `#agents-body`: the step rows and the per-repo overrides. The host re-sends it after an edit. */
export function agentsBodyHtml(input: AgentsInput): string {
  const rows = input.mode === 'po' ? PO_ROWS : DEV_ROWS;
  const res = resolveSlots({ all: parseAllPicks(input.all), map: input.map, agents: input.userAgents, models: input.models.flatMap((m) => [m.id, m.name]) });
  const mode = input.mode === 'po' ? 'Showing PO steps. Switch to Dev mode to see Dev steps.' : 'Showing Dev steps. Switch to PO mode to see PO steps.';
  return `<p class="pg-hint" style="padding: 0 10px 4px" data-mode-hint>${mode}</p>${columnsHead()}${rows.map((r) => stepRow(input, r, res)).join('')}${overridesHtml(input)}`;
}

function laneRow(input: AgentsInput): string {
  const raw = input.lane && typeof input.lane === 'object' && !Array.isArray(input.lane) ? (input.lane as { files?: unknown; lines?: unknown }) : {};
  const files = typeof raw.files === 'number' ? raw.files : undefined;
  const lines = typeof raw.lines === 'number' ? raw.lines : undefined;
  const set = files !== undefined || lines !== undefined;
  const d = input.laneDerived ?? { ...STARTER_THRESHOLDS, label: 'starter values until there are 10 past runs' };
  const now = `${files ?? d.files} files${files !== undefined ? ' (yours)' : ''}, ${lines ?? d.lines} lines${lines !== undefined ? ' (yours)' : ''}`;
  const num = (k: 'files' | 'lines', v: number | undefined, ph: number): string => `<input type="number" min="1" step="1" class="pg-inp mono" data-lane="${k}" aria-label="Lane threshold: ${k}" placeholder="${ph}" value="${v ?? ''}" style="width: 84px" /><span class="pg-hint">${k}</span>`;
  return `<div class="set setting" data-key="jobs.pipeline.laneThresholds" data-text="lane thresholds files lines direct planned" data-kind="lane" data-changed="${set ? '1' : '0'}"><div class="tx"><div class="nm">Lane thresholds${set ? '<span class="pg-pill pg-tb">Override</span>' : ''}</div><div class="hp">A Direct run becomes Planned past these. Now ${esc(now)}; empty means derived (${esc(d.label)}).</div></div><div class="ct">${num('files', files, d.files)}${num('lines', lines, d.lines)}${set ? '<button type="button" class="pg-rst" data-lane-reset title="Back to derived">Reset</button>' : ''}</div></div>`;
}

/** The row `{type:'row'}` replaces after a lane edit. */
export const laneRowHtml = laneRow;

const CSS = [
  '.set[data-kind="slot"] .ct.w, .set[data-kind="override"] .ct.w, .agt-cols .ct.w { flex: 0 1 460px; }',
  '.set[data-kind="slot"] .ct.w select, .set[data-kind="override"] .ct.w select, .agt-cols .agt-col, .slot-fixed { flex: 1 1 0; min-width: 0; }',
  '.agt-cols { padding-top: 2px; padding-bottom: 0; }',
  '.agt-col { font-size: 11px; color: var(--lbl); padding: 0 10px; text-transform: uppercase; letter-spacing: 0.04em; }',
  '.agt-act { flex: 0 0 44px; display: flex; justify-content: flex-end; }',
  '.slot-fixed { padding: 5px 10px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
  '.agt-warn { color: var(--amber); }',
  '.agt-repo { gap: 32px; }',
  '.agt-repo .tx .nm, .tgroup > summary .nm { flex-wrap: nowrap; }',
  '.tgroup > summary .nm { display: flex; gap: 8px; align-items: center; min-width: 0; }',
  '.agt-repo .tx .mono, .tgroup > summary .mono { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }',
  '.agt-repo .ct { margin-left: auto; gap: 12px; }',
  '.agt-repo .ct .pg-hint { white-space: nowrap; }',
  '.tgroup > summary { gap: 12px; }',
  '.tgroup .pg-caret { display: inline-block; font-size: 22px; line-height: 1; width: 18px; text-align: center; color: var(--fg); transition: transform 0.12s; }',
].join(' ');

/** The defs the screen hands the page: the real settings it takes, in its groups. The virtual keys (`jobs.agents.slots`, the lane thresholds) are drawn by hand. */
export function agentsScreenDefs(all: readonly SettingDef[]): SettingDef[] {
  const retitle: Record<string, string> = { 'jobs.localDecisions.enabled': 'Let a learned rule decide (Advanced)', 'jobs.review.rounds': 'Review rounds before push' };
  const out: SettingDef[] = [];
  for (const d of all) {
    const group = agentsScreenGroup(d.key);
    if (group === undefined || d.key === 'jobs.agents.slots' || d.key === 'jobs.pipeline.laneThresholds') continue;
    out.push({ ...d, group, ...(retitle[d.key] ? { title: retitle[d.key]! } : {}) });
  }
  return out;
}

/** The head of the Agents section: the two buttons and the models line. */
function headHtml(input: AgentsInput): string {
  return `<button type="button" class="pg-btn pg-ghost" style="margin-left: auto" data-new-agent title="Opens a Scaffold Agent chat">New agent</button><button type="button" class="pg-btn pg-ghost" data-reprobe title="Asks Copilot which models this account has">Re-probe models</button><div class="pg-hint" style="flex: 1 1 100%" role="status" data-reprobe-result>${esc(input.modelsNote ?? '')}</div>`;
}

export function agentsSections(input: AgentsInput): Record<string, SectionSpec> {
  const rows = input.mode === 'po' ? PO_ROWS : DEV_ROWS;
  return {
    agents: { head: headHtml(input), body: `<div id="agents-body">${agentsBodyHtml(input)}</div>`, count: rows.length },
    orch: { body: laneRow(input), count: 1 },
  };
}

function changedCount(input: AgentsInput): number {
  const mine = Object.keys(parseAllPicks(input.all)).length;
  const repos = Object.values(input.map.repos).reduce((n, e) => n + Object.keys(e.slots ?? {}).length + (legacyDevAgent(e) !== undefined && e.slots?.development === undefined ? 1 : 0), 0);
  const lane = input.lane && typeof input.lane === 'object' && Object.keys(input.lane as object).length > 0 ? 1 : 0;
  return mine + repos + lane;
}

export function buildAgentsHtml(allDefs: readonly SettingDef[], store: SettingsStore, ui: UiOptions | undefined, extras: SettingsExtras | undefined, input: AgentsInput): string {
  return buildSettingsHtml(agentsScreenDefs(allDefs), store, ui, { exposed: false }, extras, {
    groups: AGENTS_GROUPS,
    title: 'J.O.B.S Agents',
    crumb: 'Agents',
    placeholder: 'Search agents and pipeline',
    sections: agentsSections(input),
    css: CSS,
    changed: changedCount(input),
  });
}
