// The configuration catalogue. GENERATED from package.json (the SettingDefs the Settings page itself is drawn from) and the live store, never
// hand-written, so it cannot drift from the product. `vscode`-free. The tool `jobs_configCatalog` returns it.
//
// Default answer: one line per `jobs.*` setting (key, screen and section, title, default, current), so EVERY key is in it (a test asserts that), then the
// Agents screen state, the probed Copilot models and the mode, and the shipped docs. With `query`, `keys`, `screen` or `section` the matching settings come
// back in full (the whole description, which for an autonomy switch is the risk text).

import { AGENTS_GROUPS, GROUPS, type SettingDef, type SettingsStore } from '../wizard/settingsModel.js';
import { DEV_ROWS, PO_ROWS } from '../wizard/agentsScreen.js';
import { normaliseModels, type CopilotModelProbe } from '../wizard/modelChoices.js';
import { SLOTS_KEY, type AgentsPorts } from '../wizard/agentsCore.js';
import { isAutonomyKey, isSecretKey, placeOf } from './configRules.js';
import type { RosterMap } from '../roster/map.js';
import type { NoticePorts } from './noticeTools.js';

export interface DocEntry {
  /** File name under media/docs, like SETUP.md. */
  name: string;
  /** Its first heading or line. */
  summary: string;
}

export interface ConfigPorts {
  /** The Agents screen's own ports: the store, the roster map, the person's agents, the mode. */
  agents: AgentsPorts;
  /** The Copilot models now (probes once when nobody has yet); undefined when it cannot be known. */
  models(): Promise<CopilotModelProbe | undefined>;
  /** The Agents screen's Re-probe: probes again, redraws, answers in words. */
  reprobe(): Promise<{ models: CopilotModelProbe; text: string }>;
  /** The shipped docs (media/docs). */
  docs(): readonly DocEntry[];
  /** Check warnings (a repo's checks that do not resolve), where they exist. */
  checkWarnings?(): readonly string[];
  /** The "I notice" scan's ports (roster repositories, their files, the per-repository memory). */
  notice?: NoticePorts;
}

const SECTION_TITLE: Readonly<Record<string, string>> = Object.fromEntries([...GROUPS, ...AGENTS_GROUPS].map((g) => [g.id, g.title]));
const SCREEN_TITLE = { settings: 'Settings', agents: 'Agents', mechanism: 'Mechanism' } as const;

export const sectionTitle = (screen: keyof typeof SCREEN_TITLE, section: string): string => (screen === 'mechanism' ? 'Advanced' : SECTION_TITLE[section] ?? section);

const show = (v: unknown): string => (v === undefined ? '(none)' : typeof v === 'string' ? (v === '' ? '(empty)' : v) : JSON.stringify(v));
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface CatalogRow {
  key: string;
  screen: keyof typeof SCREEN_TITLE;
  section: string;
  title: string;
  description: string;
  default: unknown;
  current: unknown;
  /** Set when a person (not a default) set it. */
  userSet: boolean;
  kind: 'plain' | 'autonomy' | 'secret-held';
}

/** Every `jobs.*` setting of the manifest as a row, with the live value. The test's entry point. */
export function catalogRows(defs: readonly SettingDef[], store: SettingsStore): CatalogRow[] {
  return defs
    .filter((d) => d.key.startsWith('jobs.'))
    .map((d) => {
      const place = placeOf(d.key);
      const st = store.read(d.key);
      return {
        key: d.key,
        screen: place.screen,
        section: sectionTitle(place.screen, place.section),
        title: d.title,
        description: d.description,
        default: d.schema.default,
        current: st.value,
        userSet: st.userSet,
        kind: isSecretKey(d.key) ? 'secret-held' : isAutonomyKey(d.key) ? 'autonomy' : 'plain',
      } satisfies CatalogRow;
    });
}

const rowLine = (r: CatalogRow): string => `${r.key} | ${SCREEN_TITLE[r.screen]} / ${r.section} | ${r.title} | default ${clip(show(r.default), 60)} | now ${clip(show(r.current), 80)}${r.userSet ? ' (set by you)' : ''}${r.kind === 'autonomy' ? ' | AUTONOMY: only on an explicit ask' : ''}`;
const rowFull = (r: CatalogRow): string =>
  [`${r.key}`, `  where: ${SCREEN_TITLE[r.screen]} screen, ${r.section} section`, `  title: ${r.title}`, `  default: ${show(r.default)}`, `  now: ${show(r.current)}${r.userSet ? ' (set by the person)' : ' (the default)'}`, ...(r.kind === 'autonomy' ? ['  autonomy switch: write it only when the person explicitly asks; never suggest it'] : []), `  what it does: ${r.description}`].join('\n');

export interface CatalogQuery {
  query?: string;
  keys?: readonly string[];
  screen?: string;
  section?: string;
}

const slotLine = (label: string, slot: string, all: Record<string, { agent?: string; model?: string }> | undefined, map: RosterMap): string[] => {
  const g = all?.[slot];
  const perRepo = Object.entries(map.repos)
    .filter(([, e]) => e.slots?.[slot])
    .map(([repo, e]) => `${repo}: ${e.slots![slot]!.agent ?? 'Default'} / ${e.slots![slot]!.model ?? 'Default'}`);
  return [`  ${label} (${slot}): all repositories ${g?.agent ?? 'Default'} / ${g?.model ?? 'Default'}${perRepo.length ? `; overrides: ${perRepo.join('; ')}` : ''}`];
};

/** The Agents screen's state as plain lines. */
export function agentsStateLines(ports: AgentsPorts, warnings: readonly string[] = []): string[] {
  const raw = ports.store.read(SLOTS_KEY).value;
  const all = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, { agent?: string; model?: string }>) : undefined;
  const map = ports.readMap();
  const mode = ports.mode();
  const rows = mode === 'po' ? PO_ROWS : DEV_ROWS;
  const repos = Object.keys(map.repos);
  return [
    `Agents screen (mode ${mode}; steps below are this mode's; the other mode's steps are assignable too). Format: step (slot): agent / model.`,
    ...rows.flatMap((r) => (r.slot ? slotLine(r.label, r.slot, all, map) : [])),
    `  repositories with a roster entry: ${repos.length ? repos.join(', ') : '(none)'}`,
    `  the person's own agents: ${ports.userAgents().join(', ') || '(none)'}`,
    ...(warnings.length ? ['  check warnings:', ...warnings.map((w) => `    - ${w}`)] : ['  check warnings: none reported']),
  ];
}

export function modelsLines(probe: CopilotModelProbe | undefined): string[] {
  if (probe === undefined) return ['Copilot models: not probed yet (call jobsModelsReprobe).'];
  if (probe === 'failed' || probe.length === 0) return ["Copilot models: could not be listed. Try jobsModelsReprobe; until then only Default and a model already picked are offered."];
  const list = normaliseModels(probe);
  return [`Copilot models (${list.length}): ${list.map((m) => (m.name && m.name !== m.id ? `${m.name} [${m.id}]` : m.id)).join(', ')}`];
}

export interface CatalogInput {
  defs: readonly SettingDef[];
  store: SettingsStore;
  config: ConfigPorts;
  query?: CatalogQuery;
}

export async function buildCatalog(input: CatalogInput): Promise<string> {
  const rows = catalogRows(input.defs, input.store);
  const q = input.query ?? {};
  const keys = Array.isArray(q.keys) ? q.keys.filter((k): k is string => typeof k === 'string') : [];
  const needle = typeof q.query === 'string' ? q.query.trim().toLowerCase() : '';
  const screen = typeof q.screen === 'string' ? q.screen.trim().toLowerCase() : '';
  const section = typeof q.section === 'string' ? q.section.trim().toLowerCase() : '';
  const filtered = keys.length > 0 || needle !== '' || screen !== '' || section !== '';
  const picked = rows.filter(
    (r) =>
      (keys.length === 0 || keys.includes(r.key)) &&
      (needle === '' || `${r.key} ${r.title} ${r.description}`.toLowerCase().includes(needle)) &&
      (screen === '' || SCREEN_TITLE[r.screen].toLowerCase() === screen) &&
      (section === '' || r.section.toLowerCase() === section),
  );
  const out: string[] = [];
  out.push(`J.O.B.S configuration catalogue: ${rows.length} settings (generated from the installed J.O.B.S and your live values). Write one with jobsSetupApply (the person approves each); never guess a key, read it here.`);
  if (filtered) {
    out.push(`${picked.length} matching:`, '', ...picked.map(rowFull));
    if (picked.length === 0) out.push('(none: widen the query, or call without arguments for the whole list)');
  } else {
    out.push('', 'One line per setting: key | screen / section | title | default | now', ...rows.map(rowLine), '', 'Ask again with query, keys, screen or section to get the full description of some of them.');
  }
  out.push('', ...agentsStateLines(input.config.agents, input.config.checkWarnings?.() ?? []));
  out.push('', ...modelsLines(await input.config.models().catch(() => undefined)));
  out.push(`Mode J.O.B.S opens in: ${input.config.agents.mode()}.`);
  const docs = input.config.docs();
  out.push('', `Shipped docs (media/docs): ${docs.length ? docs.map((d) => `${d.name} (${d.summary})`).join('; ') : '(none found)'}`);
  return out.join('\n');
}
