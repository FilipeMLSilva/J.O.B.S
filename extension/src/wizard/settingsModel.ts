// C12 (the design notes): every `jobs.*` setting on one page. This file is the
// `vscode`-free core: it reads the extension's own `contributes.configuration`
// (so a setting added to package.json appears with no other change), groups the
// settings in plain language by key prefix, validates an edit, and applies it
// through a small store port (the real one is `workspace.getConfiguration`
// at Global scope; tests use a fake).

import { checkFilter } from '../itsm/filter.js';
import { parseQuery } from '../viewers/filter.js';
import { AWS_PROFILES_SETTING, validateAwsProfiles } from '../aws/profiles.js';

export interface SettingSchema {
  type?: string | string[];
  default?: unknown;
  title?: string;
  /** Position within its group on the settings page (lower first). */
  order?: number;
  description?: string;
  markdownDescription?: string;
  enum?: unknown[];
  enumDescriptions?: string[];
  minimum?: number;
  maximum?: number;
  items?: SettingSchema;
  properties?: Record<string, SettingSchema>;
  required?: string[];
  /** VS Code's `editPresentation`: `multilineText` is a text edited in a box of several lines (the ITSM Routing Rules). */
  editPresentation?: string;
}

export type EditorKind = 'boolean' | 'number' | 'string' | 'enum' | 'json' | 'lines';

export interface SettingDef {
  key: string;
  schema: SettingSchema;
  editor: EditorKind;
  /** The plain title shown as the label; the raw key stays small beneath it. */
  title: string;
  description: string;
  /** A `GroupId` on the Settings page; the Agents screen has its own ids. */
  group: string;
}

// The Settings page has eight sections plus Cockpit (the board of design-2.4/redesign: Connections, Jira board, Confluence, PO mode, Checks per repo,
// Budget, AWS, Notifications, Cockpit). The page is still generated from package.json: a setting is placed by its key (`groupFor`). The keys of `models`,
// `pipeline` and `advanced` (and any unknown key) are not on this page: the Agents screen takes its own (`agentsScreenGroup`), every other one is drawn in
// Mechanism > Advanced (`mechanismAdvancedDefs`), so a setting added later still appears on exactly one screen with no other change.
export const GROUPS = [
  { id: 'connections', title: 'Connections', blurb: 'GitHub, Jira, Confluence, ServiceNow and the connector.' },
  { id: 'board', title: 'Jira board', blurb: 'Which board J.O.B.S shows, and which issue types it leaves out.' },
  // Confluence is its own section, like the Jira board: where the documentation lives, the sign-in type, and whether J.O.B.S may write.
  { id: 'confluence', title: 'Confluence', blurb: 'Where J.O.B.S reads your documentation, and whether it may write.' },
  // PO mode has its own section (projects, the lifecycle marks, the stale line).
  { id: 'po', title: 'PO mode', blurb: 'Which projects PO mode tracks, and how it marks the refinement stage of a ticket.' },
  { id: 'checks', title: 'Checks per repo', blurb: 'The lint and test commands the Checks step runs in each repo.' },
  { id: 'budget', title: 'Budget', blurb: 'Copilot credits and requests.' },
  // The AWS CLI J.O.B.S may read AWS with (read only): on or off, the profile, the region.
  { id: 'aws', title: 'AWS', blurb: 'Whether chats may use AWS through your AWS CLI, with which profile and region. Reads for every chat; changes for J.O.B.S Dev only, Planner-checked.' },
  { id: 'notifications', title: 'Notifications', blurb: 'Toasts by tone. The tray always collects everything.' },
  // The cockpit's own switches (what it hides, where it opens, whether it opens by itself).
  { id: 'cockpit', title: 'Cockpit', blurb: 'What the cockpit hides, where it opens, and whether it opens by itself.' },
] as const;

/** Where `groupFor` puts a key that is not on the Settings page: the groups the Settings page dropped in 2.5.1 M3. */
export type OffPageGroupId = 'models' | 'pipeline' | 'advanced';
export type GroupId = (typeof GROUPS)[number]['id'] | OffPageGroupId;

export interface GroupSpec {
  id: string;
  title: string;
  blurb: string;
}

// The Agents screen is a sibling of Settings, drawn by the same page code with its own groups. 'pipeline' keeps its id because the renderer draws the
// warm autonomy card for it. The keys it takes are NOT on the Settings page (every declared `jobs.*` key is on exactly one of the two).
export const AGENTS_GROUPS: readonly GroupSpec[] = [
  { id: 'agents', title: 'Agents', blurb: 'Who does each step, on which model. J.O.B.S default unless you pick yours.' },
  { id: 'orch', title: 'Pipeline', blurb: 'How a ticket is split and reviewed before it pushes.' },
  { id: 'pipeline', title: 'Autonomy', blurb: 'What may run without asking.' },
  { id: 'git', title: 'Git & pull requests', blurb: 'Commit messages, branches, pull request titles and worktrees.' },
  { id: 'chats', title: 'Chats & code', blurb: 'Where jobs run, and who writes the code.' },
];

const AGENTS_KEY_GROUP: Readonly<Record<string, string>> = {
  'jobs.agents.slots': 'agents',
  'jobs.pipeline.directLane': 'orch',
  'jobs.pipeline.agentsAtOnce': 'orch',
  'jobs.review.rounds': 'orch',
  'jobs.pipeline.laneThresholds': 'orch',
  'jobs.automations.enabled': 'orch',
  'jobs.adhoc.autoConfirmTicket': 'pipeline',
  'jobs.jira.autoTransitions': 'pipeline',
  'jobs.localDecisions.enabled': 'pipeline',
  // Ruling 10: with the Autonomous mode card (drawn after it, outside #autonomy so "Turn all off" and the count do not sweep it).
  'jobs.dev.allowPushAndPrWithoutAsking': 'pipeline',
  'jobs.git.commitMessage': 'git',
  'jobs.git.branchPattern': 'git',
  'jobs.git.prTitle': 'git',
  'jobs.git.protectedBranches': 'git',
  'jobs.pipeline.worktreeRoot': 'git',
  'jobs.pipeline.cleanupWorktrees': 'git',
  'jobs.dispatch.inChat': 'chats',
  'jobs.handoff.chatMode': 'chats',
  'jobs.chat.switchTarget': 'chats',
  'jobs.dev.codeWrittenBy': 'chats',
  'jobs.routing.repos': 'chats',
  'jobs.backlog.refineTypes': 'chats',
};

/** The Agents screen group a setting belongs to, or undefined when it stays on the Settings page. */
export function agentsScreenGroup(key: string): string | undefined {
  return key.startsWith('jobs.autonomous.skip.') ? 'pipeline' : AGENTS_KEY_GROUP[key];
}

/** Whole keys first (after `jobs.`), then the first path segment. */
const KEY_RULES: readonly [GroupId, RegExp][] = [
  // The cockpit section (the two ignore lists and the two opening switches).
  ['cockpit', /^(prs\.ignore|tickets\.ignore|cockpit\.(openOnStartup|openIn))$/],
  ['advanced', /^(jira\.transitions|budget\.rates)$/],
  // The Notifications section is the toast policy of design/2.2; how often the inbox polls and how long the history is kept are tuning.
  ['advanced', /^(inbox\.(focusedMinutes|unfocusedMinutes)|notify\.(historyMax|historyDays))$/],
  ['pipeline', /^(jira\.autoTransitions|chat\.switchTarget)$/],
  ['models', /^chat\.model$/],
  // the board, Board only, and the issue types it hides are their own section.
  ['board', /^jira\.(boardId|boardOnly|hide\..+)$/],
  // the Confluence address, sign-in type, spaces and the write switch are their own section.
  ['confluence', /^confluence\./],
  // The PO mode section.
  ['po', /^po\./],
  ['connections', /^jira\./],
];

const SEGMENT_RULES: readonly [GroupId, RegExp][] = [
  ['connections', /^(github|gh|atlassian|confluence|servicenow|itsm|mcp|copilot|repo|connections?)$/i],
  ['models', /^models$/i],
  ['checks', /^checks$/i],
  ['budget', /^(budget|context|statusBar)$/i],
  ['aws', /^aws$/i],
  ['notifications', /^(notify|inbox)$/i],
  ['pipeline', /^(dev|git|pipeline|agent\w*|coding\w*|chat|handoff|dispatch|autonomous|localDecisions?|decisions?|routing|adhoc|backlog|modes?|po)$/i],
];

export function groupFor(key: string): GroupId {
  const rest = key.replace(/^jobs\./, '');
  for (const [id, re] of KEY_RULES) if (re.test(rest)) return id;
  const segment = rest.split('.')[0] ?? '';
  for (const [id, re] of SEGMENT_RULES) if (re.test(segment)) return id;
  return 'advanced';
}

const SETTINGS_PAGE_GROUPS: ReadonlySet<string> = new Set(GROUPS.map((g) => g.id));

/** Which screen draws a key: Agents (`agentsScreenGroup`), the Settings page (a key whose group is one of `GROUPS`), or Mechanism > Advanced (everything else). */
export function screenOf(key: string): 'agents' | 'settings' | 'mechanism' {
  if (agentsScreenGroup(key) !== undefined) return 'agents';
  return SETTINGS_PAGE_GROUPS.has(groupFor(key)) ? 'settings' : 'mechanism';
}

/** The board's keys of Mechanism > Advanced, in the board's order; the four role models sit right before `summaryMaxChars` (ruling 3). */
export const MECHANISM_ADVANCED_KEYS: readonly string[] = [
  'jobs.expose.enabled',
  'jobs.expose.path',
  'jobs.expose.live',
  'jobs.budget.rates',
  'jobs.jira.transitions',
  'jobs.models.summarize',
  'jobs.models.light',
  'jobs.models.development',
  'jobs.models.plan',
  'jobs.models.summaryMaxChars',
  'jobs.notify.historyMax',
  'jobs.notify.historyDays',
  'jobs.inbox.focusedMinutes',
  'jobs.inbox.unfocusedMinutes',
  'jobs.learn.enabled',
];

/** The defs Mechanism > Advanced draws: the board keys in board order, then every other key no other screen takes (package order). All in the `advanced` group. */
export function mechanismAdvancedDefs(all: readonly SettingDef[]): SettingDef[] {
  const mine = all.filter((d) => screenOf(d.key) === 'mechanism').map((d) => ({ ...d, group: 'advanced' }));
  const rank = (k: string): number => {
    const i = MECHANISM_ADVANCED_KEYS.indexOf(k);
    return i < 0 ? MECHANISM_ADVANCED_KEYS.length : i;
  };
  return mine.map((d, i) => ({ d, i })).sort((x, y) => rank(x.d.key) - rank(y.d.key) || x.i - y.i).map((x) => x.d);
}

type Configuration = { properties?: Record<string, SettingSchema> } | { properties?: Record<string, SettingSchema> }[] | undefined;

/** Every property of `contributes.configuration` (an object or an array of objects) whose key starts `jobs.`. */
export function readSchemas(configuration: Configuration): Record<string, SettingSchema> {
  const blocks = Array.isArray(configuration) ? configuration : configuration ? [configuration] : [];
  const out: Record<string, SettingSchema> = {};
  for (const block of blocks) {
    for (const [key, schema] of Object.entries(block.properties ?? {})) if (key.startsWith('jobs.')) out[key] = schema;
  }
  return out;
}

/** Markdown out of a description: code ticks, links and bold become plain words. */
export function plainDescription(schema: SettingSchema): string {
  const raw = schema.description ?? schema.markdownDescription ?? '';
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function editorFor(schema: SettingSchema): EditorKind {
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return 'enum';
  // A nullable type (`["number", "null"]`, null = automatic) is edited as its non-null type.
  const t = Array.isArray(schema.type) && schema.type.filter((x) => x !== 'null').length === 1 ? schema.type.find((x) => x !== 'null') : schema.type;
  // A list of plain strings is edited one per line; a list of objects stays JSON.
  if (t === 'array' && schema.items?.type === 'string') return 'lines';
  if (t === 'boolean') return 'boolean';
  if (t === 'number' || t === 'integer') return 'number';
  if (t === 'string') return 'string';
  return 'json';
}

/** A plain title: the explicit `title` when it is not just the key, else words made from the key. */
export function titleFor(key: string, schema: SettingSchema): string {
  const explicit = schema.title?.trim();
  if (explicit && explicit !== key && !explicit.startsWith('jobs.')) return explicit;
  const words = key
    .replace(/^jobs\./, '')
    .split('.')
    .flatMap((seg) => seg.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_-]+/))
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  const text = words.join(' ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function buildDefs(configuration: Configuration): SettingDef[] {
  const defs = Object.entries(readSchemas(configuration)).map(([key, schema]) => ({
    key,
    schema,
    editor: editorFor(schema),
    title: titleFor(key, schema),
    description: plainDescription(schema),
    group: groupFor(key),
  }));
  // Stable: by `order` when given (lower first), the package.json order otherwise.
  return defs
    .map((d, i) => ({ d, i }))
    .sort((a, b) => (a.d.schema.order ?? Number.MAX_SAFE_INTEGER) - (b.d.schema.order ?? Number.MAX_SAFE_INTEGER) || a.i - b.i)
    .map((x) => x.d);
}

// --- validation ---------------------------------------------------------------

export type Parsed = { ok: true; value: unknown } | { ok: false; error: string };

function typeName(v: unknown): string {
  return v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
}

/** A small JSON-schema subset: type, enum, minimum/maximum, required, properties, items. */
export function checkSchema(value: unknown, schema: SettingSchema, at = 'value'): string | undefined {
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) {
    return `${at} must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}`;
  }
  const types = schema.type === undefined ? [] : Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.length > 0) {
    const actual = typeName(value);
    const fits = types.some((t) => t === actual || (t === 'integer' && actual === 'number' && Number.isInteger(value)));
    if (!fits) return `${at} must be ${types.join(' or ')}, not ${actual}`;
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) return `${at} must be at least ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${at} must be at most ${schema.maximum}`;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const e = checkSchema(value[i], schema.items, `${at}[${i}]`);
      if (e) return e;
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const r of schema.required ?? []) if (!(r in obj)) return `${at} needs "${r}"`;
    for (const [k, sub] of Object.entries(schema.properties ?? {})) {
      if (k in obj) {
        const e = checkSchema(obj[k], sub, `${at}.${k}`);
        if (e) return e;
      }
    }
  }
  return undefined;
}

/** Turn what the person typed (or ticked) into the value to store, or say why not. */
export function parseInput(def: SettingDef, raw: unknown): Parsed {
  switch (def.editor) {
    case 'boolean':
      return typeof raw === 'boolean' ? { ok: true, value: raw } : { ok: false, error: 'Choose on or off.' };
    case 'number': {
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
      if (!Number.isFinite(n)) return { ok: false, error: 'Enter a number.' };
      const e = checkSchema(n, { ...def.schema, type: def.schema.type === 'integer' ? 'integer' : 'number' }, 'The number');
      return e ? { ok: false, error: `${e}.` } : { ok: true, value: n };
    }
    case 'enum': {
      const match = (def.schema.enum ?? []).find((e) => String(e) === String(raw));
      return match === undefined ? { ok: false, error: 'Choose one of the listed options.' } : { ok: true, value: match };
    }
    case 'string': {
      if (typeof raw !== 'string') return { ok: false, error: 'Enter text.' };
      // The ITSM filter is an encoded query ANDed with the base scope; one that could widen it (a leading OR, ^NQ) is refused here, with the reason.
      if (def.key === 'jobs.itsm.filter') {
        const c = checkFilter(raw);
        if (!c.ok) return { ok: false, error: c.error };
      }
      return { ok: true, value: raw };
    }
    case 'lines': {
      if (typeof raw !== 'string') return { ok: false, error: 'Enter one entry per line.' };
      const list = raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const e = checkSchema(list, def.schema);
      if (e) return { ok: false, error: `${e}.` };
      // The ignore lists are filter queries: refuse one that does not parse, so a typo cannot silently hide nothing (or look like it works).
      if (def.key === 'jobs.prs.ignore' || def.key === 'jobs.tickets.ignore') {
        const bad = list.map((p, i) => ({ p, i, r: parseQuery(p) })).find((x) => !x.r.ok);
        if (bad && !bad.r.ok) return { ok: false, error: `Line ${bad.i + 1} is not a valid filter: ${bad.r.error}` };
      }
      return { ok: true, value: list };
    }
    case 'json': {
      if (typeof raw !== 'string') return { ok: false, error: 'Enter JSON.' };
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        return { ok: false, error: `Not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
      }
      const e = checkSchema(parsed, def.schema);
      if (e) return { ok: false, error: `${e}.` };
      // The AWS environments: each a profile, an optional region and prod, nothing else (checkSchema does not read additionalProperties).
      if (def.key === AWS_PROFILES_SETTING) {
        const bad = validateAwsProfiles(parsed);
        if (bad) return { ok: false, error: bad };
      }
      return { ok: true, value: parsed };
    }
  }
}

// --- the store port and the edit flow ----------------------------------------------

export interface SettingState {
  /** What is in effect now. */
  value: unknown;
  /** True when the Global (user) scope holds an explicit value. */
  userSet: boolean;
  /** True when a workspace or folder value overrides what the page edits. */
  overridden: boolean;
}

export interface SettingsStore {
  read(key: string): SettingState;
  /** Writes at Global scope. `undefined` removes the user value (back to the default). */
  write(key: string, value: unknown): Promise<void>;
  /** False when VS Code does not know the setting: the installed J.O.B.S's manifest lacks it (a live build ahead of the install). Absent: known. */
  registered?(key: string): boolean;
  /** The version of the installed J.O.B.S, for the message when a setting is not registered. */
  readonly installedVersion?: string | undefined;
}

/** VS Code's own words when a write names a setting no installed extension contributes. */
export const NOT_REGISTERED_ERROR = /is not a registered configuration/i;

/** The plain cause when this build knows a setting the installed J.O.B.S does not (live mode ahead of the install): VS Code refuses the write. */
export function notRegisteredText(key: string, installedVersion?: string): string {
  return `This J.O.B.S build knows ${key}, but the installed J.O.B.S${installedVersion ? ` (${installedVersion})` : ''} does not yet: run J.O.B.S: Rebuild from exposed source, install it, and reload, then set it again.`;
}

/** The setting's write would be refused because VS Code does not know it: the message, else undefined. */
export function unregisteredText(store: SettingsStore, key: string): string | undefined {
  return store.registered?.(key) === false ? notRegisteredText(key, store.installedVersion) : undefined;
}

/** A failed write in plain words: the not-registered cause when it is that, else the error's own text. */
export function writeErrorText(err: unknown, key: string, installedVersion?: string): string {
  const message = err instanceof Error ? err.message : String(err);
  return NOT_REGISTERED_ERROR.test(message) ? notRegisteredText(key, installedVersion) : message;
}

export type EditRequest = { op: 'set'; key: string; raw: unknown } | { op: 'reset'; key: string };

export type EditOutcome = { ok: true; key: string } | { ok: false; key: string; error: string };

export async function applyEdit(defs: readonly SettingDef[], store: SettingsStore, req: EditRequest): Promise<EditOutcome> {
  const def = defs.find((d) => d.key === req.key);
  if (!def) return { ok: false, key: req.key, error: 'Unknown setting.' };
  const unknown = unregisteredText(store, def.key);
  if (unknown) return { ok: false, key: def.key, error: unknown };
  try {
    if (req.op === 'reset') {
      await store.write(def.key, undefined);
      return { ok: true, key: def.key };
    }
    const parsed = parseInput(def, req.raw);
    if (!parsed.ok) return { ok: false, key: def.key, error: parsed.error };
    await store.write(def.key, parsed.value);
    return { ok: true, key: def.key };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, key: def.key, error: NOT_REGISTERED_ERROR.test(message) ? notRegisteredText(def.key, store.installedVersion) : `Could not save: ${message}` };
  }
}
