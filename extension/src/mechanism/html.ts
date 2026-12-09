// The Mechanism view's page: the pipeline stages per mode, each role with its prompt
// file, model and edited/default state, and repos -> profile -> model -> code
// destination. Lab design system (ui/theme.ts): no borders, fill for separation,
// colour only for state (edited = working hue, fell back = degraded hue).
// Rendered on the server side from a `MechanismView`, so the harness and tests can
// read it; the only script posts the "Open exposed folder" click.

import { documentShell, resolveUi, styleBlock, type UiOptions } from '../ui/theme.js';
import { PAGE_CSS, pageTopBar, rowFilterScript } from '../ui/chrome.js';
import { changedChips, renderGroups, renderIndex, splitDescription, SETTINGS_SCRIPT, SETTINGS_STYLE, type SectionSpec, type SettingsExtras } from '../wizard/settingsHtml.js';
import type { GroupSpec, SettingDef, SettingsStore } from '../wizard/settingsModel.js';
import type { MechanismView, StageView, StateTone } from './model.js';

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

// Redrawn from the Mechanism design (design/2.1/ConfigMenu.dc.html) in the cockpit's tokens (ui/chrome.ts): the page bar with the crumb back to the
// queue, a header panel with the name and what is running, and every section a panel of rows with a pill of state. The content (stages, roles, repos,
// approvals) is the real mechanism; the design's four-step strip (Sources, Build, Exposed copy, Reload window) has no data behind it here and is not drawn.
const EXTRA = styleBlock([
  // One set of fixed column tracks shared by every row (the pill track is a fixed width, not auto, so a long state label cannot move the prompt and model columns).
  ':root { --stage-cols: 1.8rem minmax(0, 1.5fr) minmax(0, 1.5fr) minmax(0, 0.7fr) 11.5rem; }',
  '.mc-body { padding: 12px; gap: 12px; }',
  '.mc-panel, .section { background: var(--panel); border-radius: 12px; padding: 16px 20px; display: flex; flex-direction: column; gap: 8px; }',
  '.top { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin: 0; }',
  '.top h1 { margin: 0; font-size: 20px; font-weight: 300; color: var(--head); }',
  '.mech-marker { padding: 3px 12px; border-radius: 999px; background: var(--chip); color: var(--fg); font-size: 12px; font-weight: 400; }',
  '.mech-marker.contained { color: var(--dim); }',
  'p.lead { margin: 0; font-size: 12px; color: var(--lbl); }',
  '.section > h3 { margin: 0; font-size: 16px; font-weight: 300; text-transform: none; letter-spacing: 0; color: var(--head); }',
  '.section > p.muted { margin: 0; font-size: 12px; }',
  '.card { background: transparent; border-radius: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }',
  '.stage { display: grid; grid-template-columns: var(--stage-cols); gap: 4px 14px; align-items: baseline; padding: 8px 10px; border-radius: 8px; background: var(--hov); }',
  '.stage .n { color: var(--muted); }',
  '.stage .what { min-width: 0; }',
  '.stage .what .lbl { font-size: 13px; color: var(--strong); text-transform: none; letter-spacing: 0; }',
  '.stage .expl { grid-column: 2 / -1; font-size: 12px; color: var(--lbl); min-width: 0; }',
  '.stage .expl .pg-rest { margin-left: 4px; }',
  '.stage .file, .stage .model { font-size: 12px; overflow-wrap: anywhere; }',
  '.stage .file { color: var(--dim); }',
  '.stage .nomodel { grid-column: 3 / -1; color: var(--muted); font-size: 12px; }',
  '.problem { grid-column: 2 / -1; font-size: 12px; color: var(--state-degraded); }',
  '.stage .pill { justify-self: start; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }',
  '.pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--chip); color: var(--dim); white-space: nowrap; }',
  '.pill.t-working { background: color-mix(in srgb, var(--state-working) 20%, var(--bg)); color: var(--state-working); }',
  '.pill.t-degraded { background: color-mix(in srgb, var(--state-degraded) 22%, var(--bg)); color: var(--state-degraded); }',
  '.list-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 4px 14px; align-items: center; padding: 8px 10px; border-radius: 8px; background: var(--hov); }',
  '.repo { display: grid; grid-template-columns: minmax(0, 1.1fr) minmax(0, 1.4fr) minmax(0, 0.9fr) minmax(0, 1.1fr); gap: 4px 14px; align-items: baseline; padding: 8px 10px; border-radius: 8px; background: var(--hov); }',
  '.repo .k { display: block; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); }',
  '.repo .v { font-size: 13px; overflow-wrap: anywhere; }',
  '.fellback .what2 { color: var(--state-degraded); }',
  '.stage[hidden], .list-row[hidden], .repo[hidden], .section[hidden] { display: none; }',
  '.actions { margin: 0; }',
  '.actions button { border-radius: 6px; padding: 6px 14px; background: var(--btn); color: var(--strong); }',
  '.actions button:hover, .actions button:focus-visible { background: var(--btnh); }',
  '@media (max-width: 640px) { .stage { grid-template-columns: 1.6rem minmax(0, 1fr); } .stage .file, .stage .model, .stage .pill, .stage .nomodel, .stage .expl, .problem { grid-column: 2; } .repo { grid-template-columns: minmax(0, 1fr); } }',
]);

function pill(label: string, tone: StateTone): string {
  return `<span class="pill${tone === 'none' ? '' : ` t-${tone}`}">${esc(label)}</span>`;
}

function stage(s: StageView, index: number): string {
  const what = `<div class="what"><span class="lbl">${esc(s.label)}</span></div>`;
  // 2: the explanation is its own row across the card; a long one shows its first sentence and folds the rest behind "More" (the Settings rows' pattern).
  const { lead, rest } = splitDescription(s.note);
  const expl = `<div class="expl"><span class="note">${esc(lead)}</span>${rest ? ` <button type="button" class="pg-more" data-more-step aria-expanded="false">More</button><span class="pg-rest" hidden>${esc(rest)}</span>` : ''}</div>`;
  const n = `<span class="n num">${index + 1}</span>`;
  if (!s.role) return `<div class="stage">${n}${what}<span class="nomodel">no model call</span>${expl}</div>`;
  const r = s.role;
  return [
    `<div class="stage" data-role="${esc(r.id)}" data-state="${r.state}">`,
    n,
    what,
    `<span class="file mono">${esc(r.file)}</span>`,
    `<span class="model mono">${esc(r.model)}</span>`,
    pill(r.stateLabel, r.tone),
    expl,
    r.problem ? `<span class="problem">${esc(r.problem)}</span>` : '',
    '</div>',
  ].join('');
}

/** The board's left index: the page's own sections (the board's ids) and the Advanced settings section. */
export const MECHANISM_GROUPS: readonly GroupSpec[] = [
  { id: 'dev', title: 'Dev mode', blurb: '' },
  { id: 'po', title: 'PO mode', blurb: '' },
  { id: 'else', title: 'Everywhere else', blurb: '' },
  { id: 'agents', title: 'Agents', blurb: '' },
  { id: 'repos', title: 'Repos', blurb: '' },
  { id: 'approvals', title: 'Approvals', blurb: '' },
  { id: 'advanced', title: 'Advanced', blurb: 'For tuning. The defaults are right for almost everyone.' },
];

/** The settings the page's Advanced section draws (`mechanismAdvancedDefs`), with the store the rows read. */
export interface MechanismSettings {
  defs: readonly SettingDef[];
  store: SettingsStore;
  extras?: SettingsExtras;
}

/** The board id of a mode section: `other` is "Everywhere else". */
const modeId = (id: string): string => (id === 'other' ? 'else' : id);

export function buildMechanismHtml(view: MechanismView, options?: UiOptions, settings?: MechanismSettings): string {
  const ui = resolveUi(options);
  const roster = `<section class="section" id="roster"><h3>Agent roster</h3><p class="muted">${esc(view.rosterNote)}</p>${
    view.roster.length === 0 ? '' : `<div class="card">${view.roster.map((r) => `<div class="list-row" data-roster-repo="${esc(r.repo)}"><span><span class="mono">${esc(r.repo)}</span> &rarr; <span class="mono">${esc(r.agent)}</span></span>${pill(r.tag, r.tag.startsWith('J.O.B.S') ? 'none' : 'working')}</div>`).join('')}</div>`
  }</section>`;
  const marker = view.exposed
    ? `<span class="mech-marker" role="status">${esc(view.marker)}</span>`
    : '<span class="mech-marker contained" role="status">Contained version: built-in, read-only</span>';
  const modes = view.modes
    .map((m) => `<section class="section pg-sec" id="g-${modeId(m.id)}" data-mode="${esc(m.id)}"><h3>${esc(m.title)}</h3><div class="card">${m.stages.map(stage).join('')}</div></section>`)
    .join('');
  const agents = `<section class="section pg-sec" id="g-agents"><h3>Agents</h3><div class="card">${view.agents
    .map((a) => `<div class="list-row" data-state="${a.state}"><span class="mono">${esc(a.file)}</span>${pill(a.stateLabel, a.tone)}</div>`)
    .join('')}</div></section>`;
  const repoRows = view.repos
    .map(
      (r) =>
        `<div class="repo" data-code="${r.local ? 'local' : 'coding-agent'}"><span><span class="k">Repo</span><span class="v mono">${esc(r.name)}</span></span><span><span class="k">Profile</span><span class="v mono">${esc(r.profile)}</span></span><span><span class="k">Model</span><span class="v mono">${esc(r.model)}</span></span><span><span class="k">Code is written by</span><span class="v">${esc(r.code)}</span></span></div>`,
    )
    .join('');
  const defaultRepo = view.defaultRepo ? ` Default repo: <span class="mono">${esc(view.defaultRepo)}</span>.` : '';
  const repos = `<section class="section pg-sec" id="g-repos"><h3>Repos &rarr; profile &rarr; model &rarr; code</h3><p class="muted">${esc(view.reposNote)}${defaultRepo}</p>${
    view.repos.length === 0 ? '' : `<div class="card">${repoRows}</div>`
  }</section>`;
  const approvals = `<section class="section pg-sec" id="g-approvals"><h3>Approvals and autonomous mode</h3><p class="muted">Every step that needs a person goes through one approval port. Guards are not approvals, so they hold in every mode.</p><div class="card">${view.approvals
    .map((a) => `<div class="list-row" data-approval="${esc(a.id)}" data-mode="${a.mode}"><span>${esc(a.label)}<br /><span class="muted">${esc(a.guard)}</span></span>${pill(a.modeLabel, a.tone)}</div>`)
    .join('')}</div></section>`;
  const modelRoles = view.modelRoles.length
    ? `<section class="section" id="model-roles"><h3>Model roles</h3><p class="muted">Each kind of work asks for its own Copilot model. The exact id is what Copilot really listed when it was probed; a missing development model is asked about, never swapped. These requests count against the Copilot budget. ${esc(view.summaryNote)}</p><div class="card">${view.modelRoles
        .map(
          (m) =>
            `<div class="list-row" data-model-role="${esc(m.role)}"><span><strong>${esc(m.role)}</strong> <span class="muted">${esc(m.purpose)}</span><br />wants <span class="mono">${esc(m.wanted)}</span>, resolved to <span class="mono">${esc(m.resolved)}</span>, ${m.requestsToday} request${m.requestsToday === 1 ? '' : 's'} today${m.reason ? `<br /><span class="what2">${esc(m.reason)}</span>` : ''}</span>${pill(m.stateLabel, m.tone)}</div>`,
        )
        .join('')}</div></section>`
    : '';
  const fell = view.fellBack.length
    ? `<section class="section" id="fellback"><h3>Fell back to built-in</h3><div class="card">${view.fellBack
        .map((w) => `<div class="list-row fellback"><span><span class="mono">${esc(w.file)}</span><br /><span class="what2">${esc(w.problem)}</span></span>${pill('not used', 'degraded')}</div>`)
        .join('')}</div></section>`
    : '';
  const sections: Record<string, SectionSpec> = {
    ...Object.fromEntries(view.modes.map((m) => [modeId(m.id), { count: m.stages.length }])),
    agents: { count: view.agents.length },
    repos: { count: view.repos.length },
    approvals: { count: view.approvals.length },
  };
  const advDefs = settings?.defs ?? [];
  const advanced = settings ? `<div id="settings">${renderGroups(advDefs, settings.store, settings.extras, '', MECHANISM_GROUPS.filter((g) => g.id === 'advanced'))}</div>` : '';
  const index = settings ? renderIndex(advDefs, settings.store, MECHANISM_GROUPS, sections) : renderIndex([], { read: () => ({ value: undefined, userSet: false, overridden: false }), write: async () => undefined }, MECHANISM_GROUPS, sections);
  const changed = settings ? advDefs.filter((d) => settings.store.read(d.key).userSet).length : 0;
  return documentShell({
    title: 'J.O.B.S Mechanism',
    ui,
    bodyClass: 'pg',
    extraStyles: [`<style>${PAGE_CSS}</style>`, SETTINGS_STYLE, EXTRA],
    body: [
      pageTopBar({ crumb: 'Mechanism', search: { placeholder: 'Search tools and files', id: 'filter' }, chips: changedChips(changed) }),
      '<div class="pg-body mc-body">',
      index,
      '<div class="pg-main">',
      '<header class="pg-panel mc-panel">',
      `  <div class="top"><h1>Mechanism</h1>${marker}</div>`,
      `  <p class="lead"><strong>${esc(view.headline)}.</strong> ${esc(view.detail)}</p>`,
      view.exposed ? '  <div class="actions"><button type="button" data-action="folder">Open exposed folder</button></div>' : '',
      '</header>',
      `  ${modes}`,
      `  ${agents}`,
      `  ${roster}`,
      `  ${repos}`,
      `  ${approvals}`,
      `  ${modelRoles}`,
      `  ${fell}`,
      `  ${advanced}`,
      '</div>',
      '</div>',
    ],
    script: [
      '    const vscode = acquireVsCodeApi();',
      ...SETTINGS_SCRIPT,
      ...rowFilterScript(".stage, .list-row, .repo", ".section"),
      "    document.body.addEventListener('click', (ev) => {",
      "      const more = ev.target && ev.target.closest && ev.target.closest('[data-more-step]');",
      "      if (more) { const rest = more.parentElement.querySelector('.pg-rest'); rest.hidden = !rest.hidden; more.textContent = rest.hidden ? 'More' : 'Less'; more.setAttribute('aria-expanded', String(!rest.hidden)); return; }",
      "      const id = ev.target && ev.target.getAttribute && ev.target.getAttribute('data-action');",
      "      if (id) vscode.postMessage({ type: 'action', id });",
      '    });',
    ],
  });
}
