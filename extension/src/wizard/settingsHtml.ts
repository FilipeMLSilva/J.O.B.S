// C12, redrawn in the settings page's HTML, from the Settings design (design/2.1/canvas/v21-Settings-{dark,light}-{wide,narrow}.dc.html) in the
// cockpit's own tokens (ui/chrome.ts). Rendered on the server side (the page already holds every row when it opens, so a test can read it) and edited in
// place: the page posts `{type:'edit', ...}` and the host answers with a fresh row. It is still GENERATED from package.json: every `jobs.*` setting is a row,
// placed in one of seven sections by its key. No borders: fill separates, colour is for state only (a rejected edit uses `.fail`). `vscode`-free.

import { LOCAL_BUILD_MARKER } from '../expose/core.js';
import { composeMarker } from '../expose/liveBinary.js';
import { AUTONOMY_SWITCHES, skipSettingKey } from '../autonomy/perGate.js';
import { documentShell, styleBlock, type UiOptions } from '../ui/theme.js';
import { PAGE_CSS, PAGE_SCRIPT, pageTopBar } from '../ui/chrome.js';
import { GROUPS, screenOf, type GroupSpec, type SettingDef, type SettingState, type SettingsStore } from './settingsModel.js';
import { IGNORE_SUGGESTIONS } from '../queue/states.js';
import type { CopilotModelInfo } from './ports.js';
import { findModel, MODELS_FALLBACK_HINT, normaliseModels, type CopilotModelProbe } from './modelChoices.js';

/** The select's value for "Other…": the page shows the name box instead of saving. */
const MODEL_OTHER = '__other__';

/** What the page can show beyond the settings themselves: how many loaded items an ignore list would hide right now. */
export interface SettingsExtras {
  /** What the probe found (modelChoices.ts): the Copilot models for the four model rows, or 'failed'. Absent: not probed, the common list shows. */
  copilotModels?: CopilotModelProbe;
  /** The ITSM filter's Test and saved-filter list (absent: the buttons answer that ServiceNow is not available here). */
  itsm?: ItsmFilterExtras;
  ignorePreview?: (list: 'prs' | 'tickets', patterns: string[]) => { count: number; total: number; errors: { pattern: string; error: string }[]; notes?: string[] } | undefined;
  /** The ITSM types of the cockpit's last read, offered to `jobs.itsm.hiddenClasses`. */
  itsmTypes?: readonly { name: string; count: number }[];
  /** Switches that may not be turned on here, with why (Validation's autonomy before an agentic E2E suite): drawn off and disabled. */
  locks?: Readonly<Record<string, string>>;
}

/** The types of the last ITSM read, each an Add button for the box (the same Add as the ignore list's suggestions). */
function itsmTypesExtra(value: unknown, extras?: SettingsExtras): string {
  const hidden = new Set((Array.isArray(value) ? value : []).filter((x): x is string => typeof x === 'string').map((x) => x.trim().toLowerCase()));
  const types = extras?.itsmTypes ?? [];
  if (!types.length) return '  <div class="ignore-extra"><p class="pg-hint">Open the cockpit once with ITSM on, and the types in your ITSM list show here to add.</p></div>';
  const btns = types.map((t) => `<button type="button" class="pg-btn pg-ghost" data-add="${esc(t.name)}"${hidden.has(t.name.toLowerCase()) ? ' disabled title="Already hidden"' : ''}>Hide ${esc(t.name)} (${t.count})</button>`).join('');
  return `  <div class="ignore-extra"><p class="pg-hint">Types in your ITSM list now. A click adds it to the box; it is saved when you leave the box. Remove a line to show that type again.</p><div class="sugg">${btns}</div></div>`;
}

/** Settings can test the ITSM filter with a real read and list the saved ServiceNow filters of the person. The page asks; the host answers. */
export interface ItsmFilterExtras {
  /** The count (or the own error of ServiceNow) for an encoded query. */
  test(filter: string): Promise<string>;
  /** The same for the name of a saved ServiceNow filter. */
  testName(name: string): Promise<string>;
  saved(): Promise<{ filters: { name: string }[]; note?: string }>;
}

export const ITSM_FILTER_KEYS: ReadonlySet<string> = new Set(['jobs.itsm.filter', 'jobs.itsm.filterName']);

function itsmFilterExtra(key: string): string {
  const pick = key === 'jobs.itsm.filterName' ? '<button type="button" class="pg-btn pg-ghost" data-itsm-saved>Pick one of my saved ServiceNow filters</button>' : '';
  return `  <div class="ignore-extra" data-itsm-filter><button type="button" class="pg-btn pg-ghost" data-itsm-test>Test it</button>${pick}<p class="pg-hint" data-preview role="status">Press Test it: it reads ServiceNow and shows how many records match, or the error ServiceNow gives.</p><div class="sugg" data-itsm-list></div></div>`;
}

export const IGNORE_KEYS: Readonly<Record<string, 'prs' | 'tickets'>> = { 'jobs.prs.ignore': 'prs', 'jobs.tickets.ignore': 'tickets' };

/** The preview line under an ignore list. */
export function previewText(list: 'prs' | 'tickets', r: { count: number; total: number; errors: { pattern: string; error: string }[]; notes?: string[] } | undefined): string {
  const what = list === 'prs' ? 'pull requests' : 'tickets';
  if (!r) return `Open the ${list === 'prs' ? 'Pull requests' : 'Tickets'} page once and this shows how many ${what} these patterns would hide.`;
  const base = r.count === 0 ? `Hides nothing right now (${r.total} ${what} loaded).` : `Would hide ${r.count} of ${r.total} ${what} now.`;
  const withErrors = r.errors.length > 0 ? `${base} Not valid, so ignored: ${r.errors.map((e) => `"${e.pattern}" (${e.error})`).join('; ')}` : base;
  return r.notes?.length ? `${withErrors} ${r.notes.join(' ')}` : withErrors;
}

function ignoreExtra(list: 'prs' | 'tickets', value: unknown, extras?: SettingsExtras): string {
  const patterns = Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
  const sugg = list === 'prs' ? IGNORE_SUGGESTIONS.map((s) => `<button type="button" class="pg-btn pg-ghost" data-add="${esc(s.pattern)}" title="${esc(s.pattern)}">Add ${esc(s.label)}</button>`).join('') : '';
  return `  <div class="ignore-extra" data-ignore="${list}"><p class="pg-hint" data-preview role="status">${esc(previewText(list, extras?.ignorePreview?.(list, patterns)))}</p>${sugg ? `<p class="pg-hint">Suggestions. They are only added to the box; nothing changes until you leave the box.</p><div class="sugg">${sugg}</div>` : ''}</div>`;
}

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/** A value as a person reads it. */
export function shown(def: SettingDef, value: unknown): string {
  if (value === undefined) return 'not set';
  if (def.editor === 'boolean') return value ? 'on' : 'off';
  if (def.editor === 'string') return value === '' ? 'empty' : String(value);
  if ((def.editor === 'json' || def.editor === 'lines') && Array.isArray(value) && value.length === 0) return 'empty list';
  if (def.editor === 'lines' && Array.isArray(value)) return value.join(' | ');
  if (typeof value === 'object' || def.editor === 'json') return JSON.stringify(value);
  return String(value);
}

function limits(def: SettingDef): string {
  const { minimum, maximum } = def.schema;
  if (minimum !== undefined && maximum !== undefined) return `${minimum} to ${maximum}`;
  if (minimum !== undefined) return `at least ${minimum}`;
  if (maximum !== undefined) return `at most ${maximum}`;
  return '';
}

// ---- the words of a row ---------------------------------------------------------------------------------------------------------------------

/** Short wording the design uses where package.json's description is long (the descriptions stay whole, behind "More"). */
const COPY: Readonly<Record<string, { label?: string; hint?: string; showKey?: boolean; warn?: boolean; /** A state dot before the title (the toast-policy frame's tone switches). */ dot?: string; /** Say "default on" even when the value was not changed. */ showDefault?: boolean; /** The design's line is the whole story: no "More". */ noMore?: boolean }>> = {
  // Three switches by tone, the cockpit-focus hold, the chime and its focused twin, and the burst window.
  // The master switch: off, nothing from J.O.B.S pops up in VS Code (the switches below then decide nothing but the bell)
  'jobs.notify.vscodeNotifications': { label: 'VS Code notifications', hint: 'Off: J.O.B.S never pops up a VS Code notification. Everything goes to the bell and its history; progress shows in the status bar.', showDefault: true, noMore: true },
  'jobs.notify.toastNeedsYou': { label: 'Needs you toasts', hint: 'Review requested, changes requested, CI failed on your PR, mentioned, a run stopped or waiting at a gate.', warn: true, dot: 'pg-ty', showDefault: true, noMore: true },
  'jobs.notify.updatesTrayOnly': { label: 'Updates to the tray only', hint: 'Approved, merged, new commits, CI passed, ticket moved or added. Silent: the bell counts them. Off lets them toast too.', dot: 'pg-tb', showDefault: true, noMore: true },
  'jobs.notify.autonomousHistoryOnly': { label: 'Autonomous history only', hint: 'What J.O.B.S did on its own is recorded, never toasted.', dot: 'pg-tn', showDefault: true, noMore: true },
  'jobs.notify.holdWhileFocused': { label: 'No toasts while the cockpit is focused', hint: 'The bell count and the row dot are enough. Toasts return when VS Code or the cockpit loses focus.', showDefault: true, noMore: true },
  'jobs.inbox.sound': { label: 'Chime', hint: 'A soft tone with a toast.', noMore: true },
  'jobs.notify.chimeWhileFocused': { label: 'Chime even while the cockpit is focused', hint: 'Keeps the audible cue when toasts are held back. Plays once per burst.', showDefault: true, noMore: true },
  'jobs.notify.coalesceSeconds': { label: 'Group bursts', hint: 'Merge notifications that arrive within this time.', noMore: true },
  'jobs.autonomous.skip.planning': { label: 'Planning', hint: 'Accept the plan without asking.', warn: true },
  'jobs.autonomous.skip.validation': { label: 'Validation', hint: 'Tick the acceptance criteria without asking, where an agentic E2E suite proves them all.', warn: true },
  'jobs.autonomous.skip.docs': { label: 'Documentation', hint: 'Write the docs without asking.', warn: true },
  'jobs.autonomous.skip.commitPush': { label: 'Commit & Push', hint: 'Commit and push the finished work without asking.', warn: true },
  'jobs.autonomous.skip.pr': { label: 'Pull request', hint: 'Open the PR without asking, and mark it ready for review once its pipelines pass.', warn: true },
  'jobs.autonomous.skip.reviews': { label: 'Reviews', hint: 'Post the review of other people\'s pull requests, with its verdict, without showing it to you first.', warn: true },
  'jobs.autonomous.skip.decisions': { label: 'Development questions', hint: 'Let the agent choose: which repository a ticket changes, and whether to start while refinement questions are open.', warn: true },
  'jobs.autonomous.skip.openOnClick': { label: 'Chat on a click', hint: 'A click on a ticket or pull request also opens its chat. Off: a click only shows the item.', warn: true },
  'jobs.jira.boardId': { showKey: true },
  'jobs.confluence.allowWrite': { warn: true, showDefault: true },
  'jobs.chat.switchTarget': { showKey: true },
  'jobs.dev.allowPushAndPrWithoutAsking': { warn: true },
  'jobs.jira.autoTransitions': { warn: true },
  'jobs.localDecisions.enabled': { warn: true },
  'jobs.adhoc.autoConfirmTicket': { warn: true },
};

/** Labels of an option where the raw value reads badly. */
const OPTION_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'jobs.github.mergeMethod': { default: 'Repo default' },
  'jobs.dev.codeWrittenBy': { local: 'Local agent' },
};

/** The four model-by-role rows: a segmented choice of the common models, "Other" for a name of your own. Values are matched loosely against Copilot's list. */
export const MODEL_KEYS = /^jobs\.models\.(summarize|light|development|plan)$/;
const MODEL_CHOICES: readonly { label: string; value: string }[] = [
  { label: 'Default', value: '' },
  { label: 'Haiku 5.5', value: 'haiku-5.5' },
  { label: 'Sonnet 5.5', value: 'sonnet-5.5' },
  { label: 'Opus 5.5', value: 'opus-5.5' },
  { label: 'Haiku 4.5', value: 'haiku-4.5' },
];

const UNITS = /^(seconds|minutes|characters|tokens|credits|requests|entries|days)$/;

/** The title as the page shows it, and the unit its stepper shows after it: "Group a burst (seconds)" is "Group a burst" with "seconds". */
export function rowTitle(def: SettingDef): { title: string; unit?: string } {
  const copy = COPY[def.key]?.label;
  if (copy) {
    // The unit still comes from the manifest title ("... (seconds)"), so the stepper keeps saying what it counts.
    const u = /\(([^()]+)\)\s*$/.exec(def.title)?.[1]?.trim();
    return u && UNITS.test(u) ? { title: copy, unit: u } : { title: copy };
  }
  let title = def.title.replace(/^(Notifications|Inbox): /, '');
  title = title.charAt(0).toUpperCase() + title.slice(1);
  const m = /^(.*?)\s*\(([^()]+)\)$/.exec(title);
  if (m && m[2] && UNITS.test(m[2].trim())) return { title: m[1]!.trim(), unit: m[2].trim() };
  return { title };
}

/** The first sentence (about a line) and the rest, so a long description is a line plus "More". */
export function splitDescription(text: string, max = 170): { lead: string; rest: string } {
  const t = text.trim();
  if (t.length <= max) return { lead: t, rest: '' };
  const stop = /[.!?](\s|$)/g;
  let cut = -1;
  for (let m = stop.exec(t); m; m = stop.exec(t)) {
    if (m.index + 1 > max) break;
    if (m.index + 1 >= 30) cut = m.index + 1;
  }
  if (cut < 0) {
    cut = t.lastIndexOf(' ', max);
    if (cut < 30) cut = max;
  }
  return { lead: t.slice(0, cut).trim(), rest: t.slice(cut).trim() };
}

type Kind = 'toggle' | 'chip' | 'kind' | 'seg' | 'select' | 'models' | 'step' | 'text' | 'area' | 'checks';

function optionLabel(key: string, value: string): string {
  const named = OPTION_LABELS[key]?.[value];
  if (named) return named;
  const words = value.replace(/[-_]+/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function kindOf(def: SettingDef): Kind {
  if (def.key.startsWith('jobs.notify.types.')) return 'kind';
  if (def.key === 'jobs.checks.repos') return 'checks';
  if (def.editor === 'boolean') return 'toggle';
  if (def.editor === 'enum') {
    const opts = (def.schema.enum ?? []).map(String);
    return opts.length <= 5 && opts.every((o) => optionLabel(def.key, o).length <= 18) ? 'seg' : 'select';
  }
  if (MODEL_KEYS.test(def.key)) return 'models';
  if (def.editor === 'number') return 'step';
  if (def.editor === 'string') return def.schema.editPresentation === 'multilineText' ? 'area' : 'text';
  return 'area';
}

/** The words of the 18 per-kind switches (the design's Advanced list): by tone, in the order the design draws them (two per line). */
export const KIND_GROUPS: readonly { id: 'needs_you' | 'updates'; label: string; dot: string; kinds: readonly { type: string; label: string }[] }[] = [
  {
    id: 'needs_you',
    label: 'Needs you',
    dot: 'pg-ty',
    kinds: [
      { type: 'review_requested', label: 'Review requested' },
      { type: 'changes_requested', label: 'Changes requested' },
      { type: 'ci_failed', label: 'CI failed' },
      { type: 'mentioned', label: 'Mentioned' },
      { type: 'completion', label: 'A phase is done (run at a gate)' },
      { type: 'run_stopped', label: 'A run stopped' },
    ],
  },
  {
    id: 'updates',
    label: 'Updates',
    dot: 'pg-tb',
    kinds: [
      { type: 'approved', label: 'Approved' },
      { type: 'merged', label: 'Merged' },
      { type: 'closed', label: 'Closed' },
      { type: 'new_commits', label: 'New commits' },
      { type: 'ci_passed', label: 'CI passed' },
      { type: 'status_changed', label: 'Ticket moved' },
      { type: 'ticket_added', label: 'New on the board' },
      { type: 'new_comment', label: 'New comment' },
      { type: 'comment_addressed', label: 'Your comment was addressed' },
      { type: 'assigned', label: 'Assigned' },
      { type: 'followup', label: 'Background work finished' },
      { type: 'autonomous', label: 'Autonomous action' }, // The "J.O.B.S did this" group is gone; autonomous entries sit under Updates
    ],
  },
];
const KIND_LABEL: Readonly<Record<string, string>> = Object.fromEntries(KIND_GROUPS.flatMap((g) => g.kinds.map((k) => [`jobs.notify.types.${k.type}`, k.label])));
function chipLabel(key: string): string {
  const named = KIND_LABEL[key];
  if (named) return named;
  const w = key.slice('jobs.notify.types.'.length).replace(/_/g, ' ');
  return w.charAt(0).toUpperCase() + w.slice(1);
}

// ---- controls ---------------------------------------------------------------------------------------------------------------------------------

/** One suite of the test map in words: `e2e (Detox, on a device): e2e/tests/features/*.feature; Gherkin ...`. Empty when nothing was mapped. */
function mapLine(t: unknown): string {
  if (!t || typeof t !== 'object') return '';
  const m = t as { kind?: unknown; framework?: unknown; device?: unknown; specs?: unknown; bdd?: unknown };
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const how = [str(m.framework), m.device === true ? 'on a device' : ''].filter(Boolean).join(', ');
  const where = [str(m.specs), str(m.bdd)].filter(Boolean).join('; ');
  if (!how && !where) return '';
  return `${str(m.kind) || 'tests'}${how ? ` (${how})` : ''}${where ? `: ${where}` : ''}`;
}

function checksCards(value: unknown): string {
  const repos = value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const names = Object.keys(repos);
  if (names.length === 0) return '<p class="pg-hint">No repository has checks yet. The setup scan finds them; Edit adds them by hand.</p>';
  return `<div class="pg-tbl">${names
    .map((n) => {
      const r = (repos[n] ?? {}) as { lint?: unknown; tests?: unknown };
      const lint = Array.isArray(r.lint) ? r.lint.filter((x): x is string => typeof x === 'string') : [];
      const tests = Array.isArray(r.tests) ? r.tests.map((t) => (t && typeof t === 'object' ? String((t as { command?: unknown }).command ?? '') : '')).filter(Boolean) : [];
      const cmds = [...lint, ...tests];
      const tone = cmds.length > 0 ? 'pg-tg' : 'pg-tn';
      // The repo's test map (set at setup): where its tests live and how they run, which the Tests step writes to and runs in full.
      const map = Array.isArray(r.tests) ? r.tests.map(mapLine).filter(Boolean) : [];
      const mapHtml = map.length ? `<span class="pg-hint" style="flex: 1 1 100%; padding-left: 18px" data-test-map>${esc(map.join(' · '))}</span>` : '';
      return `<div class="pg-vrow" style="flex-wrap: wrap"><span class="pg-dot ${tone}"></span><span class="mono nm">${esc(n)}</span><span class="mono pg-hint" style="flex: 2 1 220px">${esc(cmds.length > 0 ? cmds.join(' · ') : 'no linter found · no tests found')}</span><span class="pg-pill ${tone}">${cmds.length > 0 ? 'Set' : 'None set'}</span><button type="button" class="pg-btn pg-ghost" data-edit>Edit</button>${mapHtml}</div>`;
    })
    .join('')}</div>`;
}

/** The probed Copilot models, or none (not probed, empty, or failed): then the common list stands. */
function probedList(extras?: SettingsExtras): readonly CopilotModelInfo[] {
  const p = extras?.copilotModels;
  return Array.isArray(p) ? normaliseModels(p) : [];
}

/** The line under the four model rows when the live list is missing: the probe failed or Copilot listed nothing. Not shown when nothing was probed. */
function modelsHint(extras?: SettingsExtras): string {
  const p = extras?.copilotModels;
  const missing = p === 'failed' || (Array.isArray(p) && p.length === 0);
  return missing ? `<p class="pg-hint" role="status" data-models-hint>${esc(MODELS_FALLBACK_HINT)}</p>` : '';
}

function controlHtml(def: SettingDef, kind: Kind, value: unknown, draft?: string, unit?: string, extras?: SettingsExtras): string {
  const id = `ed-${esc(def.key)}`;
  const label = `aria-label="${esc(rowTitle(def).title)}"`;
  const warn = COPY[def.key]?.warn ? ' warn' : '';
  const lock = extras?.locks?.[def.key];
  switch (kind) {
    case 'toggle':
      if (lock) return `<button type="button" class="pg-tgl locked" id="${id}" role="switch" aria-checked="false" aria-disabled="true" disabled title="${esc(lock)}" ${label}></button>`;
      return `<button type="button" class="pg-tgl${value ? ' on' : ''}${warn}" id="${id}" role="switch" aria-checked="${value ? 'true' : 'false'}" ${label}></button>`;
    case 'chip':
    case 'kind':
      return '';
    case 'seg': {
      const buttons = (def.schema.enum ?? []).map((o) => `<button type="button" data-val="${esc(String(o))}" class="${String(o) === String(value) ? 'on' : ''}" aria-pressed="${String(o) === String(value)}">${esc(optionLabel(def.key, String(o)))}</button>`).join('');
      return `<span class="pg-seg ed" id="${id}" role="group" ${label}>${buttons}</span>`;
    }
    case 'select': {
      const descs = def.schema.enumDescriptions ?? [];
      const opts = (def.schema.enum ?? []).map((o, i) => `<option value="${esc(String(o))}"${String(o) === String(value) ? ' selected' : ''}>${esc(optionLabel(def.key, String(o)))}${descs[i] ? ` - ${esc(descs[i]!)}` : ''}</option>`).join('');
      return `<select class="pg-inp ed" id="${id}" ${label}>${opts}</select>`;
    }
    case 'models': {
      const v = String(value ?? '');
      const probed = probedList(extras);
      if (probed.length > 0) {
        // Everything Copilot lists: too many for a segmented control, so a select. Default first, "Other…" last; a set value Copilot does not list stays selected.
        const hit = v === '' ? undefined : findModel(v, probed);
        const other = draft !== undefined;
        const opt = (val: string, text: string, sel: boolean): string => `<option value="${esc(val)}"${sel ? ' selected' : ''}>${esc(text)}</option>`;
        const items = [
          opt('', 'Default', v === '' && !other),
          ...(v !== '' && !hit && !other ? [opt(v, `${v} (not listed by Copilot now)`, true)] : []),
          ...probed.map((m) => opt(m.id, m.name, !other && hit?.id === m.id)),
          opt(MODEL_OTHER, 'Other…', other),
        ].join('');
        return `<select class="pg-inp ed" id="${id}" ${label}>${items}</select><input type="text" class="pg-inp mono other-input" ${label} placeholder="model name" value="${esc(draft ?? '')}"${other ? '' : ' hidden'} />`;
      }
      const known = MODEL_CHOICES.some((c) => c.value === v);
      const buttons = MODEL_CHOICES.map((c) => `<button type="button" data-val="${esc(c.value)}" class="${c.value === v ? 'on' : ''}" aria-pressed="${c.value === v}">${esc(c.label)}</button>`).join('');
      return `<span class="pg-seg ed" id="${id}" role="group" ${label}>${buttons}<button type="button" data-other class="${known ? '' : 'on'}" aria-pressed="${!known}" title="A model name of your own">Other</button></span><input type="text" class="pg-inp mono other-input" ${label} placeholder="model name" value="${esc(draft ?? (known ? '' : v))}"${known && draft === undefined ? ' hidden' : ''} />`;
    }
    case 'step': {
      const a = [def.schema.minimum !== undefined ? ` min="${def.schema.minimum}"` : '', def.schema.maximum !== undefined ? ` max="${def.schema.maximum}"` : ''].join('');
      return `<span class="pg-step"><b role="button" tabindex="0" data-step="-1" aria-label="Less">−</b><input type="number" class="ed mono" id="${id}" ${label}${a}${def.schema.type === 'integer' ? ' step="1"' : ''} value="${esc(draft ?? String(value ?? ''))}" /><b role="button" tabindex="0" data-step="1" aria-label="More">+</b></span>${unit ? `<span class="pg-hint">${esc(unit)}</span>` : ''}`;
    }
    case 'text':
      return `<input type="text" class="pg-inp ed mono" id="${id}" ${label} value="${esc(draft ?? String(value ?? ''))}" placeholder="${def.schema.default === '' || def.schema.default === undefined ? '' : esc(String(def.schema.default))}" />`;
    case 'area': {
      const isJson = def.editor === 'json';
      // A multiline text (editPresentation `multilineText`) is kept as typed, newlines and all.
      const isText = def.editor === 'string';
      const text = draft ?? (isJson ? JSON.stringify(value ?? null, null, 2) : Array.isArray(value) ? value.join('\n') : typeof value === 'string' ? value : '');
      const rows = isJson ? Math.min(12, Math.max(3, text.split('\n').length)) : Math.min(isText ? 16 : 10, Math.max(isText ? 5 : 2, text.split('\n').length + 1));
      return `<textarea class="pg-inp ed${isText ? '' : ' mono'}" id="${id}" ${label} rows="${rows}" spellcheck="${isText ? 'true' : 'false'}"${isJson || isText ? '' : ' placeholder="One pattern per line"'}>${esc(text)}</textarea>`;
    }
    case 'checks':
      return '';
  }
}

/** One setting's row. `error` is the reason the last edit was refused, `saved` marks a fresh write. */
export function renderRow(def: SettingDef, state: SettingState, note?: { error?: string; saved?: boolean; draft?: string }, extras?: SettingsExtras): string {
  const kind = kindOf(def);
  const copy = COPY[def.key];
  const { title, unit } = rowTitle(def);
  const dflt = def.schema.default;
  const hint = limits(def);
  const text = esc((def.title + ' ' + def.key + ' ' + def.description).toLowerCase());
  const attrs = `data-key="${esc(def.key)}" data-text="${text}" data-kind="${kind}" data-changed="${state.userSet ? '1' : '0'}"`;
  const reset = state.userSet ? '<button type="button" class="pg-rst" data-reset title="Back to the default">Reset</button>' : '';
  const err = note?.error ? `<p class="pg-note fail" role="alert">${esc(note.error)}</p>` : '';
  if (kind === 'kind') {
    // One switch of the Advanced list: label left, switch right (design/2.2 toasts frame). Off means the kind is not raised at all.
    const on = state.value === true;
    return `<div class="kset setting" ${attrs} title="${esc(def.description)}"><span class="nm">${esc(chipLabel(def.key))}</span><button type="button" class="pg-tgl${on ? ' on' : ''}" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${esc(chipLabel(def.key))}"></button>${err ? `<span class="pg-note fail" role="alert">${esc(note?.error ?? '')}</span>` : ''}</div>`;
  }
  if (kind === 'chip') {
    const on = state.value === true;
    return `<button type="button" class="pg-chip kchip setting${on ? '' : ' off'}" ${attrs} aria-pressed="${on}" title="${esc(def.description)}"><span class="pg-dot ${on ? 'pg-tg' : 'pg-tn'}"></span>${esc(chipLabel(def.key))}</button>${err ? `<span class="pg-note fail" role="alert">${esc(note?.error ?? '')}</span>` : ''}`;
  }
  // Most risky settings open with "Risk, and you are accountable for it.": the warm switch already says so, so the line shows what the switch does and the
  // sentence moves behind "More".
  const RISK = /^Risk, and you are accountable for it\.\s*/;
  const risky = RISK.test(def.description);
  const split = splitDescription(def.description.replace(RISK, ''));
  const short = copy?.hint !== undefined ? { lead: copy.hint, rest: copy.noMore ? '' : def.description } : { lead: split.lead, rest: risky ? `${split.rest} Risk, and you are accountable for it.`.trim() : split.rest };
  const more = short.rest ? ` <button type="button" class="pg-more" data-more aria-expanded="false">More</button><span class="pg-rest" hidden>${esc(short.rest)}</span>` : '';
  const dflText = state.userSet || copy?.warn || copy?.showDefault ? ` · default <span class="mono">${esc(shown(def, dflt))}</span>` : '';
  const key = copy?.showKey ? ` <span class="mono">${esc(def.key)}</span>` : '';
  const head = [
    `<div class="nm" title="${esc(def.key)}">${copy?.dot ? `<span class="pg-dot ${copy.dot}"></span>` : ''}${esc(title)}`,
    state.userSet ? '<span class="pg-pill pg-tb">Changed</span>' : '',
    note?.saved ? '<span class="pg-saved" role="status">Saved ✓</span>' : '',
    '</div>',
  ].join('');
  const lock = kind === 'toggle' ? extras?.locks?.[def.key] : undefined;
  const lockNote = lock ? `<p class="pg-note" role="note">🔒 ${esc(lock)}${state.value === true ? ' It is saved as on, but has no effect until then.' : ''}</p>` : '';
  const tx = `<div class="tx">${head}<div class="hp">${esc(short.lead)}${more}${key}${dflText}${hint ? ` <span class="pg-hint">(${esc(hint)})</span>` : ''}</div>${lockNote}${state.overridden ? '<p class="pg-note">A workspace setting overrides this one here. Edit it in the workspace settings.</p>' : ''}${err}</div>`;
  const wide = kind === 'text' || kind === 'area' || kind === 'select' || (kind === 'models' && probedList(extras).length > 0);
  const ctrl = kind === 'checks' ? '' : `<div class="ct${wide ? ' w' : ''}">${controlHtml(def, kind, state.value, note?.draft, unit, extras)}${reset}</div>`;
  const extra = def.key === 'jobs.itsm.hiddenClasses' ? itsmTypesExtra(state.value, extras) : ITSM_FILTER_KEYS.has(def.key) ? itsmFilterExtra(def.key) : IGNORE_KEYS[def.key] ? ignoreExtra(IGNORE_KEYS[def.key]!, state.value, extras) : kind === 'models' ? modelsHint(extras) : '';
  if (kind === 'checks') {
    return `<div class="set setting checks" ${attrs}>${tx}<div class="ct w">${reset}</div><div class="checks-body">${checksCards(state.value)}<div class="checks-edit" hidden><textarea class="pg-inp ed mono" id="ed-${esc(def.key)}" aria-label="${esc(title)}" rows="${Math.min(14, Math.max(4, JSON.stringify(state.value ?? {}, null, 2).split('\n').length))}" spellcheck="false">${esc(note?.draft ?? JSON.stringify(state.value ?? {}, null, 2))}</textarea></div><p class="pg-hint">Found by the setup scan. Edit opens the commands inline; the wizard can fill the gaps for you.</p></div></div>`;
  }
  return `<div class="set setting${kind === 'area' ? ' wrap' : ''}" ${attrs}>${tx}${ctrl}${extra}</div>`;
}

// ---- the page ---------------------------------------------------------------------------------------------------------------------------------

/** The switches as the design draws them: a warm card with its own header, the accountability line, the rows and "Turn all off". */
function warnCard(defs: readonly SettingDef[], store: SettingsStore, extras?: SettingsExtras): string {
  const by = new Map(defs.map((d) => [d.key, d]));
  const rows = AUTONOMY_SWITCHES.map((s) => by.get(skipSettingKey(s))).filter((d): d is SettingDef => d !== undefined);
  if (rows.length === 0) return '';
  const on = rows.filter((d) => store.read(d.key).value === true).length;
  return [
    '<div class="pg-warnc" id="autonomy">',
    `<div class="pg-wh"><span class="pg-dot pg-ty" style="width: 9px; height: 9px"></span><span class="pg-lbl" style="color: var(--amber)">Autonomous mode · <span id="warn-n">${on}</span> of ${AUTONOMY_SWITCHES.length} questions skipped</span></div>`,
    '<div class="pg-wt">Skipped questions run on your account, and you are accountable for them.</div>',
    '<div class="pg-hint" style="color: var(--needt)">Each switch removes one approval. The step still runs, is logged in Activity, and Stop all still works. Everything defaults to off.</div>',
    ...rows.map((d) => renderRow(d, store.read(d.key), undefined, extras)),
    '<div class="pg-acts"><button type="button" class="pg-btn" data-all-off>Turn all off</button></div>',
    '</div>',
  ].join('\n');
}

/** The "Re-probe models" row at the end of the section that draws the model rows (Mechanism > Advanced): runs the probe again; the result line is filled by the host's answer. */
function reprobeBar(extras?: SettingsExtras): string {
  const p = extras?.copilotModels;
  const text = p === undefined ? '' : p === 'failed' || p.length === 0 ? MODELS_FALLBACK_HINT : `${p.length} Copilot model${p.length === 1 ? '' : 's'} listed.`;
  return `<div class="set" data-models-bar><div class="tx"><div class="nm">Copilot models</div><div class="hp pg-hint" role="status" data-reprobe-result>${esc(text)}</div></div><div class="ct"><button type="button" class="pg-btn" data-reprobe>Re-probe models</button></div></div>`;
}

/** M2: a part of a group the page draws itself (the Agents screen's virtual rows): buttons in the header, the body, and the count the index shows. */
export interface SectionSpec {
  head?: string;
  body?: string;
  count?: number;
}

/** M2: a screen built by this same page code: its own group list and chrome words (the Agents screen). Absent: the Settings page. */
export interface ScreenSpec {
  groups: readonly GroupSpec[];
  title: string;
  crumb: string;
  placeholder: string;
  sections?: Readonly<Record<string, SectionSpec>>;
  css?: string;
  /** What the "changed" chip counts besides the rows' own settings (the Agents screen's picks). */
  changed?: number;
}

export function renderGroups(defs: readonly SettingDef[], store: SettingsStore, extras?: SettingsExtras, advancedTail = '', groups: readonly GroupSpec[] = GROUPS, sections?: Readonly<Record<string, SectionSpec>>): string {
  return groups.map((g) => {
    const inGroup = defs.filter((d) => d.group === g.id);
    const section = sections?.[g.id];
    if (inGroup.length === 0 && !(g.id === 'advanced' && advancedTail) && !section) return '';
    const isAuto = (d: SettingDef): boolean => d.key.startsWith('jobs.autonomous.skip.');
    const rows = inGroup.filter((d) => !isAuto(d) && !d.key.startsWith('jobs.notify.types.'));
    const kinds = inGroup.filter((d) => d.key.startsWith('jobs.notify.types.'));
    const lastModelRow = rows.reduce((last, d, i) => (MODEL_KEYS.test(d.key) ? i : last), -1);
    const adv = kinds.length > 0 ? advancedKinds(kinds, store, extras) : '';
    return [
      `<section class="pg-panel pg-sec" id="g-${g.id}" data-group="${g.id}" data-gtext="${esc(g.title.toLowerCase())}">`,
      `  <div class="pg-sech"><h2 class="pg-t">${esc(g.title)}</h2><span class="pg-hint">${esc(g.blurb)}</span>${section?.head ?? ''}</div>`,
      // The warm autonomy card opens its section (the Agents screen's design); the Settings page no longer has the switches.
      g.id === 'pipeline' ? warnCard(defs, store, extras) : '',
      // The Re-probe bar sits right after the last of the four model rows (Mechanism > Advanced), not after the whole section.
      ...rows.map((d, i) => renderRow(d, store.read(d.key), undefined, extras) + (d.key === 'jobs.notify.autonomousHistoryOnly' ? '<div class="pg-hr" role="separator"></div>' : '') + (i === lastModelRow ? reprobeBar(extras) : '')),
      section?.body ?? '',
      adv,
      g.id === 'advanced' ? advancedTail : '',
      g.id === 'advanced' ? '<div class="pg-hint" style="padding: 8px 10px">Everything above is saved as you change it. <button type="button" class="pg-rst" data-reset-all style="font-size: 12px">Reset Advanced to defaults</button></div>' : '',
      '</section>',
    ]
      .filter(Boolean)
      .join('\n');
  })
    .filter(Boolean)
    .join('\n');
}

/**
 * The 18 per-kind switches, folded under "Advanced" (design/2.2, toasts frame): by tone, two to a line. Off means the kind is not raised at all: not a toast,
 * not in the tray. The page counts the ones that are off beside the title.
 */
function advancedKinds(kinds: readonly SettingDef[], store: SettingsStore, extras?: SettingsExtras): string {
  const by = new Map(kinds.map((d) => [d.key, d]));
  const off = kinds.filter((d) => store.read(d.key).value === false).length;
  const groups = KIND_GROUPS.map((g) => {
    const rows = g.kinds.map((k) => by.get(`jobs.notify.types.${k.type}`)).filter((d): d is SettingDef => d !== undefined);
    if (rows.length === 0) return '';
    return `<div class="pg-lbl kgl"><span class="pg-dot ${g.dot}"></span>${esc(g.label)} · ${rows.length}</div><div class="kgrid">${rows.map((d) => renderRow(d, store.read(d.key), undefined, extras)).join('')}</div>`;
  }).join('');
  return [
    '<details class="pg-adv" id="notify-advanced">',
    `<summary><span class="pg-caret" aria-hidden="true">\u25b8</span><div class="tx"><div class="nm">Advanced \u00b7 one switch per kind</div><div class="hp">Off means the kind is not raised at all: not a toast, not in the tray. ${kinds.length} kinds.</div></div><span class="pg-hint" data-adv-off>${off ? `${off} off` : ''}</span></summary>`,
    groups,
    '</details>',
  ].join('');
}

/** The index of sections: a dot where something in the section was changed, the count of its settings. */
export function renderIndex(defs: readonly SettingDef[], store: SettingsStore, groups: readonly GroupSpec[] = GROUPS, sections?: Readonly<Record<string, SectionSpec>>): string {
  const items = groups.map((g) => {
    const inGroup = defs.filter((d) => d.group === g.id);
    const section = sections?.[g.id];
    if (inGroup.length === 0 && !section) return '';
    const changed = inGroup.some((d) => store.read(d.key).userSet);
    // The per-kind switches fold under one "Advanced" row, so they do not count one by one.
    const shown = inGroup.filter((d) => !d.key.startsWith('jobs.notify.types.')).length + (section?.count ?? 0);
    return `<button type="button" class="pg-ix" data-go="g-${g.id}">${changed ? '<span class="pg-dot pg-tb"></span>' : ''}<span>${esc(g.title)}</span><span class="n">${shown}</span></button>`;
  }).join('');
  return `<nav class="pg-panel pg-idx" aria-label="Setting groups">${items}</nav>`;
}

/** The Settings page's CSS: Mechanism > Advanced draws the same rows and the same index with it. */
export const SETTINGS_STYLE = styleBlock([
  '.pg-body { align-items: flex-start; }',
  '.pg-idx { flex: 1 1 220px; max-width: 240px; min-width: 0; padding: 12px; display: flex; flex-direction: column; gap: 2px; align-self: flex-start; position: sticky; top: 12px; }',
  '.pg-ix { display: flex; align-items: center; gap: 10px; padding: 7px 10px; border-radius: 8px; color: var(--fg); cursor: pointer; background: transparent; border: 0; text-align: left; width: 100%; }',
  '.pg-ix:hover, .pg-ix:focus-visible { background: var(--hov); outline: none; }',
  '.pg-ix.on { background: var(--sel); color: var(--strong); }',
  '.pg-ix .n { margin-left: auto; font-size: 11px; color: var(--lbl); }',
  '.pg-main { flex: 999 1 460px; min-width: 0; display: flex; flex-direction: column; gap: 12px; }',
  '.pg-sec { padding: 14px 18px; display: flex; flex-direction: column; gap: 4px; }',
  '.pg-sech { display: flex; align-items: baseline; gap: 10px; padding: 0 0 6px; flex-wrap: wrap; }',
  '.pg-t { font-size: 16px; font-weight: 300; color: var(--head); margin: 0; }',
  '.set { display: flex; align-items: center; gap: 14px; padding: 9px 10px; border-radius: 8px; }',
  '.set:hover { background: var(--hov); }',
  '.set[hidden], .kchip[hidden] { display: none; }',
  '.set .tx { flex: 1 1 220px; min-width: 0; }',
  '.set .nm { color: var(--strong); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-weight: 400; }',
  '.set .hp { font-size: 12px; color: var(--lbl); margin-top: 1px; overflow-wrap: anywhere; }',
  '.set .ct { flex: 0 1 auto; display: flex; align-items: center; gap: 8px; justify-content: flex-end; min-width: 0; flex-wrap: nowrap; }',
  '.set .ct.w { flex: 0 1 260px; }',
  '.set.wrap { flex-wrap: wrap; }',
  '.ignore-extra { flex: 1 1 100%; display: grid; gap: 6px; }',
  '.sugg { display: flex; gap: 6px; flex-wrap: wrap; }',
  '.set.checks { flex-wrap: wrap; }',
  '.checks-body { flex: 1 1 100%; display: flex; flex-direction: column; gap: 6px; }',
  '.pg-tbl { display: flex; flex-direction: column; gap: 4px; }',
  '.pg-pill.pg-tb { --tone: var(--blue); }',
  '.pg-saved { font-size: 11px; color: var(--green); }',
  '.pg-rst { font-size: 11px; color: var(--lbl); background: transparent; border: 0; cursor: pointer; padding: 2px 6px; border-radius: 6px; font-family: inherit; }',
  '.pg-rst:hover, .pg-rst:focus-visible { background: var(--hov); color: var(--fg); outline: none; }',
  '.pg-more { font-size: 12px; color: var(--lbl); background: transparent; border: 0; cursor: pointer; padding: 0 2px; text-decoration: underline; text-underline-offset: 3px; }',
  '.pg-more:hover, .pg-more:focus-visible { color: var(--fg); outline: none; }',
  '.pg-note { margin: 2px 0 0; font-size: 12px; color: var(--lbl); }',
  '.pg-note.fail { color: var(--state-fault); }',
  '.kinds { display: flex; flex-wrap: wrap; gap: 6px; padding: 0 10px 4px; }',
  '.kchip.off { opacity: 0.55; text-decoration: line-through; }',
  '.pg-hr { height: 1px; background: color-mix(in srgb, var(--fg) 10%, var(--panel)); margin: 6px 10px; }',
  '.pg-adv { margin: 8px 0 0; border-radius: 12px; }',
  '.pg-adv > summary { display: flex; align-items: center; gap: 10px; padding: 10px 12px; border-radius: 12px; background: var(--hov); cursor: pointer; list-style: none; }',
  '.pg-adv > summary::-webkit-details-marker { display: none; }',
  '.pg-adv > summary:hover, .pg-adv > summary:focus-visible { background: var(--chip); outline: none; }',
  '.pg-adv .pg-caret { color: var(--lbl); font-size: 11px; width: 10px; flex: none; }',
  '.pg-adv[open] .pg-caret { display: inline-block; transform: rotate(90deg); }',
  '.pg-adv > summary .tx { flex: 1 1 auto; min-width: 0; }',
  '.pg-adv > summary .nm { color: var(--strong); }',
  '.pg-adv > summary .hp { font-size: 12px; color: var(--lbl); }',
  '.kgl { display: flex; align-items: center; gap: 8px; padding: 14px 10px 4px; }',
  '.kgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); column-gap: 24px; padding: 0 10px; }',
  '.kset { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 6px 0; min-height: 32px; }',
  '.kset .nm { color: var(--strong); display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }',
  '.other-input { flex: 0 1 160px; }',
  '.pg-warnc { background: var(--need); border-radius: 12px; padding: 16px 18px; display: flex; flex-direction: column; gap: 10px; margin-top: 8px; }',
  '.pg-warnc .set:hover { background: var(--need2); }',
  '.pg-warnc .set .hp { color: var(--needt); }',
  '.pg-warnc .pg-seg, .pg-warnc .pg-inp { background: var(--need2); }',
  '.pg-wh { display: flex; gap: 10px; align-items: center; }',
  '.pg-wt { font-size: 16px; font-weight: 300; color: var(--head); }',
  '.pg-acts { display: flex; gap: 8px; flex-wrap: wrap; }',
  '.pg-warnc .pg-btn { background: color-mix(in srgb, var(--strong) 10%, var(--need)); }',
  '.exposed-marker { display: inline-block; margin: 0; padding: 3px 12px; border-radius: 999px; background: var(--s3); color: var(--fg); font-size: 12px; font-weight: 600; }',
  '#exposed-slot:not(:empty) { padding: 4px 10px; }',
  '.empty { color: var(--lbl); padding: 10px; }',
  '@media (max-width: 760px) {',
  '  .pg-idx { position: static; max-width: none; flex: 1 1 100%; flex-direction: row; overflow-x: auto; padding: 8px; }',
  '  .pg-ix { flex: none; width: auto; padding: 5px 10px; background: var(--chip); border-radius: 999px; }',
  '  .pg-ix.on { background: var(--sel); }',
  '  .pg-ix .n { display: none; }',
  '  .set { flex-wrap: wrap; }',
  '  .set .ct, .set .ct.w { flex: 1 1 100%; justify-content: flex-start; flex-wrap: wrap; }',
  '  .pg-top .pg-search { flex: 1 1 100%; }',
  '}',
]);

/** The one-line marker that is always visible while the mechanism is exposed (empty when it is not). */
export const EXPOSED_MARKER_TEXT = 'Exposed mechanism: test environment';

export function isExposed(store: SettingsStore): boolean {
  return store.read('jobs.expose.enabled').value === true;
}

/** The marker text: while exposed, and (when this is the build made from edited source) the local-build mark beside it. */
export function exposedMarkerText(localBuild = false, live = false): string {
  return composeMarker(EXPOSED_MARKER_TEXT, { ...(localBuild ? { localBuild: LOCAL_BUILD_MARKER } : {}), live });
}

export function exposedMarkerHtml(on: boolean, localBuild = false, live = false): string {
  return `<div id="exposed-slot">${on ? `<p class="exposed-marker" role="status">${exposedMarkerText(localBuild, live)}</p>` : ''}</div>`;
}

/** Before Expose J.O.B.S adapts to the person's Copilot setup; after it, J.O.B.S is the mechanism. */
export function mechanismName(exposed: boolean): string {
  return exposed ? 'Hardline Mechanism' : 'Adaptive Mechanism';
}

/** What the page needs beyond the settings store: `exposed` should come from `isExposedNow()` (the folder's marker). */
export interface ExposeMarks {
  exposed?: boolean;
  localBuild?: boolean;
  live?: boolean;
}

/** The two entry points the design's cog menu has no row for: the setup wizard, and the mechanism's Expose buttons. Kept on the Settings page in a panel of their own. */
function entryRows(exposed: boolean, marks: ExposeMarks): string {
  return [
    '<div class="set"><div class="tx"><div class="nm">Configure in chat</div><div class="hp">Change any setting, assign agents and models, or ask what a setting does, by talking to J.O.B.S. You approve every change.</div></div><div class="ct"><button type="button" class="pg-btn" id="configure-chat">Configure J.O.B.S in chat</button></div></div>',
    '<div class="set"><div class="tx"><div class="nm">Setup wizard</div><div class="hp">Run the guided setup again: GitHub, Jira, the connector, the checks.</div></div><div class="ct"><button type="button" class="pg-btn" id="open-wizard">Run the setup wizard</button></div></div>',
    `<div class="set"><div class="tx"><div class="nm"><strong id="mech-name">${mechanismName(exposed)}</strong></div><div class="hp">${exposed ? 'J.O.B.S is the mechanism; your Copilot setup was moved aside.' : 'J.O.B.S works with your Copilot setup. Expose Mechanism turns Adaptive into Hardline.'}</div></div><div class="ct" style="flex-wrap: wrap"><button type="button" class="pg-btn" data-expose="expose">Expose Mechanism</button><button type="button" class="pg-btn" data-expose="open">Open exposed folder</button><button type="button" class="pg-btn" data-expose="mechanism">Mechanism view</button></div></div>`,
    exposedMarkerHtml(exposed, marks.localBuild ?? false, marks.live ?? false),
  ].join('\n');
}

/** The "N changed" and "Saved" chips of the page bar (the page script counts and flashes them). */
export function changedChips(n: number): string {
  return `<span class="pg-chip pg-tb" id="changed-chip"><span class="pg-dot"></span><span id="changed-n">${n}</span> changed</span><span class="pg-chip pg-tg" id="saved-chip" hidden>Saved ✓</span>`;
}

function changedCount(defs: readonly SettingDef[], store: SettingsStore, extra = 0): number {
  return defs.filter((d) => store.read(d.key).userSet).length + extra;
}

/** The setup wizard and the Expose buttons: kept on the Settings page as a panel of their own, below the sections (the Advanced section left the page). */
function entryPanel(exposed: boolean, marks: ExposeMarks): string {
  return `<section class="pg-panel pg-sec" id="g-entry" data-group="entry" data-gtext="setup and mechanism">
  <div class="pg-sech"><h2 class="pg-t">Setup and Mechanism</h2></div>
${entryRows(exposed, marks)}
</section>`;
}

/** The client script of the Settings page (rows, search, the index, host messages): Mechanism > Advanced runs the same code. */
export const SETTINGS_SCRIPT: string[] = [
      // A page without the settings block (Mechanism with no `settings`) still gets every handler below: they bind to a detached stand-in instead of throwing on null.
      "    const root = document.getElementById('settings') || document.createElement('div');",
      "    const rowOf = (el) => el.closest('.setting');",
      '    function post(row, op, raw) {',
      "      const msg = { type: 'edit', op, key: row.dataset.key };",
      "      if (op === 'set') msg.raw = raw;",
      '      vscode.postMessage(msg);',
      '    }',
      "    function inputOf(row) { return row.querySelector('input.ed, textarea.ed, select.ed'); }",
      '    function stepSize(v) { const m = Math.max(1, Math.abs(v)); return Math.max(1, Math.pow(10, Math.floor(Math.log10(m)) - 1)); }',
      '    function count() {',
      "      document.getElementById('changed-n').textContent = String(root.querySelectorAll('.setting[data-changed=\"1\"]').length);",
      "      const warn = document.getElementById('warn-n'); if (warn) warn.textContent = String(document.querySelectorAll('#autonomy .pg-tgl.on').length);",
      "      const adv = document.querySelector('[data-adv-off]'); if (adv) { const n = root.querySelectorAll('.kset .pg-tgl[aria-checked=\"false\"]').length; adv.textContent = n ? n + ' off' : ''; }",
      '    }',
      '    let savedTimer;',
      "    function flashSaved() { const c = document.getElementById('saved-chip'); c.hidden = false; clearTimeout(savedTimer); savedTimer = setTimeout(() => { c.hidden = true; }, 2500); }",
      "    root.addEventListener('click', (e) => {",
      "      const t = e.target;",
      '      const row = rowOf(t);',
      // M2 (the Agents screen): a pick's Reset / Add, the lane thresholds' Reset, and the New agent button.
      "      const sa = t.closest('[data-slot-act]'); if (sa) { const d = sa.dataset; vscode.postMessage({ type: 'slot', op: d.slotAct, slot: d.slot, repo: d.repo, field: d.field }); return; }",
      "      if (t.closest('[data-lane-reset]')) { vscode.postMessage({ type: 'lane', op: 'reset' }); return; }",
      "      if (t.closest('[data-new-agent]')) { vscode.postMessage({ type: 'newAgent' }); return; }",
      "      if (t.closest('[data-reprobe]')) { const b = t.closest('[data-reprobe]'); b.disabled = true; const r = document.querySelector('[data-reprobe-result]'); if (r) r.textContent = 'Probing Copilot models...'; vscode.postMessage({ type: 'reprobe' }); return; }",
      "      if (t.closest('[data-reset-all]')) { const b = t.closest('[data-reset-all]'); if (b.dataset.armed) { root.querySelectorAll('.setting[data-changed=\"1\"]').forEach((r) => post(r, 'reset')); b.textContent = 'Reset Advanced to defaults'; delete b.dataset.armed; } else { b.dataset.armed = '1'; b.textContent = 'Click again to reset every change'; setTimeout(() => { if (b.dataset.armed) { delete b.dataset.armed; b.textContent = 'Reset Advanced to defaults'; } }, 4000); } return; }",
      "      if (t.closest('[data-itsm-test]')) { if (row) { const i = row.querySelector('input.ed'); const p = row.querySelector('[data-preview]'); if (p) p.textContent = 'Reading ServiceNow...'; vscode.postMessage({ type: 'itsmTest', key: row.dataset.key, raw: i ? i.value : '' }); } return; }",
      "      if (t.closest('[data-itsm-saved]')) { if (row) vscode.postMessage({ type: 'itsmSaved', key: row.dataset.key }); return; }",
      "      const pickd = t.closest('[data-itsm-pick]'); if (pickd && row) { const i = row.querySelector('input.ed'); if (i) i.value = pickd.dataset.itsmPick; post(row, 'set', pickd.dataset.itsmPick); return; }",
      "      if (t.closest('[data-all-off]')) { root.querySelectorAll('#autonomy .pg-tgl.on').forEach((g) => post(rowOf(g), 'set', false)); return; }",
      '      if (!row) return;',
      "      const add = t.closest('[data-add]');",
      "      if (add) { const ta = row.querySelector('textarea.ed'); if (ta && !ta.value.split('\\n').map((x) => x.trim()).includes(add.dataset.add)) { ta.value = (ta.value.trim() ? ta.value.replace(/\\s+$/, '') + '\\n' : '') + add.dataset.add; preview(row); ta.dispatchEvent(new Event('change', { bubbles: true })); } return; }",
      "      const more = t.closest('[data-more]');",
      "      if (more) { const rest = row.querySelector('.pg-rest'); rest.hidden = !rest.hidden; more.textContent = rest.hidden ? 'More' : 'Less'; more.setAttribute('aria-expanded', String(!rest.hidden)); return; }",
      "      if (t.closest('[data-edit]')) { const ed = row.querySelector('.checks-edit'); ed.hidden = !ed.hidden; if (!ed.hidden) ed.querySelector('textarea').focus(); return; }",
      "      if (t.closest('[data-reset]')) { post(row, 'reset'); return; }",
      "      const tgl = t.closest('.pg-tgl'); if (tgl) { if (tgl.disabled) return; post(row, 'set', tgl.getAttribute('aria-checked') !== 'true'); return; }",
      "      if (row.classList.contains('kchip')) { post(row, 'set', row.getAttribute('aria-pressed') !== 'true'); return; }",
      "      if (t.closest('[data-other]')) { const i = row.querySelector('.other-input'); i.hidden = false; i.focus(); return; }",
      "      const val = t.closest('[data-val]'); if (val) { post(row, 'set', val.dataset.val); return; }",
      "      const st = t.closest('[data-step]'); if (st) { const i = row.querySelector('input.ed'); const cur = Number(i.value || 0); const d = Number(st.dataset.step) * stepSize(cur); let n = cur + d; if (i.min !== '') n = Math.max(Number(i.min), n); if (i.max !== '') n = Math.min(Number(i.max), n); i.value = String(n); post(row, 'set', String(n)); }",
      '    });',
      "    root.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('[data-step]')) { e.preventDefault(); e.target.click(); } });",
      '    let previewTimer;',
      "    function preview(row) { if (!row.querySelector('[data-ignore]')) return; clearTimeout(previewTimer); previewTimer = setTimeout(() => vscode.postMessage({ type: 'ignorePreview', key: row.dataset.key, raw: row.querySelector('textarea.ed').value }), 250); }",
      "    root.addEventListener('input', (e) => { const row = rowOf(e.target); if (row && e.target.tagName === 'TEXTAREA') preview(row); });",
      "    root.addEventListener('change', (e) => {",
      "      const ss = e.target.closest && e.target.closest('[data-slot-sel]'); if (ss) { vscode.postMessage({ type: 'slot', op: ss.dataset.slotSel === 'add' ? 'add' : 'set', slot: ss.dataset.slot || ss.value, repo: ss.dataset.repo, field: ss.dataset.field, value: ss.value }); return; }",
      "      const ln = e.target.closest && e.target.closest('[data-lane]'); if (ln) { vscode.postMessage({ type: 'lane', op: 'set', field: ln.dataset.lane, value: ln.value }); return; }",
      '      const row = rowOf(e.target);',
      '      if (!row) return;',
      "      if (e.target.classList.contains('other-input')) { post(row, 'set', e.target.value.trim()); return; }",
      "      const i = inputOf(row); if (i && e.target === i) { if (i.tagName === 'SELECT' && i.value === '__other__') { const o = row.querySelector('.other-input'); o.hidden = false; o.focus(); return; } post(row, 'set', i.value); }",
      '    });',
      ...PAGE_SCRIPT,
      "    const cc = document.getElementById('configure-chat'); if (cc) cc.addEventListener('click', () => vscode.postMessage({ type: 'configureChat' }));",
      "    const ow = document.getElementById('open-wizard'); if (ow) ow.addEventListener('click', () => vscode.postMessage({ type: 'openWizard' }));",
      "    document.querySelectorAll('[data-expose]').forEach((b) => b.addEventListener('click', () => vscode.postMessage({ type: 'expose', op: b.dataset.expose })));",
      "    document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => { const s = document.getElementById(b.dataset.go); if (s) s.scrollIntoView({ block: 'start', behavior: 'smooth' }); document.querySelectorAll('.pg-ix').forEach((x) => x.classList.toggle('on', x === b)); }));",
      "    function spy() { let cur; document.querySelectorAll('.pg-sec').forEach((s) => { if (!s.hidden && s.getBoundingClientRect().top <= 90) cur = s.id; }); if (cur) document.querySelectorAll('.pg-ix').forEach((x) => x.classList.toggle('on', x.dataset.go === cur)); }",
      "    window.addEventListener('scroll', spy, { passive: true }); spy();",
      "    searchBox.addEventListener('input', (e) => {",
      '      const q = e.target.value.trim().toLowerCase();',
      '      let shown = 0;',
      "      root.querySelectorAll('.pg-sec').forEach((g) => {",
      "        const whole = q && g.dataset.gtext.includes(q);",
      "        g.querySelectorAll('.setting').forEach((r) => { const hit = !q || whole || r.dataset.text.includes(q); r.hidden = !hit; if (hit) shown++; });",
      "        g.hidden = !!q && !g.querySelector('.setting:not([hidden])') && !g.querySelector('#exposed-slot, #mech-name') && !whole;",
      '      });',
      "      const w = document.getElementById('autonomy'); if (w) w.hidden = !!q && !w.querySelector('.setting:not([hidden])');",
      "      const none = document.getElementById('none'); if (none) none.hidden = !q || shown > 0;",
      '    });',
      "    window.addEventListener('message', (event) => {",
      '      const msg = event.data;',
      // The cockpit's Autonomous chip opens this page at a section: scroll to it and move the focus there.
      "      if (msg && msg.type === 'reveal') { const el = document.getElementById(msg.id); if (el) { el.scrollIntoView({ block: 'start' }); if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1'); el.focus({ preventScroll: true }); } return; }",
      "      if (msg && msg.type === 'exposed') {",
      "        document.getElementById('mech-name').textContent = msg.on ? 'Hardline Mechanism' : 'Adaptive Mechanism';",
      "        document.getElementById('exposed-slot').innerHTML = msg.on ? '<p class=\"exposed-marker\" role=\"status\">' + msg.text + '</p>' : '';",
      '        return;',
      '      }',
      "      if (msg && msg.type === 'section') { const el = document.getElementById(msg.id); if (!el) return; const open = Array.from(el.querySelectorAll('details[open]')).map((d) => d.dataset.repo); el.innerHTML = msg.html; el.querySelectorAll('details').forEach((d) => { if (open.includes(d.dataset.repo)) d.open = true; }); count(); if (msg.saved) flashSaved(); return; }",
      "      if (msg && msg.type === 'reprobe') { const r = document.querySelector('[data-reprobe-result]'); if (r) r.textContent = msg.text; const b = document.querySelector('[data-reprobe]'); if (b) b.disabled = false; return; }",
      "      if (msg && msg.type === 'itsmSaved') { const r = Array.from(root.querySelectorAll('.setting')).find((x) => x.dataset.key === msg.key); if (!r) return; const l = r.querySelector('[data-itsm-list]'); const p = r.querySelector('[data-preview]'); if (p) p.textContent = msg.note || 'Pick one to use it.'; if (l) { l.textContent = ''; for (const n of msg.names) { const b = document.createElement('button'); b.type = 'button'; b.className = 'pg-btn pg-ghost'; b.dataset.itsmPick = n; b.textContent = n; l.appendChild(b); } } return; }",
      "      if (msg && msg.type === 'preview') { const r = Array.from(root.querySelectorAll('.setting')).find((x) => x.dataset.key === msg.key); const p = r && r.querySelector('[data-preview]'); if (p) p.textContent = msg.text; return; }",
      "      if (!msg || msg.type !== 'row') return;",
      "      const old = Array.from(root.querySelectorAll('.setting')).find((r) => r.dataset.key === msg.key);",
      '      if (!old) return;',
      "      const t = document.createElement('template');",
      '      t.innerHTML = msg.html;',
      '      const fresh = t.content.firstElementChild;',
      "      fresh.hidden = old.hidden;",
      "      const open = old.querySelector('.checks-edit') && !old.querySelector('.checks-edit').hidden; const fe = fresh.querySelector('.checks-edit'); if (open && fe) fe.hidden = false;",
      '      old.replaceWith(fresh);',
      "      if (fresh.querySelector('.pg-saved')) flashSaved();",
      '      count();',
      '    });',
];

export function buildSettingsHtml(allDefs: readonly SettingDef[], store: SettingsStore, ui?: UiOptions, marks: ExposeMarks = {}, extras?: SettingsExtras, screen?: ScreenSpec): string {
  const exposed = marks.exposed ?? isExposed(store);
  // M2/M3: the Settings page drops the keys the Agents screen and Mechanism > Advanced take; a screen is handed its own defs.
  const defs = screen ? allDefs : allDefs.filter((d) => screenOf(d.key) === 'settings');
  const groups = screen?.groups ?? GROUPS;
  const changed = changedCount(defs, store, screen?.changed);
  return documentShell({
    title: screen?.title ?? 'J.O.B.S Settings',
    ui,
    bodyClass: 'pg',
    extraStyles: [`<style>${PAGE_CSS}</style>`, SETTINGS_STYLE, ...(screen?.css ? [styleBlock([screen.css])] : [])],
    body: [
      pageTopBar({
        crumb: screen?.crumb ?? 'Settings',
        search: { placeholder: screen?.placeholder ?? 'Search settings, or type a group', id: 'filter' },
        chips: changedChips(changed),
      }),
      '<div class="pg-body">',
      renderIndex(defs, store, groups, screen?.sections),
      `<div class="pg-main" id="settings">${renderGroups(defs, store, extras, '', groups, screen?.sections)}${screen ? '' : entryPanel(exposed, marks)}</div>`,
      '</div>',
      '  <p class="empty" id="none" hidden>No setting matches.</p>',
    ],
    script: [
      '    const vscode = acquireVsCodeApi();',
      ...SETTINGS_SCRIPT,
    ],
  });
}
