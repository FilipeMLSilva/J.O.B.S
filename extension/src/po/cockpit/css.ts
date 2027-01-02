// The few classes the PO surface adds to the Dev cockpit's stylesheet. Exactly the "new in 2.3" rules of design/2.3/KIT.md (the generator's
// kit.css, `canvas-v23/kit/kit.css`), with the layout helpers the frames use. Nothing else: every other class the PO surface draws is a shipped one
// (cockpit/render.ts COCKPIT_CSS, cockpit/notifyRender.ts NOTIFY_CSS), except `.pg-inp` (ui/chrome.ts:76, which the cockpit page does not load; restated here with the
// cockpit's own tokens: --s1 for --chip, --fg for --strong). No colour literal: the eight tag hues are tokens (`--tag-1`..`--tag-8`) that
// ui/theme.ts defines per theme beside the state colours.

import { PENDING_CSS } from '../pending/render.js';
import { WATCH_CSS } from '../boards/render.js';

export const PO_CSS = `
/* 2.3.0 PO surface: project badge, count tile, label chip, picker, text diff, quick suggestions, layout helpers (design/2.3/KIT.md "new in 2.3") */
.proj { display: inline-flex; align-items: center; justify-content: center; flex: none; min-width: 26px; height: 22px; padding: 0 6px; border-radius: 6px; background: var(--s2); color: var(--fg); font-size: 11px; letter-spacing: 0.04em; font-family: 'IBM Plex Mono', var(--vscode-editor-font-family, ui-monospace), monospace; }
.proj.lg { min-width: 32px; height: 28px; font-size: 12px; border-radius: 8px; }
.tile { display: flex; flex-direction: column; gap: 2px; padding: 8px 10px; border-radius: 8px; background: var(--s1); min-width: 0; }
.tile .num { font-family: 'IBM Plex Mono', var(--vscode-editor-font-family, ui-monospace), monospace; font-size: 20px; line-height: 1.1; color: var(--tone, var(--fg)); }
.tile .lbl { font-size: 11px; line-height: 1.25; }
.u-g5 { container-type: inline-size; }
/* The Batch view: the drafts and "Shared by all" side by side, one under the other in a narrow pane; the six-tile summary; a draft row's checkbox */
.u-gtile { display: grid; grid-template-columns: repeat(auto-fit, minmax(84px, 1fr)); gap: 6px; container-type: inline-size; }
.kids { display: flex; flex-direction: column; gap: 2px; margin: 0 0 4px 16px; }
.kids .row.kid { padding-top: 4px; padding-bottom: 4px; }
.kids .row.kid .t { font-size: 12px; }
.kids .kidmore { align-self: flex-start; margin-left: 10px; }
.brow > summary input[type=checkbox] { flex: none; margin: 0 2px 0 0; align-self: center; }
.brow > summary { flex-wrap: nowrap; align-items: center; }
.brow > summary .gs { flex: 1 1 0; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.brow > summary .gt { white-space: nowrap; }
.u-row > .act { white-space: nowrap; flex: none; }
.brow > summary .rtype { margin-left: auto; flex: none; font-size: 12px; color: var(--dim); }
.brow > summary .rtype + .pill, .brow > summary .rtype + .pillbtn { margin-left: 0; }
.brow > summary .pill { margin-left: auto; cursor: default; min-width: 54px; box-sizing: border-box; text-align: center; }
/* A pill that does something (a row's Gap: to its question) is a real button with Dev's hover; a plain pill is not */
.pill.pillbtn { cursor: pointer; font: inherit; font-size: 11px; line-height: inherit; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tone, var(--dim)) 40%, transparent); }
.pill.pillbtn:hover, .pill.pillbtn:focus-visible { background: color-mix(in srgb, var(--tone, var(--dim)) 26%, var(--bg)); outline: none; }
/* 2.5.4 (the batch "in line with ... single US creation"): a selected row is Dev's selected row; the counts are one line of pills; the question card is compact;
   "Shared by all" sits in the What's left panel under its rows; the source step's decision is the same compact card */
.brow.sel > summary { background: color-mix(in srgb, var(--queue-blue) 9%, var(--s1)); }
.brow[open] > summary { margin-bottom: 4px; }
.bdrafts { display: flex; flex-direction: column; gap: 8px; }
.bsum { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin: 0; font-size: 12px; color: var(--dim); }
.bsel { min-height: 28px; }
.decision.dcompact { padding: 16px 20px; gap: 10px; }
.decision.dcompact .dq { font-size: 17px; line-height: 1.3; }
.cleft .bshared { display: flex; flex-direction: column; gap: 8px; padding: 10px 0 0; }
.cleft .bshared .ctitle { font-size: 12px; }
.bsource .u-g2 { gap: 10px; }
@container (max-width: 440px) { .tile { padding: 8px 6px; } .tile .lbl { font-size: 10px; letter-spacing: 0.02em; } }
.diff { display: flex; flex-direction: column; border-radius: 8px; overflow: hidden; background: var(--s1); font-family: 'IBM Plex Mono', var(--vscode-editor-font-family, ui-monospace), monospace; font-size: 12px; }
.diff div { padding: 2px 12px; white-space: pre-wrap; color: var(--dim); }
.diff .a, .diff .d { background: color-mix(in srgb, var(--tone, var(--dim)) 16%, var(--bg)); color: var(--fg); }
.quick { display: flex; flex-wrap: wrap; gap: 6px; }
.pick { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; width: 100%; min-height: 30px; padding: 4px 8px 4px 10px; border: 0; border-radius: 6px; background: var(--s1); color: var(--fg); font: inherit; font-size: 13px; text-align: left; cursor: pointer; }
.pg-inp { background: var(--s1); border: 0; border-radius: 6px; padding: 5px 10px; color: var(--fg); font: inherit; font-size: 13px; min-width: 0; width: 100%; outline: none; }
.pg-inp:focus { background: var(--s2); }
.pick.one { flex-wrap: nowrap; }
.pick.one .pv { min-width: 0; flex: 0 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pick.one .k, .pick.one .u-end { flex: none; }
.pick:hover { background: var(--s2); }
.pick.open { background: var(--s2); box-shadow: 0 0 0 2px var(--queue-blue); }
.pick .chip { display: inline-flex; align-items: center; gap: 4px; background: var(--s3, var(--s2)); color: var(--fg); }
.pick[disabled] { cursor: default; }
.lab .x { display: inline-flex; align-items: center; cursor: pointer; opacity: 0.8; }
.lab .x:hover { opacity: 1; }
.u-pad { padding: 12px; }
/* picker list: the .menu with a key column and a check on the chosen options (several for a multi-select), and the Create template's open sections (design/2.3/KIT.md "context menu", "picker") */
.menu { position: absolute; z-index: 10; display: flex; flex-direction: column; min-width: 200px; padding: 4px; background: var(--bg); border-radius: 8px; box-shadow: 0 8px 24px color-mix(in srgb, var(--vscode-widget-shadow, currentColor) 38%, transparent); }
.menu .mi { display: flex; align-items: center; gap: 8px; text-align: left; background: transparent; border: 0; color: var(--fg); padding: 6px 10px; border-radius: 6px; cursor: pointer; font-size: 12px; width: 100%; }
.menu .mi:hover { background: var(--s1); }
.menu .mi[disabled] { color: var(--muted); cursor: default; }
.menu .hr { height: 1px; background: color-mix(in srgb, var(--fg) 10%, var(--bg)); margin: 3px 8px; }
.menu .mi .k { flex: none; min-width: 56px; font-size: 12px; color: var(--dim); }
.menu .mi .ck { margin-left: auto; color: var(--queue-blue); display: inline-flex; }
.menu .mi.on { background: color-mix(in srgb, var(--queue-blue) 9%, var(--s1)); }
.menu .mlbl { padding: 4px 10px 2px; }
/* The in-page picker (po/cockpit/picker.ts): a long list scrolls inside it, a multi-choice option has a checkbox (the .cbox tokens), Apply under it; "Loading…" in the box while the lists are read */
.menu .mopts { display: flex; flex-direction: column; max-height: 240px; overflow-y: auto; }
/* An open picker list floats (the page script fixes it at its box): above every panel, scrolling inside itself; nothing in the flow moves */
.u-rel > .menu.float { z-index: 60; overflow-y: auto; box-sizing: border-box; }
.menu .mi:focus-visible { background: var(--s1); outline: 1px solid var(--queue-blue); outline-offset: -1px; }
.menu .mi .cbx { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 14px; height: 14px; border-radius: 3px; box-shadow: inset 0 0 0 1.5px var(--muted); color: transparent; }
.menu .mi .cbx svg { width: 11px; height: 11px; }
.menu .mi.on .cbx { background: var(--queue-blue); box-shadow: none; color: var(--bg); }
.menu .mfoot { padding: 4px 6px 2px; }
.pick .pload { flex: none; font-size: 11px; color: var(--muted); }
/* An edge case's state, one segmented control (Dev's .segmode) on its row: the track stands out from the row's own fill */
.rows li:has(.segmark) { align-items: center; }
.rows li:has(.segmark) .rt { flex: 1 1 200px; min-width: 0; }
.rows li .segmark { flex: none; margin-left: auto; background: var(--bg); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fg) 14%, transparent); }
.rows li .segmark button.on { background: var(--s3); color: var(--fg); }
/* A question J.O.B.S asks in the page (cockpit/pageAsk.ts) is Dev's decision card; its list sits in the card (not a popover): searchable, scrolling inside it */
.askcard .askmenu { position: static; z-index: auto; box-shadow: none; min-width: 0; }
.askcard .askfind { padding: 2px 2px 6px; }
.askcard .askfind .pg-inp, .askcard .askin { width: 100%; box-sizing: border-box; }
.askcard .askmenu .mopts { max-height: 280px; }
.askcard .askmenu .mi .m { margin-left: auto; font-size: 11px; color: var(--dim); }
.askcard .ask-detail { white-space: normal; }
/* A question card keeps Dev's gap between focus cards (12px) to what follows it and to the next
   question; inside, Dev's decision card gap and its button row */
.askcard { margin: 0 0 12px; }
.askcard > .row-actions { gap: 8px; margin-top: 2px; }
.pick .ph { color: var(--muted); }
.pick svg { color: var(--muted); }
.t1 { --tg: var(--tag-1); } .t2 { --tg: var(--tag-2); } .t3 { --tg: var(--tag-3); } .t4 { --tg: var(--tag-4); } .t5 { --tg: var(--tag-5); } .t6 { --tg: var(--tag-6); } .t7 { --tg: var(--tag-7); } .t8 { --tg: var(--tag-8); }
.lab { display: inline-flex; align-items: center; gap: 4px; font-size: 11px; color: var(--tg, var(--dim)); background: color-mix(in srgb, var(--tg, var(--dim)) 16%, var(--bg)); border-radius: 999px; padding: 2px 8px; white-space: nowrap; }
.ld { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--tg, var(--dim)); display: inline-block; }
.u-row { display: flex; align-items: center; gap: 8px; min-width: 0; }
.u-col { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.u-col6 { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.u-col12 { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.u-wrap { flex-wrap: wrap; }
.u-grow { flex: 1; min-width: 0; }
.u-end { margin-left: auto; }
.u-g2, .u-g4, .u-g5 { display: grid; gap: 10px; min-width: 0; }
.u-g2 { grid-template-columns: repeat(2, minmax(0, 1fr)); } .u-g4 { grid-template-columns: repeat(4, minmax(0, 1fr)); } .u-g5 { grid-template-columns: repeat(5, minmax(0, 1fr)); }
.u-rel { position: relative; }
.stage.tone-blue i, .stage.tone-yellow i, .stage.tone-green i, .stage.tone-red i, .stage.tone-grey i { background: var(--tone); }
.stage.tone-blue, .stage.tone-yellow, .stage.tone-green, .stage.tone-red, .stage.tone-grey { color: var(--tone); }
.dcard.sel { box-shadow: 0 0 0 2px var(--queue-blue); }
@media (max-width: 760px) { .u-g2 { grid-template-columns: minmax(0, 1fr); } .u-g4 { grid-template-columns: repeat(2, minmax(0, 1fr)); } .u-g5 { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
/* The Overview at small widths. The pane the cards sit in (the cockpit's own width, often a side panel in a wide window) decides, not the window's
   @media: two cards per row while it has room, one card per row at the full width below 560 px (the pane scrolls vertically), and the five counters wrap to a
   second row instead of cutting a label ("BACKLOG", "IN PROGRESS"). Layout only: the kit's tokens and classes, nothing new drawn. */
.focus[data-view="overview"] { container-type: inline-size; }
.focus[data-view="overview"] .u-g2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.focus[data-view="overview"] .u-g5 { grid-template-columns: repeat(auto-fit, minmax(96px, 1fr)); }
.focus[data-view="overview"] .tile .lbl { overflow-wrap: normal; word-break: keep-all; }
@container (max-width: 560px) { .focus[data-view="overview"] .u-g2 { grid-template-columns: minmax(0, 1fr); } }
/* close-out: the toggle (ui/chrome.ts .pg-tgl, KIT.md "Toggle"), which the cockpit page does not load: the PO autonomy page's six switches rendered as six identical grey pills, an ON switch
   looking OFF (found in the real window). Restated with the cockpit's tokens: --s2 for --btn, --muted for --lbl, --queue-blue for --blue. */
.pg-tgl { width: 34px; height: 20px; border-radius: 999px; background: var(--s2); position: relative; flex: none; border: 0; padding: 0; cursor: pointer; }
.pg-tgl:after { content: ""; position: absolute; top: 3px; left: 3px; width: 14px; height: 14px; border-radius: 50%; background: var(--muted); transition: left 0.12s; }
.pg-tgl.on { background: color-mix(in srgb, var(--queue-blue) 35%, var(--bg)); }
.pg-tgl.on:after { left: 17px; background: var(--queue-blue); }
.pg-tgl[disabled] { opacity: 0.55; cursor: default; }
.pg-tgl:focus-visible { outline: 2px solid var(--queue-blue); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) { .pg-tgl:after { transition: none; } }
/* The Overview's header stays on one line (the heading, the count line that gives way, the filter that shrinks, Sort, New batch, New ticket); a narrow
   window shows one column, so it gets a button each way between the tracker and the Overview */
.narrow-only { display: none; }
@media (max-width: 760px) { .narrow-only { display: inline-flex; align-self: flex-start; } .queue > .narrow-only { margin: 0 0 8px 2px; } }
.ovh { flex-wrap: nowrap; }
.ovh .ft { flex: none; white-space: nowrap; }
.ovh .ovm { flex: 0 1 auto; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ovh .u-grow { flex: 1 1 0; min-width: 0; }
.ovh .pg-inp { flex: 0 1 150px; width: 150px; min-width: 84px; }
.ovh .act, .ovh .fchip { flex: none; white-space: nowrap; }
@media (max-width: 760px) { .ovh { flex-wrap: wrap; } .ovh .u-grow { flex-basis: 20px; } } /* after the one-line rule, or it never counts and the last button is cut */
/* Sort is a dropdown (its menu hangs under the chip, right-aligned); an icon in a button sits on the label's centre line, not its baseline */
.sortpick { flex: none; display: inline-flex; }
.sortmenu { top: calc(100% + 4px); right: 0; }
.sortmenu .mi { white-space: nowrap; }
.bhead .fchip, .ovh .fchip, .sortpick .fchip { border-radius: 6px; }
.menu.sortmenu { border-radius: 6px; }
.menu.sortmenu .mi { border-radius: 4px; }
.act > svg { vertical-align: -0.125em; }
/* the focus panel's tabs stay on one line too (they scroll sideways before they wrap; a narrow window may wrap them) */
@media (min-width: 761px) { .tabscard .tabs { flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; } .tabscard .tab { flex: none; white-space: nowrap; } }
.tray:has(.tip) .tlist { max-height: 350px; }
/* The tray's line in PO mode, as the frame draws it: project badge, key, what happened, the ticket's pill, the age; the ticket's title under it */
.ti.tip { align-items: flex-start; padding: 7px 10px; }
.ti.tip .dot { margin-top: 9px; }
.ti.tip .proj { margin-top: 1px; }
.ti.tip .tb { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.ti.tip .tl { display: flex; align-items: baseline; gap: 8px; min-width: 0; }
.ti.tip .tl .w { flex: 1 1 0; min-width: 0; color: var(--fg); }
.ti.tip .tl .pill { flex: none; color: var(--dim); background: var(--s3); font-size: 11px; padding: 0 7px; }
.ti.tip .sub { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ti.tip .a { margin-top: 2px; }
/* The Board. Five columns that stay five (a narrow pane scrolls the board sideways, it never re-flows the stages); the card is a queue row in an s1 shell; the menu has its reason line. */
.bscroll { overflow-x: auto; padding-bottom: 4px; min-width: 0; max-width: 100%; }
.focus[data-view="board"] { min-width: 0; }
.bcols, .bgrid5 > * { min-width: 0; }
.bscroll:has([data-board-menu]) { padding-bottom: 300px; }
.binner { min-width: 720px; display: flex; flex-direction: column; gap: 10px; }
.bgrid5 { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; min-width: 0; }
.bcols { margin-top: 6px; }
.bcol { display: flex; flex-direction: column; gap: 6px; padding: 8px; border-radius: 12px; background: var(--bg); min-width: 0; min-height: 96px; }
.bcard { display: flex; flex-direction: column; gap: 6px; padding: 8px 10px; border-radius: 8px; background: var(--s1); min-width: 0; }
.bcard:hover { background: var(--s2); }
.bcard:focus-visible { outline: 2px solid var(--queue-blue); outline-offset: 1px; }
.bcard.sel { background: color-mix(in srgb, var(--queue-blue) 9%, var(--s1)); box-shadow: 0 0 0 2px var(--queue-blue); }
.bcard .rk { display: flex; gap: 8px; align-items: center; white-space: nowrap; min-width: 0; }
.bcard .k { flex: none; font-size: 12px; color: var(--fg); }
.bcard .m { flex: 1; min-width: 0; text-align: right; font-size: 11px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; }
.bcard .t { color: var(--fg); line-height: 1.35; overflow-wrap: anywhere; cursor: pointer; }
.bcard .t:hover { text-decoration: underline; }
.bcard .act, .bcard .u-row > .act { white-space: normal; text-align: left; flex: 0 1 auto; min-width: 0; }
.bcard .pill { white-space: normal; }
.bcard.ghost { box-shadow: none; background: transparent; outline: 1.5px dashed var(--state-fault); outline-offset: -1.5px; }
.bcard.ghost .k, .bcard.ghost .t { color: var(--muted); }
.menu .why { margin: -2px 10px 4px; font-size: 11px; color: var(--queue-yellow); max-width: 260px; white-space: normal; }
.menu .mi[disabled]:hover { background: transparent; }
.menu .mi .go { margin-left: auto; color: var(--muted); }
.menu .mi .k { flex: none; min-width: 56px; }
/* the Board's chosen filter chips are blue; the shipped .fchip.on (Dev's Notifications filter) stays KIT.md's --s3, so this is scoped to the Board */
.focus[data-view="board"] .fchip.on { background: color-mix(in srgb, var(--queue-blue) 14%, var(--s1)); color: var(--queue-blue); }
/* The Board's header stays on one line down to ~740 px (the project switcher shrinks, the "Swimlanes" word goes first; "Assignee: anyone" never wraps).
   A narrow window (one column) reads the Board without sideways scroll: the five stages stack, each column carries its own stage name, empty ones are left out. */
.bhead { flex-wrap: nowrap; container-type: inline-size; }
.bhead .bsw { flex: 0 1 210px; min-width: 120px; }
.bhead .lbl, .bhead .pg-seg, .bhead .fchip, .bhead .act { flex: none; white-space: nowrap; }
.bhead .u-grow { flex: 1 1 0; min-width: 0; }
@container (max-width: 820px) { .bhead .lbl { display: none; } }
@media (max-width: 760px) {
  .bhead { flex-wrap: wrap; }
  /* the project Board only: a watched board keeps every column and scrolls sideways in its own frame */
  .focus[data-view="board"] .binner { min-width: 0; }
  .focus[data-view="board"] .bscroll { overflow-x: visible; }
  .focus[data-view="board"] .bgrid5 { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .focus[data-view="board"] .binner > ol.bgrid5 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
  .focus[data-view="board"] .binner > div.bgrid5 { display: none; }
  .focus[data-view="board"] .bcol:not(:has(.bcard)) { display: none; }
  .focus[data-view="board"] .bcol[data-title]::before { content: attr(data-title); font-size: 11px; letter-spacing: 0.04em; text-transform: uppercase; color: var(--muted); padding: 0 2px; }
}
/* PO on Dev's spacing. The Board's status lines are one stack of one size (working blue, said plain, Jira's problem yellow), its columns sit in a card like
   every Dev card (18 x 20 padding, 12 gap), and its empty state is a quiet line in that card, not text floating between gaps. */
.bstatus { display: flex; flex-direction: column; gap: 6px; }
.bstatus .busy, .bstatus .msg, .bstatus .caution { margin: 0; padding: 7px 12px; border-radius: 8px; font-size: 12.5px; line-height: 1.4; }
.bstatus .msg { background: var(--s1); color: var(--fg); }
.focus[data-view="board"] [data-bulk] { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
.bstatus .busy { background: color-mix(in srgb, var(--queue-blue) 10%, var(--bg)); }
.bcard-shell { padding: 14px 16px; gap: 10px; }
.bcard-shell .binner { gap: 8px; }
.bcard-shell .bcol { background: var(--s1); }
.bcard-shell .bcard { background: var(--bg); }
.bcard-shell .bcard:hover { background: var(--s2); }
.bempty { padding: 18px 12px; text-align: center; border-radius: 8px; background: var(--s1); }
.focus[data-view="board"] { gap: 12px; }
/* "Ready to develop?" lines: the label, its state in words under it, and its way to close it under that, all in the one row (Dev's phase row) */
.phase.dor { flex-direction: row; align-items: flex-start; flex-wrap: nowrap; gap: 10px; padding: 9px 12px; } /* the dot beside its words: a plain .phase is a column */
.phase.dor > .dot { margin-top: 5px; }
.phase.dor .dor-b { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.phase.dor .pl { flex: none; }
.phase.dor .pd { margin: 0; font-size: 12px; color: var(--muted); }
.phase.dor .dor-fix { margin-top: 6px; }
.phase.dor .dor-fix .note2 { margin: 0; }
.phase.dor .dor-fix .act { flex: none; }
[data-dor] .phases { gap: 4px; }
${PENDING_CSS}
${WATCH_CSS}
.note.md.ticket-text { max-height: none; overflow: visible; background: transparent; padding: 2px 4px 8px; font-size: 0.92rem; }
.note.md.ticket-text h1, .note.md.ticket-text h2, .note.md.ticket-text h3, .note.md.ticket-text h4 { margin: 16px 0 6px; font-size: 1rem; font-weight: 600; color: var(--fg); }
.note.md.ticket-text > :first-child { margin-top: 0; }
.adiff > summary { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; list-style: none; cursor: pointer; border-radius: 6px; }
.adiff > summary::-webkit-details-marker { display: none; }
.adiff > summary .rt { text-decoration: underline dotted color-mix(in srgb, var(--dim) 55%, transparent); text-underline-offset: 3px; }
.adiff > summary:hover .rt, .adiff[open] > summary .rt { color: var(--fg); }
.adiff[open] > summary { margin-bottom: 6px; }
.adiff > .diff, .adiff > .adiff-h, .adiff > .ticket-text { margin-left: 56px; }
.adiff .diff { max-height: 360px; overflow-y: auto; }
.adiff .diff .g { color: var(--muted); font-style: italic; }
.adiff .diff .dl { display: inline-block; min-width: 64px; font-size: 11px; color: var(--muted); }
.adiff-h { gap: 10px; margin-bottom: 4px; }
/* An Activity row that opens (a change, a long comment) lines up with the others: the tag at the far right, like History, and the whole row is the click */
.rows.feed li:has(> .adiff) { display: block; padding: 0; }
.rows.feed li > .adiff { width: 100%; }
.rows.feed .adiff > summary { flex-wrap: nowrap; gap: 4px 12px; padding: 4px 6px; margin: 0 -6px; border-radius: 6px; }
.rows.feed .adiff > summary:hover, .rows.feed .adiff > summary:focus-visible { background: var(--s2); outline: none; }
.rows.feed .adiff > summary .rt { flex: 1 1 auto; min-width: 0; }
.rows.feed .adiff > summary .chip { flex: none; }
.rows.feed .adiff[open] > summary { margin-bottom: 0; }
.rows.feed .adiff > .diff, .rows.feed .adiff > .adiff-h, .rows.feed .adiff > .ticket-text { margin: 4px 0 0 56px; }
.rows.feed .adiff[open] { padding-bottom: 6px; }
/* A PO button is Dev's .act (its size, padding, radius, weight and
   colours); .oa only lines an icon up with the label */
.act.oa { display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
.act.oa svg { flex: none; }
.row-actions .oa-gap { flex: 1 1 auto; min-width: 8px; }
.tl-md p { margin: 0 0 4px; } .tl-md ul, .tl-md ol { margin: 2px 0 4px; padding-left: 20px; } .tl-md code { font-size: 0.88em; padding: 1px 4px; border-radius: 4px; background: var(--s2); }
/* The Create view: compact sections, Details in one row */
.focus[data-view="create"] .decision { padding: 16px 20px; gap: 10px; }
.ctemplate { display: flex; flex-direction: column; gap: 10px; }
.ctemplate .tgroup > summary { padding: 6px 10px; }
.ctemplate .cbody { display: flex; flex-direction: column; gap: 8px; min-width: 0; padding: 2px 10px 10px; }
.ctemplate .decision.sug { padding: 10px 12px; }
.ctemplate .dgrid { gap: 8px; }
[data-po-gap] { scroll-margin-top: 16px; scroll-margin-bottom: 16px; }
/* Sentence-case labels; the issue type beside the title; each section a framed card
   with ONE header line (name, question or value, Suggest, the state pill); a Done section closed shows its value, open shows its field (never both); lists
   with their add box on one row; boxes that grow with their text; the Definition of Ready folded into the strip as one line that opens */
/* One label style on every PO page (the board, the boards, a batch, New ticket's source, the Overview, a ticket, a draft): sentence case */
.focus[data-view="create"] .lbl, [data-po-template] .lbl, .focus[data-view="focus"] .lbl, .focus[data-view] .lbl { text-transform: none; letter-spacing: 0; font-size: 12px; }
.ftrow { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; min-width: 0; }
.ftrow .wty { flex: none; }
[data-po-template] { display: flex; flex-direction: column; gap: 6px; }
[data-po-template] .tgroup, .csec { margin: 0; box-shadow: 0 0 0 1px color-mix(in srgb, var(--fg) 8%, transparent); }
[data-po-template] .tgroup > summary, .csec > .csec-h { display: flex; flex-wrap: nowrap; align-items: center; gap: 10px; min-height: 38px; box-sizing: border-box; padding: 6px 10px 6px 12px; }
[data-po-template] .tgroup .gt, .csec > .csec-h .gt { flex: none; font-size: 13px; font-weight: 600; color: var(--fg); }
[data-po-template] .tgroup > summary .gs, .csec > .csec-h .gs { flex: 1 1 auto; min-width: 0; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--dim); }
[data-po-template] .tgroup > summary .gv { color: var(--fg); }
[data-po-template] .tgroup:not([open]) > summary .gq:has(+ .gv), [data-po-template] .tgroup[open] > summary .gv { display: none; }
[data-po-template] .tgroup > summary .chip, .csec > .csec-h .chip, [data-po-template] .tgroup > summary .pill, .csec > .csec-h .pill { flex: none; min-width: 54px; box-sizing: border-box; text-align: center; }
[data-po-template] .cbody, .csec > .cbody { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 2px 12px 12px 34px; }
[data-po-template] .cbody .rows, .csec > .cbody .rows { margin: 0; }
[data-po-template] .cbody .rows li, .csec > .cbody .rows:not(.feed) li { align-items: center; background: var(--bg); }
[data-po-template] .vtext, [data-po-template] .cbody > .pg-inp, [data-po-template] .cadd .pg-inp, [data-po-template] .pick { background: var(--bg); }
[data-po-template] .vtext:focus, [data-po-template] .cbody > .pg-inp:focus, [data-po-template] .pick:hover, [data-po-template] .pick.open { background: var(--s2); }
.cadd { align-items: flex-start; flex-wrap: wrap; gap: 8px; }
.cadd .vtext { flex: 1 1 260px; width: auto; }
.cadd > .act { flex: none; }
.vtext[data-grow] { resize: none; overflow: hidden; }
/* What's left is the board's Needs-you sidecar (.wb-body / .wb-side, sticky; above the sections
   below 900 px): its actions on top (the page's one primary on the right), a row per gap like a queue row, then the open checks with their own fixes */
.cwrap { gap: 12px; }
.cmain { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.cleft { gap: 10px; overflow-y: auto; }
.cleft-acts { gap: 6px; flex-wrap: wrap; } /* Two buttons that do not fit side by side (Linux fonts are wider) stack instead of running past the row */
.cleft .list { gap: 12px; overflow: visible; }
.cleft .grp h3 { text-transform: none; letter-spacing: 0; font-size: 12px; color: var(--dim); }
.cleft .row .t { color: var(--fg); }
.cleft .row .dot.tone-grey { background: var(--muted); }
.cleft .row .m { display: block; }
.cleft .row .p .pill { min-width: 54px; box-sizing: border-box; text-align: center; }
.cleft .gready { margin: 0; padding: 0 10px; font-size: 12px; color: var(--fg); }
.cleft .phases { gap: 6px; }
.cleft .phase.dor { padding: 8px 10px; }
.cleft .phase.dor .pg-inp { background: var(--bg); }
.cleft .phase.dor:focus { outline: 1px solid var(--queue-blue); outline-offset: -1px; }
/* A Jira ticket's page in the creation page's parts: "Ready to develop?" in the same focus panel
   (its summary and next step on top, the checks that hold folded), the tab's content a section card, and Activity / Decisions / Evidence one row style */
.csec { border-radius: 8px; background: var(--s1); }
.csec > .cbody { padding-left: 12px; }
.csec > .csec-h .chip { color: var(--tone, var(--dim)); background: color-mix(in srgb, var(--tone, var(--dim)) 14%, var(--bg)); }
.csum { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 13px; color: var(--fg); }
.rows.feed li.lrow { align-items: baseline; flex-wrap: nowrap; gap: 4px 12px; font-size: 13px; }
.lrow .tm { flex: none; }
.lrow .lw { flex: none; width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--fg); font-size: 12.5px; }
.lrow .rt { flex: 1 1 auto; min-width: 0; color: var(--dim); }
.lrow > .chip, .lrow .adiff > summary .chip { flex: none; margin-left: auto; }
/* A running button spins and is off (Dev's disabled look); the part being written shows Dev's running blue as a thin line; the step being worked on runs in the
   page's steps bar. Still with reduced motion. */
/* The spinner, the running line and their motion are the shared ones (ui/busy.ts); only the running step's line is placed here */
@media (prefers-reduced-motion: no-preference) { .stage.running i::after { animation: jobs-line 1.2s ease-in-out infinite; } }
.stage.running i { position: relative; overflow: hidden; }
.stage.running i::after { content: ''; position: absolute; top: 0; bottom: 0; left: 0; width: 30%; border-radius: 2px; background: var(--queue-blue); }
.stage.running { color: var(--queue-blue); }
.stage.running i { background: color-mix(in srgb, var(--queue-blue) 30%, var(--s3)); }
/* the What's left panel: its title, one status line, its actions one width (Dev-size), a row per thing left (Dev's progress row) with its name a jump */
.ctitle { margin: 0; font-size: 13px; font-weight: 600; color: var(--fg); }
.cleft-acts > .act { flex: 1 1 auto; min-width: min-content; max-width: 100%; white-space: nowrap; }
.hrow .hhead { display: flex; align-items: center; gap: 8px; min-width: 0; }
.hrow .hhead .pill { margin-left: auto; min-width: 54px; box-sizing: border-box; text-align: center; }
.hrow .dor-fix { display: flex; flex-direction: column; align-items: stretch; gap: 6px; }
.hrow .dor-fix > .act { align-self: flex-start; }
/* A panel row's content wraps inside it: the title shrinks and wraps beside its pill, every child stays within the
   row (min-width 0, no wider than the row), long words and keys break, buttons and the reason box keep to the row's width */
.cleft { min-width: 0; }
.cleft .list, .cleft .phases { min-width: 0; }
.hrow .hhead .pl { flex: 1 1 auto; min-width: 0; white-space: normal; overflow-wrap: anywhere; }
.hrow .hhead .pill { flex: none; }
.hrow .dor-b > *, .hrow .dor-fix > *, .hrow .dor-fix .u-row > * { min-width: 0; max-width: 100%; box-sizing: border-box; }
.hrow .dor-fix .u-row { flex-wrap: wrap; }
.hrow .dor-fix .act { white-space: normal; text-align: left; overflow-wrap: anywhere; }
.hrow .dor-fix .pg-inp { min-width: 0; width: 100%; }
.cleft .bshared .u-rel, .cleft .bshared .pick { min-width: 0; max-width: 100%; box-sizing: border-box; }
.cleft .note2, .cleft .pd, .cleft .csum span { overflow-wrap: anywhere; min-width: 0; }
/* The one PO breadcrumb (crumb.ts): Dev's .crumb, on its own line above the header card, its left edge on the cards' content edge (their 20px padding) */
/* The PO Research part of the description, as it will be written (its line breaks kept, the page's font) */
.wb-desc { white-space: pre-wrap; font: inherit; margin: 4px 0 0; padding: 8px 10px; border-radius: 8px; background: var(--s1); }
.pcrumb { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-height: 28px; margin: 0; padding: 0 20px; font-size: 13px; color: var(--muted); }
.pcrumb .pcb { display: inline-flex; align-items: center; gap: 6px; padding: 4px 6px; border-radius: 6px; font: inherit; color: var(--dim); }
.pcrumb > .pcb:first-child { margin-left: -6px; }
.pcrumb .pcb:hover, .pcrumb .pcb:focus-visible { color: var(--fg); background: var(--s1); outline: none; }
.pcrumb .psep { color: var(--muted); }
.pcrumb .here { color: var(--fg); overflow-wrap: anywhere; min-width: 0; }
.pcrumb .pstat, .pcrumb .wb-calm { color: var(--dim); font-size: 13px; }
/* The creation page, a batch and its tickets, New
   ticket's source and a Jira ticket on Dev's measures. Every card's content starts 20px in (the What's left panel too, so its edge is the header's); 12px
   between cards; a button row is one height; a field is Dev's control height (30px, 13px text, a lighter fill when focused); a picker's value keeps to
   its line beside the chevron, and a Details row is four pickers or two, never a squeezed four; a numbered row numbers in Dev's criteria column; a row's
   controls drop under its text when the column is narrow; tabs wrap like Dev's instead of hiding the last ones. */
.cleft { padding: 18px 20px; }
:is(.focus[data-view="create"], .focus[data-view^="batch"], .focus[data-view="focus"]) .fbtns { align-items: stretch; }
:is(.focus[data-view="create"], .focus[data-view^="batch"], .focus[data-view="focus"]) .bar .stage > span { padding-right: 6px; }
:is(.focus[data-view="create"], .focus[data-view^="batch"], .focus[data-view="focus"]) .pg-inp, .askcard:has(~ .focus[data-view]) .pg-inp { min-height: 30px; padding: 6px 10px; }
:is(.focus[data-view="create"], .focus[data-view^="batch"]) .vtext { font-size: 13px; padding: 6px 10px; border-radius: 6px; }
:is(.focus[data-view="create"], .focus[data-view^="batch"]) .vtext:focus { outline: none; background: var(--s2); }
[data-po-template] .tgroup > summary .act, .csec > .csec-h .act { flex: none; white-space: nowrap; }
[data-po-template] .cbody .rows .tm { width: 18px; }
[data-po-template] .cbody .rows li:not(:has(.segmark)) { flex-wrap: nowrap; }
[data-po-template] .cbody .rows li:not(:has(.segmark)) .rt { flex: 1 1 auto; }
:is(.focus[data-view="create"], .focus[data-view^="batch"], .focus[data-view="focus"]) .pick:not(:has(.lab, .chip)) { flex-wrap: nowrap; }
:is(.focus[data-view="create"], .focus[data-view^="batch"], .focus[data-view="focus"]) .pick:not(:has(.lab, .chip)) > span:not(.u-end, .pload) { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.csec .pick { background: var(--bg); }
.csec .pick:hover, .csec .pick.open { background: var(--s2); }
:is([data-po-template], .csec) .u-g4 { grid-template-columns: repeat(auto-fill, minmax(clamp(calc(25% - 8px), (600px - 100%) * 999, calc(50% - 6px)), 1fr)); }
:is([data-po-template], .csec) .u-g5 { grid-template-columns: repeat(auto-fill, minmax(clamp(calc(20% - 9px), (700px - 100%) * 999, calc(50% - 6px)), 1fr)); }
@media (min-width: 761px) { .cmain .tabscard .tabs { flex-wrap: wrap; overflow-x: visible; } }
/* a question asked in a PO page reads like the page's own cards: its kicker in the PO pages' sentence case (Dev keeps its capitals) */
.askcard:has(~ .focus[data-view]) .dl .lbl { text-transform: none; letter-spacing: 0; font-size: 12px; }
`;
