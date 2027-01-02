// The one page chrome of every menu that is not the cockpit itself (Settings, the Setup Wizard, Agents, Mechanism). The user, 2026-10-22: every
// J.O.B.S menu must look like the cockpit: same tokens, chips, cards. The designs (design/2.1/*.dc.html) are drawn from the cockpit's tokens; this file
// restates them from the SAME places the cockpit takes its own: the editor's colours (`--vscode-*`, through theme.ts's --bg / --fg / --s1..s4) and the
// queue tones (--queue-green / --queue-yellow / --queue-blue / --state-fault), so a page here and the cockpit cannot drift apart.
//
//   page      = the side bar colour (what is behind the panels)         panel  = the editor colour (a rounded panel)
//   chip      = a 5 % tint of the foreground                            button = 9 %, selected = 14 %
//   needs-you = the amber tint of a Needs you card (--need)              tone   = green / amber / blue / red / grey, ONLY for state
//
// Class names are prefixed `pg-` so a page's own rules can never collide. No borders anywhere (`border: 0` is the only declaration the UI harness test
// allows). Free of `vscode`.

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

export const PAGE_CSS = `
body.pg { --pad: 12px; --page: var(--vscode-sideBar-background, var(--bg)); --panel: var(--bg); --chip: var(--s1); --btn: var(--s2); --btnh: var(--s3); --sel: var(--s3); --hov: var(--s1);
  --strong: var(--fg); --head: var(--fg); --lbl: var(--muted); --blue: var(--queue-blue); --green: var(--queue-green); --amber: var(--queue-yellow); --red: var(--state-fault); --grey: var(--dim);
  --need: color-mix(in srgb, var(--queue-yellow) 11%, var(--bg)); --need2: color-mix(in srgb, var(--queue-yellow) 17%, var(--bg)); --needt: color-mix(in srgb, var(--queue-yellow) 32%, var(--fg));
  --prim: var(--vscode-button-background, var(--s4)); --primh: var(--vscode-button-hoverBackground, var(--s4));
  margin: 0; padding: 0; background: var(--page); font-size: 13px; font-weight: 300; }
body.pg [hidden] { display: none !important; }
body.pg button { font: inherit; font-size: 13px; }
.pg-tg { --tone: var(--green); } .pg-ty { --tone: var(--amber); } .pg-tb { --tone: var(--blue); } .pg-tr { --tone: var(--red); } .pg-tn { --tone: var(--grey); }
.pg-lbl { font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--lbl); font-weight: 400; }
.pg-hint { color: var(--lbl); font-size: 12px; }
.pg-h1 { font-size: 20px; font-weight: 300; color: var(--head); margin: 0; }
.pg-chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: var(--chip); color: var(--fg); font-size: 12px; white-space: nowrap; border: 0; font-family: inherit; }
.pg-chip.pg-tb, .pg-chip.pg-tg, .pg-chip.pg-ty, .pg-chip.pg-tr { color: var(--tone); }
button.pg-chip { cursor: pointer; }
button.pg-chip:hover, button.pg-chip:focus-visible { background: var(--s3); outline: none; }
.pg-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--tone, var(--grey)); display: inline-block; }
.pg-btn { font: inherit; border: 0; border-radius: 6px; padding: 6px 14px; cursor: pointer; background: var(--btn); color: var(--strong); white-space: nowrap; }
.pg-btn:hover:not([disabled]), .pg-btn:focus-visible { background: var(--btnh); outline: none; }
.pg-btn[disabled] { opacity: 0.5; cursor: default; }
.pg-btnp { background: var(--prim); color: var(--vscode-button-foreground, var(--fg)); }
.pg-btnp:hover:not([disabled]), .pg-btnp:focus-visible { background: var(--primh); }
.pg-ghost { background: transparent; color: var(--fg); padding: 3px 10px; }
.pg-ghost:hover:not([disabled]), .pg-ghost:focus-visible { background: var(--hov); }
.pg-stop { background: color-mix(in srgb, var(--state-fault) 16%, var(--bg)); color: var(--state-fault); }
.pg-pill { font-size: 11px; padding: 2px 8px; border-radius: 999px; white-space: nowrap; color: var(--tone, var(--grey)); background: color-mix(in srgb, var(--tone, var(--grey)) 16%, var(--panel)); flex: none; }
.pg-panel { background: var(--panel); border-radius: 12px; }
.pg-bar { height: 4px; border-radius: 2px; background: var(--btn); overflow: hidden; }

/* the top bar: brand, the crumb back to the queue, a search box, the chips and the cog */
.pg-top { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 10px 16px; background: var(--panel); }
.pg-l { display: flex; align-items: center; gap: 10px; }
.pg-brand { font-weight: 600; letter-spacing: 0.08em; color: var(--strong); white-space: nowrap; }
.pg-crumb { display: flex; align-items: center; gap: 8px; color: var(--lbl); }
.pg-here { color: var(--strong); }
.pg-search { flex: 1 1 240px; min-width: 0; display: flex; align-items: center; gap: 8px; background: var(--chip); border-radius: 8px; padding: 6px 12px; color: var(--lbl); }
.pg-search:focus-within { background: var(--s2); }
.pg-search input { flex: 1; min-width: 0; background: transparent; border: 0; outline: 0; color: var(--strong); font: inherit; padding: 0; }
.pg-kbd { font-size: 11px; color: var(--lbl); white-space: nowrap; }
.pg-tbr { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.pg-cog { display: inline-flex; align-items: center; justify-content: center; background: transparent; color: var(--fg); border: 0; border-radius: 6px; padding: 5px 7px; cursor: pointer; }
.pg-cog:hover, .pg-cog:focus-visible, .pg-cog.on { background: var(--sel); outline: none; }
/* the cog is always lit on its own pages: the fill alone cannot say that the keyboard is on it */
.pg-cog:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.pg-body { display: flex; flex-wrap: wrap; gap: 12px; padding: 12px; align-items: flex-start; }

/* controls: a segmented choice, a switch, a stepper, a field */
.pg-seg { display: inline-flex; flex-wrap: nowrap; gap: 2px; background: var(--chip); border-radius: 8px; padding: 3px; flex: none; }
@media (max-width: 760px) { .pg-seg { flex-wrap: wrap; max-width: 100%; } }
.pg-seg button { border: 0; border-radius: 6px; padding: 3px 10px; background: transparent; color: var(--fg); font-size: 12px; cursor: pointer; }
.pg-seg button:hover:not(.on), .pg-seg button:focus-visible { background: var(--s2); outline: none; }
.pg-seg button.on { background: var(--sel); color: var(--strong); }
.pg-segp { border-radius: 999px; } .pg-segp button { border-radius: 999px; }
.pg-tgl { width: 34px; height: 20px; border-radius: 999px; background: var(--btn); position: relative; flex: none; border: 0; padding: 0; cursor: pointer; }
.pg-tgl:after { content: ""; position: absolute; top: 3px; left: 3px; width: 14px; height: 14px; border-radius: 50%; background: var(--lbl); transition: left 0.12s; }
.pg-tgl.on { background: color-mix(in srgb, var(--blue) 35%, var(--panel)); }
.pg-tgl.on:after { left: 17px; background: var(--blue); }
.pg-tgl.warn.on { background: color-mix(in srgb, var(--amber) 38%, var(--need)); }
.pg-tgl.locked { opacity: 0.45; cursor: not-allowed; }
.pg-tgl.warn.on:after { background: var(--amber); }
.pg-tgl:focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) { .pg-tgl:after { transition: none; } }
.pg-inp { background: var(--chip); border: 0; border-radius: 6px; padding: 5px 10px; color: var(--strong); font: inherit; font-size: 13px; min-width: 0; width: 100%; outline: none; }
.pg-inp:focus { background: var(--s2); }
.pg-step { display: inline-flex; align-items: center; background: var(--chip); border-radius: 6px; }
.pg-step b { font-weight: 400; padding: 3px 9px; color: var(--lbl); cursor: pointer; user-select: none; }
.pg-step b:hover { color: var(--fg); }
.pg-step input { width: 7ch; border: 0; background: transparent; color: var(--strong); text-align: center; padding: 3px 0; font: inherit; outline: none; -moz-appearance: textfield; appearance: textfield; }
.pg-step input.mono { font-family: 'IBM Plex Mono', var(--vscode-editor-font-family, ui-monospace), monospace; font-weight: 300; }
.pg-step input::-webkit-outer-spin-button, .pg-step input::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
.pg-step:focus-within { background: var(--s2); }

/* a row in a list of cards (agents, checks, the mechanism) and the sheet of the cog */
.pg-vrow { display: flex; gap: 12px; align-items: center; padding: 8px 10px; background: var(--hov); border-radius: 8px; flex-wrap: wrap; }
.pg-vrow .nm { flex: 1 1 180px; color: var(--strong); min-width: 0; }
.pg-vrow .dt { font-size: 11px; color: var(--lbl); flex: 1 1 200px; min-width: 0; }
.pg-sheet { display: flex; flex-direction: column; gap: 2px; padding: 6px; background: var(--panel); border-radius: 12px; box-shadow: 0 8px 24px color-mix(in srgb, var(--vscode-widget-shadow, currentColor) 38%, transparent); }
.pg-item { display: flex; gap: 12px; align-items: center; padding: 9px 12px; border-radius: 8px; cursor: pointer; background: transparent; border: 0; color: var(--fg); text-align: left; width: 100%; }
.pg-item:hover, .pg-item:focus-visible, .pg-item.on { background: var(--hov); outline: none; }
.pg-item .ic { width: 28px; height: 28px; border-radius: 8px; background: var(--chip); display: flex; align-items: center; justify-content: center; flex: none; color: var(--fg); }
.pg-item b { font-weight: 400; color: var(--strong); display: block; }
.pg-item small { color: var(--lbl); font-size: 12px; }
.pg-item .go { margin-left: auto; color: var(--lbl); }
.pg-hr { height: 1px; background: color-mix(in srgb, var(--fg) 10%, var(--panel)); margin: 3px 8px; }
`;

const ICON_SEARCH = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5 14 14"/></svg>';
export const ICON_COG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><circle cx="8" cy="8" r="2.2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"/></svg>';

export interface PageTop {
  /** The place the crumb names: "Settings", "Setup", "Agents", "Mechanism". */
  crumb: string;
  /** The search box: its placeholder and its id (the page's own script filters on it). */
  search?: { placeholder: string; id?: string };
  /** Chips before the cog, as markup. */
  chips?: string;
}

/** The top bar of a menu page: brand, `← Back / <crumb>`, a search box, optional chips, the cog (selected: it opened this page). */
export function pageTopBar(t: PageTop): string {
  return [
    '<header class="pg-top">',
    `<div class="pg-l"><span class="pg-brand">J.O.B.S</span><div class="pg-crumb"><button type="button" class="pg-btn pg-ghost" data-nav="queue" title="Back to the queue">← Back</button><span>/</span><span class="pg-here">${esc(t.crumb)}</span></div></div>`,
    t.search
      ? `<label class="pg-search">${ICON_SEARCH}<input type="search" ${t.search.id ? `id="${esc(t.search.id)}" ` : ''}placeholder="${esc(t.search.placeholder)}" aria-label="${esc(t.search.placeholder)}" autocomplete="off" spellcheck="false" /><span class="pg-kbd mono" data-kbd aria-hidden="true">Ctrl F</span></label>`
      : '<div class="pg-search-gap" style="flex: 1 1 240px"></div>',
    `<div class="pg-tbr">${t.chips ?? ''}<button type="button" class="pg-cog on" data-nav="config" aria-label="Configuration" title="Configuration: settings, setup, agents and the mechanism">${ICON_COG}</button></div>`,
    '</header>',
  ].join('');
}

/** The script every menu page shares: the crumb and the cog post `{type:'nav', to}`, Ctrl/Cmd+F focuses the search, and the key hint says Cmd on a Mac. */
export const PAGE_SCRIPT: string[] = [
  "    document.addEventListener('click', (e) => { const n = e.target.closest && e.target.closest('[data-nav]'); if (n) vscode.postMessage({ type: 'nav', to: n.getAttribute('data-nav') }); });",
  "    const searchBox = document.querySelector('.pg-search input');",
  "    document.querySelectorAll('[data-kbd]').forEach((k) => { if (/Mac|iPhone|iPad/i.test(navigator.platform || '')) k.textContent = '\\u2318 F'; });",
  "    window.addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f' && searchBox) { e.preventDefault(); searchBox.focus(); searchBox.select(); } });",
];

/** The search box of a list page: hides every row (`rowSelector`) whose text lacks the query, and a section whose rows are all hidden. */
export function rowFilterScript(rowSelector: string, sectionSelector: string): string[] {
  return [
    "    if (searchBox) searchBox.addEventListener('input', () => {",
    '      const q = searchBox.value.trim().toLowerCase();',
    `      document.querySelectorAll(${JSON.stringify(rowSelector)}).forEach((r) => { r.hidden = !!q && !r.textContent.toLowerCase().includes(q); });`,
    `      document.querySelectorAll(${JSON.stringify(sectionSelector)}).forEach((s) => { const rows = s.querySelectorAll(${JSON.stringify(rowSelector)}); s.hidden = !!q && rows.length > 0 && Array.from(rows).every((r) => r.hidden); });`,
    '    });',
  ];
}

/** What a menu page's host does with `{type:'nav', to}`: the command to run, with its argument, or undefined for anything else. */
export function navCommand(message: unknown): { command: string; arg?: unknown } | undefined {
  const m = message as { type?: unknown; to?: unknown } | null;
  if (!m || m.type !== 'nav') return undefined;
  if (m.to === 'queue') return { command: 'jobs.openCockpit' };
  if (m.to === 'config') return { command: 'jobs.openCockpit', arg: { config: true } };
  if (m.to === 'configureChat') return { command: 'jobs.configureInChat' };
  return undefined;
}
