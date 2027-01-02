// The cockpit's HTML: the page shell, the queue pane, the top bar, the stylesheet and the page script. Pure strings,
// no `vscode`. The page is drawn ONCE (`renderCockpit`); after that the host posts {type:'view', top, queue, focus, ...} and the page
// swaps those regions, so the command box keeps its focus and the queue keeps its scroll.

import { AUTONOMY_SKIPS, autonomousChip, freshnessOf, FILTERS, MODE_LABEL, sidecarLabel, visibleQueue, type QueueFilter, type TopBar } from './model.js';
import type { FreshnessView, RefreshState } from '../viewers/refresh.js';
import { documentShell, type UiOptions } from '../ui/theme.js';
import type { Queue, QueueItem, Tone } from '../queue/states.js';
import { esc, renderFocus, type FocusModel } from './focus.js';
import { COCKPIT_NAME } from './name.js';
import { PO_CSS } from '../po/cockpit/css.js';
import { FLOW_CSS, flowIcon } from '../flow/render.js';
import { FLOWS_CLIENT } from '../flows/client.js';
import { FX_CSS } from '../flows/css.js';
import { NOTIFY_CSS, renderNotifications, renderNotifyFocusEmpty, renderTray, renderWhatHappened, type WhatHappened } from './notifyRender.js';
import type { BudgetBarView } from '../budget/source.js';
import { unreadOfItem, type Digest, type TrayModel, type WholeModel } from './notifyView.js';
import { renderSetFocus, type SetFocusModel } from './rowMenu.js';

export interface CockpitViewState {
  queue: Queue;
  filter: QueueFilter;
  query: string;
  showIgnored: boolean;
  selected?: string;
  /** Two or more rows selected (Ctrl/Cmd-click, Shift-click): each is marked, and the Focus pane is the selection's (`set`). */
  picked?: readonly string[];
  set?: SetFocusModel;
  /** What the Focus pane shows: an item, the Configuration section, or nothing. */
  focus?: FocusModel;
  config?: boolean;
  /** The facts the Configuration sheet's pills show. */
  configInfo?: ConfigInfo;
  top: TopBar;
  prsRefresh?: RefreshState;
  ticketsRefresh?: RefreshState;
  /** The ITSM read's state, present only while ITSM is on (a snapshot, or a failure to say): it joins the one freshness line. */
  itsmRefresh?: RefreshState;
  now: number;
  errors?: string[];
  /** Caveat 5: each PR row's ticket key (by item id), and the ticket groups that are open. */
  prKeys?: Readonly<Record<string, string>>;
  expanded?: readonly string[];
  /** Unread notifications per key (cockpit/notifyView.ts `unreadCounts`): a row with some shows the unread marker. */
  unread?: Readonly<Record<string, number>>;
  /** The queue column is Notifications (the whole view): its model and, when something happened while away, the digest. */
  nview?: { model: WholeModel; digest?: Digest; historyDays?: number };
  /** The tray (the popover under the bell) is open. */
  tray?: TrayModel;
  /** "What happened" under the focused item of a selected notification. */
  notifFocus?: WhatHappened;
  /** S1: PO mode. The two columns are drawn by the PO surface (po/cockpit/render.ts) instead of the Dev queue and Focus. */
  po?: { queue: string; focus: string; /** The boards take the whole width (no tracker column). */ wide?: boolean };
  /** B3: the budget bar along the bottom (Dev and PO). Absent: no budget source, so no bar. */
  budget?: BudgetBarView;
  /** The sign-ins that are gone (ITSM's ServiceNow, the Budget's developer portal): said under the freshness line, each a button to sign in. */
  staleLogins?: readonly StaleLogin[];
}

export type StaleLogin = 'itsm' | 'budget';
const STALE_LOGIN_LABEL: Record<StaleLogin, string> = { itsm: 'ITSM', budget: 'Budget' };

/** "ITSM Login is Stale", one button each, under the Updated / Refresh line. */
export function renderStaleLogins(list: readonly StaleLogin[] | undefined): string {
  if (!list?.length) return '';
  const btns = list.map((l) => `<button type="button" class="slogin" data-act="signin" data-data="${l}" title="Sign in to ${l === 'itsm' ? 'ServiceNow' : 'the developer portal'} again">${STALE_LOGIN_LABEL[l]} Login is Stale<span class="sl-go">Sign in</span></button>`).join('');
  return `<div class="slogins" role="status">${btns}</div>`;
}

/** The stylesheet. `border: 0` is the only border declaration (ui/harness.test.ts enforces it). */
export const COCKPIT_CSS = `
html, body { height: 100%; }
body.cockpit { margin: 0; padding: 0; overflow: hidden; --pad: 12px; --page: var(--vscode-sideBar-background, var(--bg)); --s0: color-mix(in srgb, var(--fg) 3%, var(--bg)); background: var(--page); font-size: 13px; }
[hidden] { display: none !important; }
button { font: inherit; }
button.quiet { background: transparent; color: var(--dim); padding: 4px 10px; }
button.quiet:hover:not([disabled]), button.quiet:focus-visible { background: var(--s2); color: var(--fg); }
.mono { font-family: 'IBM Plex Mono', var(--vscode-editor-font-family, ui-monospace), monospace; font-weight: 300; }
.small { font-size: 0.8rem; }
.muted { color: var(--muted); }
.lbl { font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--muted); font-weight: 400; }
.tone-yellow { --tone: var(--queue-yellow); }
.tone-red { --tone: var(--state-fault); }
.tone-blue { --tone: var(--queue-blue); }
.tone-green { --tone: var(--queue-green); }
.tone-grey { --tone: var(--dim); }
.pill { flex: none; white-space: nowrap; font-size: 11px; letter-spacing: 0.02em; color: var(--tone, var(--dim)); background: color-mix(in srgb, var(--tone, var(--dim)) 16%, var(--bg)); border-radius: 999px; padding: 2px 8px; }
.dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--tone, var(--dim)); display: inline-block; }

/* ---- the frame: a top bar over two panes ---- */
/* minmax(0, 1fr), not 1fr: a plain 1fr row is at least as tall as its content, so a tall focus pushed the panes past the bottom of the
   view (a terminal under the cockpit made it worse) and their last rows could not be scrolled to. Each pane now scrolls within the space there is. */
.shell { display: grid; grid-template-rows: auto minmax(0, 1fr); height: 100vh; }
/* one row. The search box is the part that gives way (down to a small box), so the chips always stay at its side. */
.top { display: flex; flex-wrap: nowrap; align-items: center; gap: 12px; padding: 10px 16px; background: var(--bg); min-width: 0; }
.tb-l { display: flex; align-items: center; gap: 10px; flex: none; }
.tb-r { display: flex; flex-wrap: nowrap; align-items: center; gap: 6px; margin-left: auto; flex: none; }
.brand { font-weight: 600; letter-spacing: 0.08em; color: var(--fg); font-size: 13px; white-space: nowrap; }
.segmode { display: flex; background: var(--s1); border-radius: 999px; padding: 2px; }
.segmode button { border: 0; border-radius: 999px; padding: 3px 12px; background: transparent; color: var(--dim); cursor: pointer; font-size: 13px; }
.segmode button:hover:not([disabled]), .segmode button:focus-visible { background: var(--s2); color: var(--fg); outline: none; }
.segmode button.on { background: var(--s3); color: var(--fg); }
.segmode button[disabled] { cursor: default; opacity: 1; }
.tb-box { flex: 1 1 320px; min-width: 96px; display: flex; align-items: center; gap: 8px; background: var(--s1); border-radius: 8px; padding: 6px 12px; color: var(--dim); }
.tb-box:focus-within { background: var(--s2); }
.tb-box { container-type: inline-size; }
@container (max-width: 220px) { .kbd { display: none; } }
.tb-box svg { flex: none; }
.cmd { flex: 1; min-width: 0; border: 0; background: transparent; color: var(--fg); font: inherit; outline: none; padding: 0; }
.kbd { font-size: 11px; color: var(--muted); pointer-events: none; white-space: nowrap; }
.tchip, .chip-btn { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border-radius: 999px; background: var(--s1); color: var(--fg); font-size: 12px; white-space: nowrap; border: 0; }
.chip-btn { cursor: pointer; }
.chip-btn:hover, .chip-btn:focus-visible { background: var(--s3); outline: none; }
.chip-btn.on { color: var(--bg); background: var(--state-degraded); font-weight: 600; }
.chip-btn.warn { color: var(--state-decide); }
.chip-btn.danger { --tone: var(--state-fault); color: var(--tone); background: color-mix(in srgb, var(--tone) 16%, var(--bg)); border-radius: 6px; padding: 6px 14px; font-size: 13px; }
.chip-btn.danger:hover, .chip-btn.danger:focus-visible { background: color-mix(in srgb, var(--tone) 20%, var(--bg)); }
.lamp i { width: 7px; height: 7px; border-radius: 50%; background: var(--dim); flex: none; }
.lamp.up i { background: var(--queue-green); }
.lamp.down i { background: var(--state-fault); }
.readout.near { color: var(--state-decide); }
.meter { display: inline-block; width: 40px; height: 4px; border-radius: 2px; background: var(--s3); overflow: hidden; }
.meter i { display: block; height: 100%; background: var(--dim); }
.jobs-bell { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 5px 10px; font: inherit; font-size: 12px; line-height: 1; color: var(--fg); background: var(--s1); border: 0; border-radius: 6px; cursor: pointer; }
.jobs-bell svg { display: block; }
.jobs-bell:hover, .jobs-bell:focus-visible { background: var(--s2); outline: none; }
.jobs-bell.on { background: var(--s3); }
.cog { display: inline-flex; align-items: center; justify-content: center; background: transparent; color: var(--fg); border: 0; border-radius: 6px; padding: 5px 7px; cursor: pointer; }
.cog:hover, .cog:focus-visible, .cog.on { background: var(--s1); outline: none; }
.cog.on:focus-visible { outline: 2px solid var(--queue-blue); outline-offset: 2px; }
/* height: auto: the shared view stylesheet sizes .panes to the whole view (calc(100vh - 16px)); in the cockpit the header takes its share first. */
.mbanner { display: flex; align-items: center; gap: 12px; margin: 0 12px; padding: 6px 12px; border-radius: 8px; background: color-mix(in srgb, var(--vscode-editorWarning-foreground, var(--fg)) 14%, transparent); color: var(--fg); font-size: 12.5px; }
.mbanner > span { flex: 1 1 auto; min-width: 0; }
.panes { display: grid; grid-template-columns: minmax(280px, 340px) 1fr; grid-template-rows: minmax(0, 1fr); gap: 12px; padding: 12px; min-height: 0; height: auto; }

/* ---- the queue: a rounded panel ---- */
.queue { display: flex; flex-direction: column; gap: 14px; min-height: 0; background: var(--bg); border-radius: 12px; padding: 12px; }
.fresh { display: flex; align-items: center; gap: 8px; width: 100%; background: var(--s1); color: var(--dim); border: 0; border-radius: 8px; padding: 6px 10px; font-size: 12px; cursor: pointer; text-align: left; flex: none; }
.fresh .dot { background: var(--dot, var(--queue-blue)); }
.fresh.wait { --dot: var(--queue-yellow); }
.fresh.fresh { --dot: var(--queue-green); }
.fresh .ft2 { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.fresh .ago { font-size: 11px; color: var(--muted); white-space: nowrap; }
.fresh svg { flex: none; }
.fresh:hover:not([disabled]), .fresh:focus-visible { background: var(--s2); outline: none; }
.fresh.fail { --dot: var(--state-fault); }
.fresh[disabled] { opacity: 0.6; cursor: default; }
.tabsq { display: flex; gap: 4px; background: var(--s1); border-radius: 8px; padding: 3px; flex: none; }
.ftab { flex: 1; background: transparent; color: var(--fg); border-radius: 6px; padding: 4px; font-size: 13px; border: 0; cursor: pointer; }
.ftab.on { background: var(--s3); }
.ftab:hover:not(.on), .ftab:focus-visible { background: var(--s2); outline: none; }
.fnote { margin: 0; font-size: 0.76rem; color: var(--muted); }
.qcount { margin: 0; font-size: 0.76rem; color: var(--muted); }
.list { flex: 1; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 14px; scrollbar-gutter: stable; min-height: 0; }
/* macOS overlay scrollbars take no room, so scrollbar-gutter reserved none, and on scroll + hover the scrollbar's track was drawn
   over the right end of every row (the pills looked cut). A styled scrollbar is a classic one: the gutter is really reserved and nothing sits under it. */
.list::-webkit-scrollbar, .focuspane::-webkit-scrollbar { width: 8px; }
.list::-webkit-scrollbar-track, .focuspane::-webkit-scrollbar-track { background: transparent; }
.list::-webkit-scrollbar-thumb, .focuspane::-webkit-scrollbar-thumb { background: var(--vscode-scrollbarSlider-background, var(--s3)); border-radius: 4px; }
.list::-webkit-scrollbar-thumb:hover, .focuspane::-webkit-scrollbar-thumb:hover { background: var(--vscode-scrollbarSlider-hoverBackground, var(--s3)); }
.qgrp { display: flex; flex-direction: column; gap: 2px; }
.grp { display: flex; justify-content: space-between; align-items: baseline; padding: 0 10px 4px; color: var(--muted); }
.grp h3 { margin: 0; font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; font-weight: 400; color: var(--muted); }
.grp .n { font-size: 11px; letter-spacing: 0.06em; color: var(--muted); }
.grpend { display: inline-flex; align-items: baseline; gap: 8px; }
.grpact { border: 0; background: transparent; color: var(--muted); font: inherit; font-size: 11px; padding: 0 4px; border-radius: 4px; cursor: pointer; }
.grpact:hover, .grpact:focus-visible { color: var(--fg, inherit); background: var(--s1); }
.row { display: flex; align-items: center; gap: 10px; padding: 7px 10px; margin: 0; border-radius: 8px; background: transparent; cursor: pointer; outline: none; position: relative; }
.row:hover, .row:focus-visible { background: var(--s1); }
.row.sel { background: color-mix(in srgb, var(--queue-blue) 9%, var(--s1)); }
/* The Focus pane of a selection (2+ rows): its items, each a button that opens only that one. */
.setlist li { display: flex; align-items: center; gap: 10px; padding: 4px 6px; border-radius: 8px; }
.setlist li:hover, .setlist li:focus-within { background: var(--s1); }
.setpick { all: unset; flex: 1; min-width: 0; display: flex; gap: 10px; align-items: baseline; cursor: pointer; white-space: nowrap; overflow: hidden; }
.setpick .mono { flex: none; font-size: 12px; }
.setpick .st { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--dim); }
.row.prgroup .dots { flex: none; display: inline-flex; flex-direction: column; gap: 3px; align-items: center; justify-content: center; min-width: 9px; }
.row.prgroup .dots .dot { width: 8px; height: 8px; }
.row.prgroup .p.tags { flex-direction: column; align-items: flex-end; gap: 2px; }
.row.prgroup .p.tags .pill { font-size: 10px; padding: 1px 7px; }
.more3 { display: inline-flex; gap: 2px; align-items: center; justify-content: center; padding: 1px 2px; line-height: 0; }
.more3 i { width: 4px; height: 4px; border-radius: 50%; background: var(--tone, var(--dim)); display: inline-block; }
.p.tags .more3 { padding: 3px 7px; }
/* a collapsed group shows only its three dots, coloured by share; a little larger than an overflow mark. */
.row.prgroup .p.share .more3 { gap: 3px; padding: 4px 6px; }
.row.prgroup .p.share .more3 i { width: 6px; height: 6px; }
/* a choice's options in the decision card (the repositories with their evidence). */
.dopts { list-style: none; margin: 6px 0 10px; padding: 0; display: grid; gap: 6px; }
.dopt { display: grid; grid-template-columns: auto auto 1fr; gap: 4px 8px; align-items: baseline; }
.dopt .onote { grid-column: 1 / -1; font-size: 11px; color: var(--dim); }
.dopt.lead .on { font-weight: 600; }
/* The decision card's choice: one option per row, the radio or box first; Apply under it */
.dchoice { border: 0; margin: 0; padding: 0; display: grid; gap: 6px; min-width: 0; }
.dchoice legend { padding: 0; margin-bottom: 4px; }
/* Each answer is a tile on the card's own tone, like the change's files; the
   picked one carries the tone's ring and a filled marker. The native input stays (keyboard, screen readers) and takes the tone's colour. */
.dchoice .dopt { grid-template-columns: 18px 1fr auto; gap: 2px 10px; align-items: center; padding: 10px 12px; border-radius: 8px; cursor: pointer; background: var(--tonebg); box-shadow: inset 0 0 0 1px transparent; transition: box-shadow 120ms ease, filter 120ms ease; }
.dchoice .dopt:hover { filter: brightness(1.12); }
/* The marker is drawn, not the native control (whose focus square VS Code adds) */
.dchoice input.dpick, .dchoice input.ditem-pick { appearance: none; -webkit-appearance: none; margin: 0; width: 16px; height: 16px; flex: none; border-radius: 50%; background: var(--bg); box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--fg) 35%, transparent); cursor: pointer; outline: none; display: grid; place-content: center; }
.dchoice input[type="checkbox"] { border-radius: 4px; }
.dchoice input.dpick:focus, .dchoice input.dpick:focus-visible, .dchoice input.ditem-pick:focus, .dchoice input.ditem-pick:focus-visible { outline: none; }
.dchoice input.dpick::before, .dchoice input.ditem-pick::before { content: ''; width: 8px; height: 8px; border-radius: 50%; transform: scale(0); transition: transform 100ms ease; background: var(--tone, var(--queue-blue)); }
.dchoice input[type="checkbox"]::before { border-radius: 2px; }
.dchoice input.dpick:checked, .dchoice input.ditem-pick:checked { box-shadow: inset 0 0 0 1.5px var(--tone, var(--queue-blue)); }
.dchoice input.dpick:checked::before, .dchoice input.ditem-pick:checked::before { transform: scale(1); }
.dchoice input.dpick:disabled { cursor: default; }
.dchoice .dopt:has(input.dpick:checked) { box-shadow: inset 0 0 0 1.5px var(--tone, var(--queue-blue)); }
.dchoice .dopt:has(input.dpick:focus-visible) { box-shadow: inset 0 0 0 1.5px var(--tone, var(--queue-blue)), 0 0 0 2px color-mix(in srgb, var(--queue-blue) 45%, transparent); }
.dchoice .dopt.off { color: var(--dim); cursor: default; filter: none; }
.dchoice .dopt .ol { font-weight: 500; color: var(--fg); }
.dchoice .dopt.lead .ol { font-weight: 600; }
.dchoice .dopt .ochips { justify-self: end; display: inline-flex; gap: 4px; }
.dchoice .dopt .chip { font-size: 10px; }
.dchoice .dopt .onote { grid-column: 2 / -1; font-size: 12px; line-height: 1.45; color: var(--dim); }
.dchoice .ditems { grid-column: 2 / -1; display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
.dchoice .ditem { display: flex; gap: 8px; align-items: flex-start; font-size: 12.5px; line-height: 1.45; cursor: pointer; }
.dchoice .ditem input { margin-top: 2px; }
.dchoice .ditem code { font-size: 0.92em; padding: 0 4px; border-radius: 4px; background: var(--bg); }
.dchoice .owords { display: none; grid-column: 2 / -1; margin-top: 6px; width: 100%; box-sizing: border-box; min-height: 70px; resize: vertical; background: var(--bg); color: var(--fg); border: 0; border-radius: 6px; padding: 8px 10px; font: inherit; font-size: 0.88rem; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fg) 16%, transparent); outline: none; }
.dchoice .owords:focus { box-shadow: inset 0 0 0 1.5px var(--tone, var(--queue-blue)); }
.dchoice .dopt:has(input.dpick:checked) .owords { display: block; }
.dchoice .owords.want { box-shadow: inset 0 0 0 2px var(--queue-yellow); }
.dchoice.dchoice-want { box-shadow: 0 0 0 2px var(--queue-yellow); border-radius: 8px; }
.decision .dsec { display: flex; flex-direction: column; gap: 6px; }
.decision .dsec-h { margin: 0; font-size: 10.5px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--tone, var(--dim)); }
.row.prgroup.open { background: var(--s1); }
.kids { margin: 0 0 4px 22px; }
.row .rb { flex: 1; min-width: 0; }
.row .rk { display: flex; gap: 8px; align-items: baseline; white-space: nowrap; min-width: 0; }
.row .k, .row .t, .row .m { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.row .k { flex: none; font-size: 12px; color: var(--fg); font-weight: 400; }
/* a branch row's key is the branch name, often long: it shrinks with an ellipsis (the hover shows it whole), never under the pill. */
.row.kind-branch .k { flex: 0 1 auto; }
.row.kind-branch .m { flex: 0 0 auto; max-width: 45%; }
.row .m { font-size: 11px; color: var(--muted); }
.row .t { display: block; color: var(--dim); }
.row .p { flex: none; display: inline-flex; gap: 6px; align-items: center; }
.qflag { flex: none; display: inline-flex; align-self: center; color: var(--queue-yellow); }
.badge { flex: none; font-size: 0.7rem; min-width: 1.4em; text-align: center; border-radius: 999px; padding: 0 6px; color: var(--bg); background: var(--queue-yellow); font-weight: 600; }
/* An ignored row (shown on demand) is quieter by colour, not opacity, so its text keeps a measurable 4.5:1. */
.row.ignored .k, .row.ignored .t { color: var(--muted); }
.row.ignored, .row.ignored .pill, .row.ignored .dot, .row.ignored .more3 i { --tone: var(--muted); }
/* The row, floated: the same row at its full content width, over the Focus pane (placed by the page script). */
.rowfloat { pointer-events: none; position: fixed; z-index: 20; max-width: 760px; box-shadow: 0 8px 24px color-mix(in srgb, var(--vscode-widget-shadow, currentColor) 38%, transparent); background: var(--s3); transition: width 0.14s ease; margin: 0; }
.rowfloat .k, .rowfloat .t, .rowfloat .m { white-space: nowrap; overflow: hidden; text-overflow: clip; }
@media (prefers-reduced-motion: reduce) { .rowfloat { transition: none; } }
.empty { color: var(--muted); padding: 12px 2px; font-size: 0.86rem; }
.more { background: transparent; color: var(--dim); font-size: 0.78rem; padding: 6px 4px; border: 0; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; align-self: flex-start; }

/* ---- the focus: a stack of rounded cards ---- */
.focuspane { min-height: 0; height: 100%; overflow-y: auto; overflow-x: hidden; min-width: 0; padding: 0; scrollbar-gutter: stable; }
.focus { display: flex; flex-direction: column; gap: 12px; }
.card { background: var(--bg); border-radius: 12px; padding: 18px 20px; display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.card p { margin: 0; }
.fcard { gap: 12px; }
.back { display: none; align-self: flex-start; }
.fhead { display: flex; flex-wrap: wrap; gap: 12px; align-items: flex-start; justify-content: space-between; }
.fhl { min-width: 0; flex: 1 1 320px; }
.fk { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; margin: 0; }
.fk .key { color: var(--dim); font-size: 13px; }
.ft { font-weight: 300; font-size: 20px; margin: 2px 0 0; color: var(--fg); overflow-wrap: anywhere; }
.ft-rename { all: unset; cursor: text; border-radius: 4px; padding: 0 4px; margin: 0 -4px; overflow-wrap: anywhere; }
.ft-rename:hover, .ft-rename:focus-visible { background: var(--s1); }
.ft-input { font: inherit; color: var(--fg); background: var(--s1); border: 0; outline: none; border-radius: 4px; padding: 0 4px; margin: 0 -4px; width: min(100%, 640px); box-sizing: border-box; }
.hbranch { margin: 4px 0 0; font-size: 12px; color: var(--dim); overflow-wrap: anywhere; }
.hwt { margin: 2px 0 0; font-size: 11px; color: var(--muted); overflow-wrap: anywhere; }
.fbtns { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
.fright { display: flex; flex-direction: column; align-items: flex-end; gap: 8px; margin-left: auto; }
.fcredits { font-size: 12px; font-weight: 600; color: var(--tone, var(--dim)); background: color-mix(in srgb, var(--tone, var(--dim)) 16%, var(--bg)); border-radius: 999px; padding: 3px 12px; white-space: nowrap; cursor: default; }
.busy, .msg { margin: 0; padding: 7px 12px; border-radius: 10px; background: var(--bg); font-size: 0.84rem; }
.busy { color: var(--queue-blue); }
.bar { list-style: none; display: flex; flex-wrap: wrap; gap: 4px; margin: 0; padding: 0; }
.stage { flex: 1 1 52px; display: flex; flex-direction: column; gap: 6px; font-size: 11px; line-height: 1.25; color: var(--muted); min-width: min-content; }
.stage i { height: 4px; border-radius: 2px; background: var(--s3); }
.stage span { white-space: normal; overflow-wrap: normal; word-break: normal; }
.stage.done i { background: var(--queue-green); }
.stage.done { color: var(--dim); }
.stage.current i { background: var(--queue-blue); }
.stage.current { color: var(--queue-blue); }
.stage.waiting i { background: var(--queue-yellow); }
.stage.waiting { color: var(--queue-yellow); }
.stage.failed i { background: var(--state-fault); }
.stage.failed { color: var(--state-fault); }
.stage.rw { cursor: pointer; }
.stage.rw:hover span, .stage.rw:focus-visible span { color: var(--fg); text-decoration: underline; }
.stage.rw:hover i { filter: brightness(1.3); }
.mergebox { padding: 14px 18px; border-radius: 12px; background: var(--bg); }
.mergebox h3 { margin: 0 0 8px; font-size: 0.95rem; }
.mergebox ul { list-style: none; margin: 0 0 10px; padding: 0; }
.mergebox li { padding: 2px 0; }
.mergebox li.ok::before { content: "✓  "; color: var(--tone); }
.mergebox li.no::before { content: "✗  "; color: var(--tone); }
.mergebox li.wait::before { content: ""; display: inline-block; width: 11px; height: 11px; margin: 0 6px -1px 1px; border-radius: 50%; background: conic-gradient(var(--tone) 0 90deg, color-mix(in srgb, var(--tone) 28%, transparent) 90deg 360deg); -webkit-mask: radial-gradient(circle, transparent 3px, currentColor 3.5px); mask: radial-gradient(circle, transparent 3px, currentColor 3.5px); }
@media (prefers-reduced-motion: no-preference) { .mergebox li.wait::before { animation: jobs-spin 0.9s linear infinite; } }
.mergebox textarea { width: 100%; min-height: 96px; box-sizing: border-box; background: var(--s1); color: var(--fg); border: 0; border-radius: 8px; padding: 10px; font: inherit; }
.mergebox .err { color: var(--tone); }
.mergebox.intab { padding: 10px 0 0; background: none; border-radius: 0; }
.rows li:has(.rowact) { align-items: center; }
.rows li:has(.rowact) > .chip { margin-left: auto; }
.rows li .rowact { padding: 3px 12px; font-size: 0.8rem; }
.decision { padding: 20px 22px; border-radius: 12px; display: flex; flex-direction: column; gap: 12px; background: color-mix(in srgb, var(--tone, var(--dim)) 10%, var(--bg)); --tonebg: color-mix(in srgb, var(--tone, var(--dim)) 14%, var(--bg)); }
.dl { display: flex; align-items: center; gap: 10px; margin: 0; }
.dl .dot { width: 9px; height: 9px; }
.tl { color: var(--tone, var(--dim)); }
.dq { margin: 0; font-size: 22px; font-weight: 300; line-height: 1.25; overflow-wrap: anywhere; color: var(--fg); }
.dq.long { font-size: 15px; line-height: 1.45; }
.dsub { margin: 0; }
.dfiles { display: flex; flex-direction: column; gap: 4px; }
.dfile { display: flex; gap: 14px; font-size: 12px; padding: 6px 10px; background: var(--tonebg); border-radius: 6px; border: 0; color: inherit; text-align: left; cursor: pointer; width: 100%; }
.dfile:hover { filter: brightness(1.15); }
.dfile .dp { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.dfile .da { color: var(--queue-green); }
.dfile .dd { color: var(--tone); }
.dfoot { margin: 0; color: var(--dim); }
.note { margin: 0; padding: 8px 12px; border-radius: 8px; background: var(--tonebg); color: var(--dim); font-size: 0.88rem; white-space: pre-wrap; }
.decision .note { max-height: 320px; overflow: auto; }
/* The plan reads as a document: full-strength text on the editor's own background, real headings and lists. */
.note.md { white-space: normal; background: var(--bg); color: var(--fg); font-size: 0.92rem; line-height: 1.5; padding: 10px 16px; max-height: 420px; }
.note.md h3, .note.md h4, .note.md h5, .note.md h6 { margin: 14px 0 6px; font-weight: 600; color: var(--fg); }
.note.md h3 { font-size: 1.05rem; } .note.md h4 { font-size: 0.98rem; } .note.md h5, .note.md h6 { font-size: 0.92rem; }
.note.md > :first-child { margin-top: 2px; }
.note.md p { margin: 6px 0; }
.note.md ul, .note.md ol { margin: 4px 0 8px; padding-left: 22px; }
.note.md li { margin: 2px 0; }
.note.md code { font-family: var(--vscode-editor-font-family, monospace); font-size: 0.88em; padding: 1px 5px; border-radius: 4px; background: var(--s2); }
.note.md pre { margin: 8px 0; padding: 8px 10px; border-radius: 6px; background: var(--s1); overflow: auto; }
.note.md pre code { padding: 0; background: none; }
.note.md table { margin: 8px 0; font-size: 0.88rem; }
.note.md th, .note.md td { padding: 4px 10px; text-align: left; vertical-align: top; background: var(--s1); box-shadow: inset 0 -2px 0 var(--bg); }
.note.md th { font-weight: 600; background: var(--s2); }
.note.md hr { border: 0; height: 1px; background: var(--s2); margin: 10px 0; }
.vtext { width: 100%; min-height: 180px; box-sizing: border-box; background: var(--s1); color: var(--fg); border: 0; border-radius: 8px; padding: 10px; font: inherit; font-size: 0.88rem; resize: vertical; }
.row-actions { display: flex; flex-wrap: wrap; gap: 8px; margin: 0; }
.row-actions:empty { display: none; }
.act { background: var(--s2); color: var(--fg); border: 0; border-radius: 6px; padding: 6px 14px; cursor: pointer; font-size: 13px; }
.act:hover:not([disabled]), .act:focus-visible { background: var(--s3); outline: none; }
.act.primary { background: var(--vscode-button-background, var(--s4)); color: var(--vscode-button-foreground, var(--fg)); padding: 8px 20px; }
.act.primary:hover:not([disabled]), .act.primary:focus-visible { background: var(--vscode-button-hoverBackground, var(--s4)); }
.act[disabled] { opacity: 0.55; cursor: default; }
.act.ghost, .act.quiet { background: transparent; color: var(--fg); }
/* a verdict button in its state colour (Approve green, Request Changes red), tinted; filled when J.O.B.S proposes it. */
.act.toned { color: var(--tone); background: color-mix(in srgb, var(--tone) 16%, var(--bg)); }
.act.toned:hover:not([disabled]), .act.toned:focus-visible { background: color-mix(in srgb, var(--tone) 20%, var(--bg)); }
.act.toned.primary { color: var(--bg); background: var(--tone); }
.act.toned.primary:hover:not([disabled]), .act.toned.primary:focus-visible { background: color-mix(in srgb, var(--tone) 85%, var(--fg)); }
.act.ghost:hover:not([disabled]), .act.quiet:hover:not([disabled]) { background: var(--s2); }
.act.small { font-size: 12px; padding: 3px 10px; }
.chead { display: flex; align-items: center; gap: 10px; }
.chead .lbl { flex: 1; }
.chip { display: inline-block; font-size: 11px; color: var(--dim); background: var(--s1); border-radius: 999px; padding: 2px 8px; white-space: nowrap; }
.chip.tone-red, .chip.tone-green, .chip.tone-blue, .chip.tone-yellow { color: var(--tone); background: color-mix(in srgb, var(--tone) 16%, var(--bg)); }
.feed li > .chip { margin-left: auto; }
.note2 { margin: 0; font-size: 12px; color: var(--muted); line-height: 1.45; }
.desc { line-height: 1.6; color: var(--dim); overflow-wrap: anywhere; max-height: 320px; overflow-y: auto; }
h3, h4 { font-weight: 400; color: var(--muted); font-size: 0.78rem; text-transform: uppercase; letter-spacing: 0.03em; margin: 16px 0 6px; }
h4 { margin: 10px 0 4px; }
.crit, .hints, .rows, .plain { list-style: none; margin: 0; padding: 0; }
.crit { display: flex; flex-direction: column; gap: 8px; }
.crit li { display: flex; gap: 10px; padding: 6px 10px; border-radius: 8px; background: var(--s0); }
.crit li .n { color: var(--muted); width: 18px; flex: none; }
.crit li.proposed, .crit li.inferred { background: color-mix(in srgb, var(--queue-yellow) 10%, var(--bg)); }
.crit li.done .ct { color: var(--dim); text-decoration: line-through; }
.ct { flex: 1; min-width: 0; overflow-wrap: anywhere; color: var(--dim); }
.caution { margin: 0; padding: 6px 10px; border-radius: 8px; background: color-mix(in srgb, var(--tone) 12%, var(--bg)); color: var(--tone); font-size: 0.82rem; }
.hints { display: flex; flex-direction: column; gap: 8px; }
.hint { display: flex; align-items: center; gap: 8px; }
.hint .ht { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.dcard { background: color-mix(in srgb, var(--tone, var(--dim)) 10%, var(--bg)); --tonebg: color-mix(in srgb, var(--tone, var(--dim)) 14%, var(--bg)); }
.qa { display: flex; gap: 10px; padding: 6px 10px; background: var(--tonebg); border-radius: 8px; }
.qa .ref { color: var(--dim); width: 30px; flex: none; }
.qa .qt { flex: 1; min-width: 0; overflow-wrap: anywhere; color: var(--fg); }
.more2 { font-size: 12px; color: var(--dim); }
.more2 summary { cursor: pointer; }
.start { display: inline-flex; align-items: center; justify-content: space-between; gap: 10px; border: 0; border-radius: 6px; padding: 8px 18px; min-width: 210px; cursor: pointer; background: var(--vscode-button-background, var(--s4)); color: var(--vscode-button-foreground, var(--fg)); font-size: 13px; }
.start:hover:not([disabled]), .start:focus-visible { background: var(--vscode-button-hoverBackground, var(--s4)); outline: none; }
.start[disabled] { opacity: 0.7; cursor: default; }
/* the PO kit's .lab chip (po/cockpit/css.ts) shares the class name and painted the label as a dark chip. */
.start .lab { display: inline; background: none; color: inherit; font-size: inherit; padding: 0; border-radius: 0; }
.start.started { background: color-mix(in srgb, var(--queue-green) 22%, var(--bg)); color: var(--queue-green); opacity: 1; }
.mark { display: inline-flex; gap: 3px; }
.seg { width: 14px; height: 3px; border-radius: 2px; background: color-mix(in srgb, currentColor 35%, transparent); }
.seg.on { background: currentColor; }
.startnote { margin: 0; font-size: 0.82rem; color: var(--queue-yellow); }
.startnote.est { color: var(--tone, var(--dim)); }
.startnote.est.tone-grey { color: var(--muted); }
/* B3: the budget bar, a thin track along the bottom of the cockpit (Dev and PO). Green under 80%, yellow 80 to 90%, red from 90%. Hover: the remaining budget only. */
.shell { padding-bottom: 10px; }
.budget { position: fixed; left: 0; right: 0; bottom: 0; height: 10px; display: flex; align-items: flex-end; z-index: 5; }
.btrack { flex: 1; height: 4px; background: var(--s2); }
.btrack i { display: block; height: 100%; background: var(--tone); }
.budget:hover .btrack, .budget:focus-visible .btrack { height: 6px; }
/* The hover is placed by the page script (placeBudgetTip) so it stays inside the window whatever the width and the share used; left: 8px is
   only its place before the first measure. It is laid out (hidden) all the time so its width can be measured. A grey bar: no real figure yet. */
.btip { display: flex; visibility: hidden; position: absolute; bottom: 16px; left: 8px; max-width: calc(100vw - 16px); box-sizing: border-box; padding: 12px 14px; border-radius: 10px; background: var(--bg); box-shadow: 0 8px 24px color-mix(in srgb, var(--vscode-widget-shadow, currentColor) 38%, transparent); flex-direction: column; gap: 4px; pointer-events: none; }
.budget:hover .btip, .budget:focus-visible .btip { visibility: visible; }
.btip p { margin: 0; }
.bt1 { font-size: 15px; font-weight: 300; color: var(--fg); white-space: nowrap; }
.bt2 { font-size: 12px; color: var(--dim); }
.budget[data-source="pending"] .btrack i { opacity: 0.45; }
/* "ITSM Login is Stale" under the Updated / Refresh line, one button each. */
.slogins { display: flex; flex-direction: column; gap: 2px; flex: none; }
.slogin { display: flex; align-items: center; gap: 8px; background: transparent; color: var(--queue-yellow); border: 0; border-radius: 6px; padding: 2px 8px; font-size: 0.76rem; cursor: pointer; text-align: left; }
.slogin .sl-go { margin-left: auto; color: var(--dim); }
.slogin:hover, .slogin:focus-visible { background: var(--s2); outline: none; }
.slogin:hover .sl-go, .slogin:focus-visible .sl-go { color: var(--fg); }
/* B2b: the SLA card of an ITSM ticket (it stands where the acceptance criteria stand): a thin track in the SLA tone, ticks at 50% and 75%. */
.sla { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
.slat { display: flex; gap: 12px; align-items: baseline; flex-wrap: wrap; font-size: 13px; }
.slat .lbl { margin-left: auto; }
.slam { position: relative; height: 4px; border-radius: 2px; background: var(--s3); }
.slam i { display: block; height: 100%; border-radius: 2px; background: var(--tone); }
.slam b { position: absolute; top: -3px; width: 1px; height: 10px; background: var(--muted); }
.sla .muted { margin: 0; }
.plain li { padding: 2px 0; font-size: 0.86rem; overflow-wrap: anywhere; }
.tabscard { padding: 14px 20px; flex: 1; }
.tabs { display: flex; gap: 4px; flex-wrap: wrap; }
.tab { background: transparent; color: var(--dim); border: 0; border-radius: 6px; padding: 4px 12px; font-size: 13px; cursor: pointer; }
.tab.on { background: var(--s2); color: var(--fg); }
.tab:hover, .tab:focus-visible { background: var(--s1); outline: none; }
.tab.on:hover { background: var(--s2); }
.tabbody { display: flex; flex-direction: column; gap: 10px; }
.pchips { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.pchip { border: 0; border-radius: 999px; padding: 2px 10px; font-size: 12px; background: var(--s1); color: var(--muted); cursor: pointer; white-space: nowrap; }
.pchip:hover, .pchip:focus-visible { background: var(--s2); outline: none; }
.pchip.on { background: var(--s3); color: var(--fg); }
.pchip.cur { color: var(--tone, var(--dim)); background: color-mix(in srgb, var(--tone, var(--dim)) 16%, var(--bg)); }
.ptrails { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
/* The flow's arrows and its health line */
.psep { color: var(--muted); font-size: 12px; }
.phealth { display: flex; gap: 8px; align-items: center; font-size: 13px; font-weight: 600; color: var(--tone, var(--fg)); }
.phealth .dot { width: 9px; height: 9px; }
/* A move of the run's trail: the Tests tab's chip, token for token (colour from --tone, a 14% mix behind it) */
.ptrail { color: var(--tone, var(--dim)); background: color-mix(in srgb, var(--tone, var(--dim)) 14%, var(--bg)); }
.phases { display: flex; flex-direction: column; gap: 6px; }
.phase { display: flex; flex-direction: column; gap: 4px; padding: 10px 12px; background: var(--s1); border-radius: 8px; font-size: 13px; }
.phase .ph { display: flex; gap: 10px; align-items: center; }
.phase .dot { width: 9px; height: 9px; flex: none; }
.phase .pl { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; color: var(--fg); font-weight: 500; }
.phase .pm { margin: 0 0 0 19px; font-size: 11px; color: var(--dim); }
.phase .pd { margin: 0 0 0 19px; font-size: 12.5px; line-height: 1.5; color: var(--fg); overflow-wrap: anywhere; }
.phase .pd.md p, .phase .pd.md ul, .phase .pd.md ol { margin: 2px 0; }
/* A fold is its head, then (opened) the rest of the same text: a continuation, never a repeat */
.phase .pfold summary { cursor: pointer; list-style: none; }
.phase .pfold summary::-webkit-details-marker { display: none; }
.phase .pfold .more { margin-left: 4px; color: var(--accent, var(--vscode-textLink-foreground)); text-decoration: none; }
.phase .pfold summary:hover .more { text-decoration: none; }
.phase .pfold[open] .more { display: none; }
.phase .pfold .cont { margin: 2px 0 0; }
.phase .pq { margin: 2px 0 0 19px; padding: 6px 10px; border-radius: 6px; background: var(--bg); display: flex; flex-direction: column; gap: 2px; }
.phase .pq .pd { margin: 0; }
.phase code { font-family: var(--vscode-editor-font-family, monospace); font-size: 0.92em; padding: 0 4px; border-radius: 4px; background: var(--bg); }
/* The parts of a step's writer team sit under it, a rule on their left, numbered */
.phase.part { margin-left: 22px; box-shadow: inset 2px 0 0 color-mix(in srgb, var(--tone, var(--dim)) 55%, transparent); }
.phase .pn { flex: none; font-size: 10.5px; letter-spacing: 0.04em; text-transform: uppercase; color: var(--dim); }
/* The parts inside their step's phase: one compact line each */
.phase .pc { flex: none; font-size: 11px; color: var(--dim); }
/* The rule is each part's own segment, in its own state's colour */
.phase .prts { list-style: none; margin: 4px 0 0 19px; padding: 0; display: flex; flex-direction: column; gap: 0; }
.phase .prt { display: grid; grid-template-columns: 7px minmax(0, 1fr) auto; column-gap: 8px; align-items: start; padding: 5px 8px 5px 10px; border-radius: 0 6px 6px 0; font-size: 12px; line-height: 18px; box-shadow: inset 2px 0 0 color-mix(in srgb, var(--tone, var(--dim)) 75%, transparent); transition: box-shadow 0.3s ease; }
.phase .prt:hover { background: color-mix(in srgb, var(--fg) 4%, transparent); }
/* dot, file and pill share the first line: each is centred on its 18px line box */
.phase .prt .dot { width: 7px; height: 7px; margin-top: 5.5px; }
.phase .prt .pb { min-width: 0; display: flex; flex-direction: column; }
.phase .prt .pf { font-size: 11.5px; line-height: 18px; color: var(--fg); }
.phase .prt .pg { margin: 0; font-size: 12px; line-height: 18px; color: var(--dim); overflow-wrap: anywhere; }
.phase .prt .pm { margin: 0; }
.phase .prt .pd { margin: 0; }
.phase .prt .pill { line-height: 16px; margin-top: 1px; }
.rows li { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; padding: 6px 10px; margin: 2px 0; border-radius: 8px; background: var(--s1); font-size: 0.86rem; }
.rows li.tone-yellow, .rows li.tone-red, .rows li.tone-green, .rows li.tone-blue { background: color-mix(in srgb, var(--tone) 9%, var(--bg)); }
.rows.feed li { background: transparent; padding: 4px 0; margin: 0; flex-wrap: wrap; font-size: 13px; }
.rows.feed li.tone-yellow, .rows.feed li.tone-red, .rows.feed li.tone-green, .rows.feed li.tone-blue { background: transparent; }
.rows .tm { font-size: 11px; color: var(--muted); width: 44px; flex: none; }
.rows .rt { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; color: var(--dim); }
/* An ITSM comment or work note: the row is one line; hovering it (or focusing it) shows the whole note, line breaks kept. */
.rows li:has(.hasfull) { position: relative; }
.rows .rt.hasfull { cursor: help; text-decoration: underline dotted color-mix(in srgb, var(--dim) 55%, transparent); text-underline-offset: 3px; outline: none; }
.rows .rt.hasfull:hover, .rows .rt.hasfull:focus-visible { color: var(--fg); }
.rfull { display: none; position: absolute; left: 0; right: 0; top: calc(100% + 2px); z-index: 6; max-height: 320px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; padding: 12px 14px; border-radius: 10px; background: var(--bg); color: var(--fg); font-size: 13px; line-height: 1.45; box-shadow: 0 8px 24px color-mix(in srgb, var(--vscode-widget-shadow, currentColor) 38%, transparent); cursor: text; }
.hasfull:hover .rfull, .hasfull:focus .rfull, .rfull:hover { display: block; }
.rows li.checkrow { align-items: center; }
.cbox { flex: none; width: 20px; height: 20px; padding: 0; border-radius: 5px; border: 0; box-shadow: inset 0 0 0 1.5px var(--muted); background: transparent; color: var(--bg); font-size: 13px; line-height: 1; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.cbox:hover, .cbox:focus-visible { outline: 2px solid var(--muted); outline-offset: 1px; }
.cbox.s-met, .cbox.s-not, .cbox.s-partial { background: var(--tone); box-shadow: none; }
.rows.feed .rs { margin-left: 56px; }
.rows .fileline { all: unset; box-sizing: border-box; display: flex; flex: 1 1 100%; min-width: 0; gap: 10px; align-items: baseline; cursor: pointer; }
.rows .fileline .rt { flex: 1 1 auto; font-size: 12px; color: var(--fg); }
.rows .fileline:hover .rt, .rows .fileline:focus-visible .rt { text-decoration: underline; }
.rows .fileline:focus-visible { outline: 1px solid var(--focus, var(--fg)); outline-offset: 2px; border-radius: 4px; }
.rows .fileline:disabled { cursor: default; }
.rows .fileline:disabled .rt { color: var(--muted); }
.rows .fileline.pressed { cursor: progress; }
.rows .fileline.pressed .rt { color: var(--fg); }
/* +added and -removed take the tone classes (tone-green, tone-red): colour comes from the theme tokens, as everywhere in the cockpit. */
.tgroup { margin: 4px 0; border-radius: 8px; background: var(--s1); }
.tgroup > summary { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; padding: 8px 10px; cursor: pointer; font-size: 0.86rem; list-style: none; }
.tgroup > summary::-webkit-details-marker { display: none; }
.tgroup > summary { align-items: center; }
/* Every collapsible's chevron is Dev's icon (focus.ts SUMMARY_CHEV), 16 px in the muted text colour: right while closed,
   down while open; the header row is its hit area */
summary { list-style: none; }
summary::-webkit-details-marker { display: none; }
summary > .chev { flex: none; display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; margin-right: 2px; color: var(--dim); transform: rotate(-90deg); transition: transform 0.12s ease; }
details[open] > summary > .chev { transform: none; }
summary:hover > .chev { color: var(--fg); }
@media (prefers-reduced-motion: reduce) { summary > .chev { transition: none; } }
.tgroup > summary:focus-visible { outline: 1px solid var(--focus, var(--fg)); outline-offset: -1px; border-radius: 8px; }
.tgroup .gt { color: var(--fg); font-size: 12px; }
.tgroup .gs { flex: 1 1 200px; min-width: 0; color: var(--dim); overflow-wrap: anywhere; }
.tgroup .gn { color: var(--muted); font-size: 12px; }
.tgroup .add, .tgroup .del { color: var(--tone); font-size: 12px; }
.tgroup > summary .chip { color: var(--tone, var(--dim)); background: color-mix(in srgb, var(--tone, var(--dim)) 14%, var(--bg)); }
.tgroup > .rows { padding: 0 6px 6px 22px; margin: 0; }
.rows .add, .rows .del { color: var(--tone); font-size: 12px; }
.rows .rs { flex-basis: 100%; color: var(--muted); font-size: 0.78rem; overflow-wrap: anywhere; }
.empty-focus { padding: 60px 8px; text-align: center; }
.empty-focus .big { font-size: 1.4rem; font-weight: 200; margin: 0 0 6px; }
.chatline { margin: 0; }
/* The cog opens a SHEET in place of the queue and the focus; the crumb in the top bar is the way back. */
.crumb { display: flex; align-items: center; gap: 8px; color: var(--muted); }
.crumb .here { color: var(--fg); }
.sheet { display: flex; flex-direction: column; gap: 2px; padding: 6px; background: var(--bg); border-radius: 12px; width: 360px; max-width: 100%; box-shadow: 0 8px 24px color-mix(in srgb, var(--vscode-widget-shadow, currentColor) 38%, transparent); }
.cfgi { display: flex; gap: 12px; align-items: center; padding: 9px 12px; border-radius: 8px; cursor: pointer; background: transparent; border: 0; color: var(--fg); text-align: left; width: 100%; }
.cfgi:hover, .cfgi:focus-visible { background: var(--s1); outline: none; }
.cfgi .ic { width: 28px; height: 28px; border-radius: 8px; background: var(--s1); display: flex; align-items: center; justify-content: center; flex: none; }
.cfgi .cfgt { min-width: 0; flex: 1; }
.cfgi b { font-weight: 400; color: var(--fg); display: block; }
.cfgi small { color: var(--muted); font-size: 12px; }
.cfgi .go { color: var(--muted); }
.sheet .hr { height: 1px; background: color-mix(in srgb, var(--fg) 10%, var(--bg)); margin: 3px 8px; }
body.cockpit.cfg .queue { display: none; }
body.cockpit.cfg .panes { grid-template-columns: minmax(0, 1fr); }
body.cockpit.cfg .focuspane { display: block; }
.errs { margin: 8px var(--pad); color: var(--state-fault); font-size: 0.8rem; }

/* ---- the narrow form: one column, design B "Focus Stack" ---- */
@media (max-width: 760px) {
  /* minmax(0, 1fr), not 1fr: a row's long one-line text must be cut by its own ellipsis, not stretch the only column past the window */
  .panes { grid-template-columns: minmax(0, 1fr); }
  .tb-box .kbd { display: none; }
  .tb-r { margin-left: 0; }
  body.cockpit .focuspane { display: none; }
  body.cockpit.show-focus .queue { display: none; }
  body.cockpit.show-focus .focuspane { display: block; }
  .back { display: inline-block; }
  .rowfloat { display: none; }
}
/* The top bar keeps the brand, the mode, the sidecar lamp, the bell, Stop all and the cog on one row; the command box and the
   Autonomous chip give way (Ctrl K and the Configuration sheet still reach them) instead of pushing Stop all and the cog out of the window. */
@media (max-width: 700px) {
  .top .tb-box, .top [data-act="autonomous"] { display: none; }
  .tb-r { margin-left: auto; }
}
/* the cockpit also lives in the Secondary Side Bar, often 300 to 480px wide. The view's own header says J.O.B.S, so the
   brand gives way, the sidecar keeps its lamp (its words are in the tooltip), and the bar tightens: Stop all and the cog stay in the window. */
@media (max-width: 480px) {
  .top { gap: 8px; padding: 8px 10px; }
  .top .brand { display: none; }
  .tb-l { gap: 6px; }
  .tb-r { gap: 4px; }
  .lamp > span { display: none; }
}
/* With Flow there are three modes: below 400px its icon gives way and the bar tightens, below 340px a sidecar that is up needs no lamp. */
@media (max-width: 400px) {
  .top { gap: 6px; padding: 8px 6px; }
  .segmode button { padding: 3px 8px; }
  .segmode button svg { display: none; }
  .tchip, .chip-btn { padding: 4px 7px; gap: 4px; }
  .cog { padding: 5px 4px; }
}
@media (max-width: 340px) {
  .lamp.up { display: none; }
}
${NOTIFY_CSS}
${PO_CSS}
${FLOW_CSS}
${FX_CSS}
`;

// ---------------------------------------------------------------------------------------------------------------------- pieces

export function renderTopLeft(t: TopBar): string {
  // While the Configuration sheet is open the bar shows where you are, and the way back, instead of the mode switch.
  if (t.config) return `<span class="brand">${esc(COCKPIT_NAME)}</span><div class="crumb"><button type="button" class="quiet" data-act="back" title="Back to the queue">\u2190 Back</button><span>/</span><span class="here">Configuration</span></div>`;
  // The third mode. It is there before it can be used, so a person knows what the switches lead to; the tooltip names the ones that are off.
  const f = t.flow;
  const now = f?.on ? 'flow' : t.mode;
  const flow = f
    ? `<button type="button" class="fm${f.on ? ' on' : ''}${f.open || f.on ? '' : ' lock'}" data-act="mode" data-data="flow" aria-pressed="${f.on}"${f.on || !f.open ? ' disabled' : ''} title="${esc(f.on ? 'The work runs by itself' : f.open ? 'Switch to Flow: the work runs by itself' : `Opens when every Autonomous switch is on. Off now: ${f.missing.join(', ')}`)}">${flowIcon()}Flow</button>`
    : '';
  const toggle = t.mode
    ? `<div class="segmode" role="group" aria-label="Mode">${(['dev', 'po'] as const).map((m) => `<button type="button" class="${now === m ? 'on' : ''}" data-act="mode" data-data="${m}" aria-pressed="${now === m}"${now === m ? ' disabled' : ` title="Switch to ${MODE_LABEL[m]} mode"`}>${MODE_LABEL[m]}</button>`).join('')}${flow}</div>`
    : '<div class="segmode"><button type="button" data-act="mode" title="The mode could not be read">Mode ?</button></div>';
  return `<span class="brand">${esc(COCKPIT_NAME)}</span>${toggle}`;
}

/** 41200 -> "41K"; under a thousand it stays a plain number. */
const kilo = (n: number): string => (n >= 1000 ? `${Math.round(n / 1000)}K` : String(Math.round(n)));

const ICON_BELL = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M4 11V7a4 4 0 0 1 8 0v4l1 1H3z"></path><path d="M6.5 13.5a1.6 1.6 0 0 0 3 0"></path></svg>';
const ICON_COG = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><circle cx="8" cy="8" r="2.2"></circle><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M3.4 12.6l1.4-1.4M11.2 4.8l1.4-1.4"></path></svg>';
const ICON_SEARCH = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="7" cy="7" r="4.5"></circle><path d="M10.5 10.5 14 14"></path></svg>';
const ICON_REFRESH = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"></path><path d="M13.5 2.5v3.6H9.9"></path></svg>';

export function renderTopRight(t: TopBar): string {
  const side = `<span class="tchip lamp ${t.sidecar}" title="${esc(sidecarLabel(t.sidecar))}"><i aria-hidden="true"></i><span>${t.sidecar === 'up' ? 'Sidecar' : t.sidecar === 'down' ? 'Sidecar down' : 'Sidecar ?'}</span></span>`;
  const chip = autonomousChip(t.autonomousCount ?? (t.autonomous ? AUTONOMY_SKIPS.length : 0), t.autonomousTotal);
  const auto = `<button type="button" class="chip-btn${chip.on ? ' on' : ''}" data-act="autonomous" aria-pressed="${chip.on}" title="Autonomy settings: which questions it may skip (the five pipeline questions, development decisions, open on click)">${esc(chip.text)}</button>`;
  const cn = t.creditsNum;
  const credits = cn
    ? `<span class="tchip" title="Copilot credits used today"><span>Credits</span><span class="mono">${Math.round(cn.used)}${cn.cap ? ` / ${Math.round(cn.cap)}` : ''}</span>${cn.cap ? `<span class="meter" aria-hidden="true"><i style="width: ${Math.max(0, Math.min(100, Math.round((cn.used / cn.cap) * 100)))}%"></i></span>` : ''}</span>`
    : t.credits
      ? `<span class="tchip" title="Copilot credits"><span>Credits</span><span class="mono">${esc(t.credits)}</span></span>`
      : '<span class="tchip" title="The credit budget could not be read"><span>Credits</span><span class="mono">n/a</span></span>';
  const c = t.context;
  const ctx = c ? `<span class="tchip${c.near ? ' readout near' : ''}" title="${esc(c.text)}"><span>Context</span><span class="mono">${c.used !== undefined ? `${kilo(c.used)}${c.cap ? ` / ${kilo(c.cap)}` : ''}` : esc(c.text)}</span></span>` : '';
  // The bell keeps the 2.0 chip; its count is amber and shown only above 0; the chip is highlighted while the tray is open.
  const bell = `<button type="button" class="jobs-bell${t.tray ? ' on' : ''}" data-act="bell" aria-haspopup="dialog" aria-expanded="${t.tray === true}" aria-label="Notifications, ${t.unread === 0 ? 'none' : t.unread} unread" title="Notifications">${ICON_BELL}${t.unread > 0 ? `<span class="cnt">${t.unread}</span>` : ''}</button>`;
  const stop = t.stopped
    ? t.stoppedBy
      ? `<button type="button" class="chip-btn warn" data-act="resume" title="${esc(t.stoppedBy)}. Resume J.O.B.S.">Stopped: ${/credit/i.test(t.stoppedBy) ? 'credit cap' : 'by J.O.B.S'} · Resume</button>`
      : '<button type="button" class="chip-btn warn" data-act="resume" title="The kill switch is on. Resume J.O.B.S.">Resume</button>'
    : `<button type="button" class="chip-btn danger" data-act="stop" title="Stop everything: the kill switch">Stop all${t.running ? ` (${t.running})` : ''}</button>`;
  const cog = `<button type="button" class="cog${t.config ? ' on' : ''}" data-act="config" aria-label="Configuration" title="Configuration: settings, setup, agents and the mechanism">${ICON_COG}</button>`;
  // The bell chip sits before Stop all (2026-10-22 had it beside the cog, an icon with no chip).
  void credits;
  void ctx;
  return `${side}${auto}${bell}${stop}${cog}`;
}

/** The one banner under the top bar (the best Claude model is Sonnet). Empty when there is none. */
export function renderModelBanner(t: TopBar): string {
  if (!t.modelBanner) return '';
  return `<div class="mbanner" role="status"><span>${esc(t.modelBanner)}</span><button type="button" class="quiet" data-act="model-banner-dismiss" title="Hide this until the list of Copilot models changes">Dismiss</button></div>`;
}

/** "PRs 1 min ago" (the design): the age is said once, here; the left text is only "Updated" or "Stale · Press to refresh". */
const agoShort = (f: FreshnessView, now: number): string => {
  if (f.at === undefined) return '';
  const min = Math.floor(Math.max(0, now - f.at) / 60_000);
  return `PRs ${min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`}`;
};
const freshText = (f: FreshnessView): string => (/^Updated/.test(f.text) ? 'Updated' : f.text);

function freshLine(f: FreshnessView, now: number): string {
  const busy = f.busy;
  return `<button type="button" class="fresh ${f.tone}" data-act="refresh"${busy ? ' disabled aria-busy="true"' : ''} data-at="${f.at ?? ''}" data-stale="${f.stale}" title="Refresh now (ignores the one-minute gap)"><i class="dot" aria-hidden="true"></i><span class="ft2" data-fresh-text>${esc(freshText(f))}</span><span class="mono ago" data-ago>${esc(agoShort(f, now))}</span>${ICON_REFRESH}</button>`;
}

/**
 * a ticket's PRs as one row: a dot per colour its PRs carry (all green: one green dot; green and yellow: one of each), the
 * key, how many, and a tag per state they are in, most pressing first; open, each PR's own row under it.
 */
/** How many dots, or tags, a group row stacks before the rest is folded into the overflow mark. */
export const STACK_MAX = 3;
const OVERFLOW_TONE_ORDER: readonly Tone[] = ['red', 'yellow', 'blue', 'green', 'grey'];

/**
 * the three dots of an overflow mark, coloured by what the folded items hold: each colour gets its share of the `slots` by the
 * number of PRs behind it (largest remainder, so 70% yellow and 30% green is 2 yellow and 1 green), most urgent colour first.
 */
export function overflowTones(items: readonly { tone: Tone; count: number }[], slots = 3): Tone[] {
  const byTone = new Map<Tone, number>();
  for (const i of items) byTone.set(i.tone, (byTone.get(i.tone) ?? 0) + Math.max(0, i.count));
  const total = [...byTone.values()].reduce((a, b) => a + b, 0);
  if (total === 0) return [];
  const shares = [...byTone].map(([tone, n]) => ({ tone, exact: (n / total) * slots, n }));
  const out = new Map(shares.map((s) => [s.tone, Math.floor(s.exact)]));
  let left = slots - [...out.values()].reduce((a, b) => a + b, 0);
  for (const s of [...shares].sort((a, b) => b.exact - Math.floor(b.exact) - (a.exact - Math.floor(a.exact)) || b.n - a.n || OVERFLOW_TONE_ORDER.indexOf(a.tone) - OVERFLOW_TONE_ORDER.indexOf(b.tone))) {
    if (left <= 0) break;
    out.set(s.tone, (out.get(s.tone) ?? 0) + 1);
    left--;
  }
  return OVERFLOW_TONE_ORDER.flatMap((t) => Array.from({ length: out.get(t) ?? 0 }, () => t));
}

/** A vertical stack: up to STACK_MAX items, else the first STACK_MAX - 1 and an overflow mark of three dots for the rest. */
function stack<T extends { tone: Tone; count: number }>(items: readonly T[], draw: (i: T) => string, what: (rest: readonly T[]) => string): string {
  if (items.length <= STACK_MAX) return items.map(draw).join('');
  const shown = items.slice(0, STACK_MAX - 1);
  const rest = items.slice(STACK_MAX - 1);
  const mark = `<span class="more3" title="${esc(what(rest))}">${overflowTones(rest).map((t) => `<i class="tone-${t}"></i>`).join('')}</span>`;
  return shown.map(draw).join('') + mark;
}

/** The selected row, or the rows of a selection. */
type Sel = string | ReadonlySet<string> | undefined;
const isSel = (sel: Sel, id: string): boolean => (typeof sel === 'string' ? sel === id : !!sel?.has(id));

export function renderGroup(g: QueueItem, selected: Sel, open: boolean, unread: Readonly<Record<string, number>> = {}): string {
  const n = unreadOfItem(g, unread);
  const on = isSel(selected, g.id);
  const kids = g.children ?? [];
  const tags = g.tags?.length ? g.tags : [{ label: g.state, tone: g.tone, count: kids.length }];
  const dots = g.dots?.length ? g.dots : [{ tone: g.tone, count: kids.length }];
  const summary = tags.map((t) => `${t.count} ${t.label}`).join(', ');
  const head = [
    `<div class="row prgroup ${g.group} tone-${g.tone}${open ? ' open' : ''}${on ? ' sel' : ''}${g.ignored ? ' ignored' : ''}${n > 0 ? ' un' : ''}" role="option" tabindex="0" aria-selected="${on}" aria-expanded="${open}" data-act="select" data-id="${esc(g.id)}" title="${esc(`${g.key} · ${g.title} · ${g.meta} · ${summary}`)}">`,
    `<span class="dots" aria-hidden="true">${stack(dots, (d) => `<i class="dot tone-${d.tone}"></i>`, (rest) => `and ${rest.reduce((n, d) => n + d.count, 0)} more`)}</span>`,
    `<span class="rb"><span class="rk"><span class="k mono">${esc(g.key)}</span><span class="m">${esc(g.meta)}</span></span><span class="t">${esc(g.title)}</span></span>`,
    `<span class="p share">${n > 1 ? `<span class="ub" title="${n} unread notifications">${n}</span>` : ''}<span class="more3" role="img" aria-label="${esc(summary)}" title="${esc(summary)}">${overflowTones(tags).map((t) => `<i class="tone-${t}"></i>`).join('')}</span></span>`,
    '</div>',
  ].join('');
  return open ? `${head}<div class="kids" role="group" aria-label="${esc(`${g.key} pull requests`)}">${kids.map((k) => renderRow(k, isSel(selected, k.id), unreadOfItem(k, unread))).join('')}</div>` : head;
}

/** Jira's flag on a queue row, beside the key. */
const QFLAG = '<span class="qflag" title="Flagged: an impediment" aria-label="Flagged"><svg width="11" height="11" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3.5 1.5a.75.75 0 0 1 .75.75v.6c1.2-.55 2.5-.6 3.9.05 1.3.6 2.6.6 3.95-.1a.6.6 0 0 1 .9.53v6.4a.75.75 0 0 1-.42.67c-1.75.86-3.5.9-5.15.12-1.2-.56-2.15-.52-3.18.05V14a.75.75 0 0 1-1.5 0V2.25a.75.75 0 0 1 .75-.75z"/></svg></span>';

export function renderRow(i: QueueItem, selected: boolean, unread = 0): string {
  const meta = i.stage && i.kind !== 'pr' ? `${i.stage} · ${i.meta}` : i.meta;
  const full = `${i.key} · ${i.title} · ${meta} · ${i.state}`;
  return [
    `<div class="row ${i.group} tone-${i.tone}${i.kind === 'branch' ? ' kind-branch' : ''}${selected ? ' sel' : ''}${i.ignored ? ' ignored' : ''}${unread > 0 ? ' un' : ''}" role="option" tabindex="0" aria-selected="${selected}" data-act="select" data-id="${esc(i.id)}" title="${esc(full)}">`,
    '<i class="dot" aria-hidden="true"></i>',
    `<span class="rb"><span class="rk"><span class="k mono">${esc(i.kind === 'adhoc' ? 'Ad-hoc' : i.kind === 'pr' ? `PR ${i.key}` : i.key)}</span>${i.flagged ? QFLAG : ''}<span class="m">${esc(meta)}</span></span><span class="t">${esc(i.title)}</span></span>`,
    `<span class="p">${unread > 1 ? `<span class="ub" title="${unread} unread notifications">${unread}</span>` : ''}<span class="pill">${esc(i.state)}</span></span>`,
    '</div>',
  ].join('');
}

/** One section of the queue: its heading with the count, then its rows (a group row opens into its PRs). the ITSM section is drawn by the same code. */
// F2b (request 18.2): the ITSM header carries no "+ New" button; a ServiceNow ticket is made by the command (`jobs.itsm.create`) and `jobsItsmCreate`.

function renderSection(label: string, group: string, count: number, items: readonly QueueItem[], selected: Sel, open: ReadonlySet<string>, unread: Readonly<Record<string, number>>, action = ''): string {
  return `<section class="qgrp"><div class="grp ${group}"><h3>${esc(label)}</h3>${action ? `<span class="grpend">${action}<span class="n">${count}</span></span>` : `<span class="n">${count}</span>`}</div><div role="listbox" aria-label="${esc(label)}">${items.map((i) => (i.kind === 'prgroup' ? renderGroup(i, selected, open.has(i.id), unread) : renderRow(i, isSel(selected, i.id), unreadOfItem(i, unread)))).join('')}</div></section>`;
}

/** The ITSM section on its own (PO mode draws it above its tracker with the shipped row and group; its groups are drawn open). Empty: ''. */
export function renderItsmSection(items: readonly QueueItem[], selected: string | undefined, unread: Readonly<Record<string, number>> = {}): string {
  const rows = items.filter((i) => i.group === 'itsm' && !i.ignored);
  return rows.length === 0 ? '' : renderSection('ITSM', 'itsm', rows.length, rows, selected, new Set(rows.map((i) => i.id)), unread);
}

export function renderQueue(s: CockpitViewState): string {
  // The queue column is Notifications while the whole view is on (Back returns to the queue).
  if (s.nview) return renderNotifications(s.nview.model, s.nview.digest, s.nview.historyDays);
  const unread = s.unread ?? {};
  const view = visibleQueue(s.queue, { filter: s.filter, query: s.query, showIgnored: s.showIgnored, ...(s.prKeys ? { prKeys: s.prKeys } : {}) });
  const open = new Set(s.expanded ?? []);
  const sel: Sel = s.picked && s.picked.length > 1 ? new Set(s.picked) : s.selected;
  const f = freshnessOf(s.prsRefresh, s.ticketsRefresh, s.now, s.itsmRefresh);
  const tabs = FILTERS.map((x) => `<button type="button" class="ftab${x.id === s.filter ? ' on' : ''}" data-act="filter-tab" data-data="${x.id}" aria-pressed="${x.id === s.filter}">${esc(x.label)}</button>`).join('');
  const sections = view.sections
    .filter((sec) => sec.items.length > 0)
    .map((sec) => renderSection(sec.label, sec.group, sec.count, sec.items, sel, open, unread))
    .join('');
  const none = view.total === 0 ? `<p class="empty">${s.query.trim() ? 'Nothing matches.' : s.filter === 'all' ? 'Nothing needs you and nothing is running.' : 'Nothing here.'}</p>` : '';
  return [
    freshLine(f, s.now),
    renderStaleLogins(s.staleLogins),
    `<div class="tabsq" role="group" aria-label="Filter the queue">${tabs}</div>`,
    f.note ? `<p class="fnote" role="status">${esc(f.note)}</p>` : '',
    view.queryError ? `<p class="fnote fail">${esc(view.queryError)}</p>` : view.count ? `<p class="qcount">${esc(view.count)}</p>` : '',
    `<div class="list" data-rows="dev">${sections}${none}${view.ignored > 0 ? `<button type="button" class="more" data-act="toggle-ignored">${s.showIgnored ? 'Hide' : 'Show'} ${view.ignored} ignored</button>` : ''}</div>`,
  ].join('');
}

/** What the Configuration sheet shows beside its rows: how many settings were changed, whether Expose is on, the build. */
export interface ConfigInfo {
  changed?: number;
  expose?: 'off' | 'on' | 'live';
  version?: string;
  /** PO mode: the PO autonomy page has a row here. */
  poAutonomy?: boolean;
}

const ICONS: Record<string, string> = {
  settings: '<path d="M2 4h7M12 4h2M2 8h2M7 8h7M2 12h9M14 12h0"/><circle cx="10.5" cy="4" r="1.5"/><circle cx="5.5" cy="8" r="1.5"/><circle cx="12.5" cy="12" r="1.5"/>',
  setup: '<path d="M3 8.5 6.5 12 13 4.5"/>',
  'configure-chat': '<path d="M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z"/>',
  agents: '<circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5c.6-2.6 2.6-4 5-4s4.4 1.4 5 4"/>',
  mechanism: '<circle cx="8" cy="8" r="2"/><path d="M8 2v2M8 12v2M2 8h2M12 8h2M4 4l1.4 1.4M10.6 10.6 12 12M4 12l1.4-1.4M10.6 5.4 12 4"/>',
  'po-autonomy': '<rect x="2" y="5" width="12" height="6" rx="3"/><circle cx="11" cy="8" r="1.6"/>',
  expose: '<path d="M6 3H3v10h10v-3M9 3h4v4M13 3 7.5 8.5"/>',
  commands: '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h7"/>',
  about: '<circle cx="8" cy="8" r="6"/><path d="M8 7v4M8 5v.01"/>',
};

/** The Configuration sheet (design/2.1/ConfigMenu.dc.html): one panel of rows, each one click; the pill says what needs you. */
export function renderConfig(info: ConfigInfo = {}): string {
  const row = (id: string, name: string, what: string, pill?: { text: string; tone: Tone }): string =>
    `<button type="button" class="cfgi" data-act="cfg" data-data="${id}"><span class="ic"><svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">${ICONS[id] ?? ''}</svg></span><span class="cfgt"><b>${esc(name)}</b><small>${esc(what)}</small></span>${pill ? `<span class="pill tone-${pill.tone}">${esc(pill.text)}</span>` : ''}<span class="go" aria-hidden="true">\u203a</span></button>`;
  const exposePill = info.expose === 'live' ? { text: 'On \u00b7 live', tone: 'green' as Tone } : info.expose === 'on' ? { text: 'On', tone: 'green' as Tone } : undefined;
  return [
    '<section class="sheet" aria-label="Configuration">',
    '<div class="lbl" style="padding: 8px 12px 4px">Configuration</div>',
    row('settings', 'Settings', 'Every setting, changes save as you make them', info.changed ? { text: `${info.changed} changed`, tone: 'blue' } : undefined),
    row('setup', 'Setup', 'Guided: the agent sets it up, then verifies'),
    row('configure-chat', 'Configure in chat', 'Ask for any setting in words; the agent shows each change before it saves'),
    row('agents', 'Agents', 'Who does each step, and what runs without asking'),
    row('mechanism', 'Mechanism', 'Rebuild and edit what runs'),
    ...(info.poAutonomy ? [row('po-autonomy', 'PO autonomy', 'The six PO switches, Stop all, and what they did lately')] : []),
    row('expose', 'Expose', 'Share J.O.B.S with your other chats', exposePill),
    '<div class="hr"></div>',
    row('commands', 'Commands', 'Every J.O.B.S command, in the command palette'),
    row('about', 'About', info.version ? `Version ${info.version}` : 'What J.O.B.S is and which build this is'),
    '</section>',
  ].join('');
}

/** The Focus region: an item, the Configuration section, or the empty state. */
export function renderFocusRegion(s: CockpitViewState): string {
  if (s.config) return renderConfig(s.configInfo);
  if (s.set && !s.nview) return renderSetFocus(s.set);
  // In the whole view the focus pane stays on the right: the item of the selected notification with what happened under it.
  if (s.nview && !s.focus && !s.notifFocus) return renderNotifyFocusEmpty();
  return (s.focus || !s.notifFocus ? renderFocus(s.focus) : '') + (s.notifFocus ? renderWhatHappened(s.notifFocus) : '');
}

/** The tray host: empty while the tray is closed. */
export function renderTrayHost(s: Pick<CockpitViewState, 'tray'>): string {
  return s.tray ? renderTray(s.tray) : '';
}

// ---------------------------------------------------------------------------------------------------------------------- script

export const SCRIPT = `
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (sel) => document.querySelector(sel);
  const post = (m) => vscode.postMessage(m);
  let floatRow = null, floatFor = null, floatWant = 0, leaveTimer = null;

  function dropFloat() { if (floatRow) { floatRow.remove(); floatRow = null; floatFor = null; } }
  function showFloat(row) {
    if (matchMedia('(max-width: 760px)').matches) return;
    // A row whose text all fits has nothing to show: no copy over it
    const parts = [...row.querySelectorAll('.k, .t, .m')];
    if (parts.length && parts.every((x) => x.clientWidth > 0 && x.scrollWidth <= x.clientWidth + 1)) { dropFloat(); return; }
    // Still over the same row (back from the gap under a shorter float, or from the float onto its row): widen again, never re-create.
    if (floatFor === row) { clearTimeout(leaveTimer); if (floatRow) floatRow.style.width = floatWant + 'px'; return; }
    dropFloat();
    const r = row.getBoundingClientRect();
    const c = row.cloneNode(true);
    c.classList.add('rowfloat');
    c.removeAttribute('id');
    c.style.left = r.left + 'px'; c.style.top = r.top + 'px'; c.style.width = r.width + 'px'; c.style.height = r.height + 'px';
    document.body.appendChild(c);
    // Natural width of the longest line, capped at about 760 px and at the window.
    c.style.width = 'max-content'; c.style.maxWidth = Math.min(760, window.innerWidth - r.left - 8) + 'px';
    const want = Math.max(r.width, Math.min(c.getBoundingClientRect().width, 760, window.innerWidth - r.left - 8));
    c.style.width = r.width + 'px'; c.style.maxWidth = '';
    void c.offsetWidth;
    c.style.width = want + 'px'; c.style.height = '';
    floatRow = c; floatFor = row; floatWant = want;
    // Leaving the float for the row it stands for is not leaving the row: the width holds until the pointer is off both.
    c.addEventListener('mouseleave', (e) => { if (e.relatedTarget && floatFor && floatFor.contains(e.relatedTarget)) return; hideFloat(); });
  }
  function hideFloat() {
    if (!floatRow) return;
    const c = floatRow, r = floatFor ? floatFor.getBoundingClientRect() : null;
    if (r) c.style.width = r.width + 'px';
    clearTimeout(leaveTimer); leaveTimer = setTimeout(() => { if (floatRow === c) dropFloat(); }, 150);
  }
  document.addEventListener('mouseover', (e) => { const row = e.target.closest && e.target.closest('.list .row'); if (row) { clearTimeout(leaveTimer); showFloat(row); } });
  // Moving between the parts of one row (key, title, pill) fires mouseout too: only leaving the row itself hides the float.
  document.addEventListener('mouseout', (e) => { const row = e.target.closest && e.target.closest('.list .row'); const to = e.relatedTarget; if (row && !(to && (row.contains(to) || (floatRow && floatRow.contains(to))))) hideFloat(); });
  document.addEventListener('focusin', (e) => { const row = e.target.closest && e.target.closest('.list .row'); if (row) showFloat(row); else dropFloat(); });
  document.addEventListener('focusout', (e) => { if (e.target.closest && e.target.closest('.list .row')) hideFloat(); });
  document.addEventListener('scroll', dropFloat, true);

  const box = $('#cmd');
  let qTimer;
  function sendQuery() { post({ type: 'query', query: box.value }); }
  box.addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(sendQuery, 150); });
  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { box.value = ''; clearTimeout(qTimer); sendQuery(); box.blur(); }
    else if (e.key === 'Enter' && (box.value.trim().startsWith('>') || /^\\/[A-Za-z][^\\/]*$/.test(box.value.trim()))) { post({ type: 'run-command', text: box.value.trim().slice(1).trim() }); box.value = ''; sendQuery(); }
  });
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') { e.preventDefault(); box.focus(); box.select(); }
    // Esc closes the tray.
    if (e.key === 'Escape' && document.querySelector('#trayhost .tray')) { e.preventDefault(); post({ type: 'notify', op: 'tray-close' }); }
  });
  // A click outside the tray (and not on the bell, which toggles it) closes it.
  document.addEventListener('mousedown', (e) => {
    if (!document.querySelector('#trayhost .tray')) return;
    // A tray line opens its item on the press (a menu's way), so a redraw before the release can never swallow it; its own action button keeps its click
    const line = e.button === 0 && e.target.closest ? e.target.closest('#trayhost [data-act="n-open"]') : null;
    if (line && !(e.target.closest && e.target.closest('button'))) {
      e.preventDefault();
      window.__trayOpened = Date.now();
      dropFloat(); showFocusColumn(true);
      post({ type: 'notify', op: 'open', entry: line.getAttribute('data-entry') || undefined, item: line.getAttribute('data-item') || undefined });
      return;
    }
    if (e.target.closest && (e.target.closest('.tray') || e.target.closest('[data-act="bell"]'))) return;
    post({ type: 'notify', op: 'tray-close' });
  });
  // The tray hangs under the bell: its right edge on the bell's, kept inside the window; the caret points at the bell.
  function placeTray() {
    const tray = document.querySelector('#trayhost .tray'), bell = document.querySelector('[data-act="bell"]');
    if (!tray || !bell || !tray.style || !tray.style.setProperty || !bell.getBoundingClientRect) return;
    const b = bell.getBoundingClientRect(), w = tray.getBoundingClientRect().width || 360;
    const narrow = typeof matchMedia === 'function' && matchMedia('(max-width: 760px)').matches;
    // Wide: the tray's right edge on the bell's. Narrow (design/2.2): 360px, right-aligned to the window, the caret still pointing at the bell.
    const right = narrow ? 12 : Math.max(12, Math.min(window.innerWidth - b.right, window.innerWidth - w - 12));
    tray.style.setProperty('--tray-right', right + 'px');
    const caret = Math.max(14, Math.min(w - 24, (window.innerWidth - right) - (b.left + b.width / 2) - 5));
    tray.style.setProperty('--caret', caret + 'px');
    tray.style.top = Math.round(b.bottom + 13) + 'px';
  }
  window.addEventListener('resize', placeTray);

  function showFocusColumn(on) { document.body.classList.toggle('show-focus', on); }
  // ad-hoc work's title edits in place. Enter renames (the host renames the row, its chat link and the chat), Esc or leaving the box
  // puts the title back unchanged.
  function startRename(btn) {
    const h = btn.parentElement;
    if (!h) return null;
    const inp = document.createElement('input');
    inp.type = 'text'; inp.className = 'ft-input'; inp.value = btn.textContent; inp.maxLength = 80;
    inp.setAttribute('aria-label', 'New name for this ad-hoc work and its chat'); inp.setAttribute('data-old', btn.textContent);
    h.replaceChildren(inp); inp.focus(); inp.select();
    return inp;
  }
  function endRename(inp) {
    const h = inp.parentElement;
    if (!h) return;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'ft-rename'; b.setAttribute('data-act', 'adhoc-rename-edit'); b.title = 'Rename this ad-hoc work and its chat';
    b.textContent = inp.getAttribute('data-old') || '';
    h.replaceChildren(b);
  }
  document.addEventListener('keydown', (e) => {
    const inp = e.target;
    if (!inp || !inp.classList || !inp.classList.contains('ft-input')) return;
    if (e.key === 'Enter') { e.preventDefault(); const v = inp.value.trim(); if (!v || v === inp.getAttribute('data-old')) { endRename(inp); return; } inp.disabled = true; post({ type: 'act', act: 'adhoc-rename', text: v }); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endRename(inp); }
  });
  document.addEventListener('focusout', (e) => { const inp = e.target; if (inp && inp.classList && inp.classList.contains('ft-input') && !inp.disabled && inp.isConnected) endRename(inp); });
  // The PO pickers (po/cockpit/picker.ts). A Jira ticket's Classification ([data-cpick]) draws its lists closed and opens them here, under the
  // field, with no round trip; the Create view's and a batch's are kept open by the host (their box posts pick-open), and close by their own box.
  const cpOpen = () => document.querySelector('[data-cpick].open');
  const hostPickOpen = () => document.querySelector('.pick.open[aria-haspopup="listbox"]:not([data-act="po-pick"])');
  function pickFilter(el) {
    const q = el.value.trim().toLowerCase();
    el.closest('.menu').querySelectorAll('.mi[data-filter]').forEach((m) => { m.style.display = !!q && m.getAttribute('data-filter').indexOf(q) < 0 ? 'none' : ''; });
  }
  function cpClose(back) {
    const f = cpOpen(); if (!f) return;
    f.classList.remove('open');
    const mn = f.querySelector('.menu'), b = f.querySelector('.pick');
    if (mn) mn.hidden = true;
    if (b) { b.classList.remove('open'); b.setAttribute('aria-expanded', 'false'); if (back) b.focus({ preventScroll: true }); }
  }
  // keep: what the open list had before a redraw (its search, its ticks, the option or box with the cursor)
  function cpShow(f, keep) {
    cpClose(false);
    const mn = f.querySelector('.menu'), b = f.querySelector('.pick');
    if (!mn || !b || b.disabled) return;
    f.classList.add('open'); mn.hidden = false; b.classList.add('open'); b.setAttribute('aria-expanded', 'true');
    floatMenu(mn);
    const s = mn.querySelector('[data-po-search]');
    if (!keep) {
      // a fresh open starts from the field's value: no search, the ticks it holds
      if (s && s.value) { s.value = ''; pickFilter(s); }
      mn.querySelectorAll('.mi[data-data="tick"]').forEach((m) => { const on = m.hasAttribute('data-now'); m.setAttribute('aria-selected', String(on)); m.classList.toggle('on', on); });
    }
    if (keep) {
      if (keep.ticks) mn.querySelectorAll('.mi[data-data="tick"]').forEach((m) => { const on = keep.ticks.indexOf(m.getAttribute('data-id')) >= 0; m.setAttribute('aria-selected', String(on)); m.classList.toggle('on', on); });
      if (s && keep.q) { s.value = keep.q; pickFilter(s); }
      const at = keep.at !== null ? [...mn.querySelectorAll('.mi')].find((m) => m.getAttribute('data-id') === keep.at) : null;
      if (at) { at.focus({ preventScroll: true }); return; }
      if (!keep.inside) return;
    }
    const first = s || mn.querySelector('.mi.on') || mn.querySelector('.mi');
    if (first) first.focus({ preventScroll: true });
  }
  function pickClose(f) {
    if (!f) return;
    if (f.hasAttribute('data-cpick')) { cpClose(true); return; }
    if (f.hasAttribute('data-ask')) { const c = f.querySelector('[data-act="ask"][data-data="cancel"]'); if (c) c.click(); return; }
    const b = f.querySelector('.pick.open'); if (!b) return;
    window.__pickWant = { act: b.getAttribute('data-act'), data: b.getAttribute('data-data'), id: b.getAttribute('data-id'), search: false };
    b.click();
  }
  // An open picker list floats over the page, fixed at its box (under it, above it when there is no
  // room below), scrolling inside itself, moved with any scroll or resize, and closed when its box leaves the view. Nothing on the page moves for it.
  function floatMenu(mn) {
    const f = mn.closest('.u-rel'), b = f ? f.querySelector('.pick[aria-haspopup="listbox"]') : null;
    if (!b || mn.hidden) return;
    const r = b.getBoundingClientRect(), vh = window.innerHeight, vw = window.innerWidth;
    let top = 0, bottom = vh;
    for (let p = b.parentElement; p && p !== document.body; p = p.parentElement) { if (/(auto|scroll|hidden)/.test(getComputedStyle(p).overflowY)) { const pr = p.getBoundingClientRect(); top = Math.max(top, pr.top); bottom = Math.min(bottom, pr.bottom); } }
    if (r.bottom < top || r.top > bottom) { if (!mn.hasAttribute('data-closing')) { mn.setAttribute('data-closing', ''); pickClose(f); } return; }
    mn.classList.add('float');
    mn.style.position = 'fixed'; mn.style.top = '0px'; mn.style.left = '0px'; mn.style.maxHeight = '';
    // where "fixed" starts (a containing block other than the window, e.g. a container query box, moves it): measured, then taken off
    const o = mn.getBoundingClientRect();
    const below = vh - r.bottom - 8, above = r.top - 8, want = Math.min(mn.scrollHeight, 360);
    const up = below < want && above > below;
    const maxH = Math.max(120, Math.min(360, up ? above : below));
    mn.style.maxHeight = maxH + 'px';
    const h = Math.min(mn.scrollHeight, maxH), w = Math.max(r.width, 220);
    mn.style.width = w + 'px';
    mn.style.top = ((up ? r.top - 4 - h : r.bottom + 4) - o.top) + 'px';
    mn.style.left = (Math.max(8, Math.min(r.left, vw - w - 8)) - o.left) + 'px';
    mn.classList.toggle('up', up);
  }
  const floatAll = () => document.querySelectorAll('.u-rel > .menu[role="listbox"]:not([hidden])').forEach(floatMenu);
  document.addEventListener('scroll', floatAll, true);
  window.addEventListener('resize', floatAll);
  // In Flow several tickets are on screen at once: a button inside one of them first says which, so it acts on that one and not on the last selected
  document.addEventListener('click', (e) => { const f = e.target.closest && e.target.closest('[data-act]') && e.target.closest('[data-flow-item]'); if (f) post({ type: 'flow-at', id: f.getAttribute('data-flow-item') }); }, true);
  document.addEventListener('change', (e) => { const s = e.target; if (s && s.matches && s.matches('[data-act-change]')) post({ type: 'act', act: s.getAttribute('data-act-change'), data: s.value }); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented) { const x = document.querySelector('.fl-pane [data-k="flow-close"]'); if (x) x.click(); } });
  document.addEventListener('click', (e) => {
    // The PO Overview's Sort dropdown opens and closes on the page; a click anywhere else closes it.
    const sp = e.target.closest && e.target.closest('.sortpick');
    document.querySelectorAll('.sortmenu:not([hidden])').forEach((mn) => { if (!sp || !sp.contains(mn)) { mn.hidden = true; const c = mn.parentElement.querySelector('[data-act="po-sort-open"]'); if (c) c.setAttribute('aria-expanded', 'false'); } });
    const pf = e.target.closest && e.target.closest('.u-rel');
    const cpo = cpOpen(); if (cpo && cpo !== pf) cpClose(false);
    const hpo = hostPickOpen(); if (hpo && !(pf && pf.contains(hpo))) hpo.click();
    const t = e.target.closest && e.target.closest('[data-act]');
    if (!t || t.disabled) return;
    // A button in a section's header (the Create view's Suggest) does its own act; it does not open or close the section
    if (t.tagName === 'BUTTON' && t.parentElement && t.parentElement.tagName === 'SUMMARY') e.preventDefault();
    // A button that runs a while (a model call, research, Create) turns at once: off, spinning, saying what it does, so a second click starts nothing
    const busyLab = t.getAttribute('data-busy');
    if (busyLab) {
      const lab = busyLab;
      setTimeout(() => { t.__busyWas = { kids: [...t.childNodes], off: t.disabled }; t.setAttribute('data-busy-local', ''); t.disabled = true; t.setAttribute('aria-busy', 'true'); const sp = document.createElement('i'); sp.className = 'spin'; sp.setAttribute('aria-hidden', 'true'); t.replaceChildren(sp, lab); }, 0);
    }
    const act = t.getAttribute('data-act');
    const data = t.getAttribute('data-data') || undefined;
    // A question J.O.B.S asks in the page (pageAsk.ts): ticks stay on the page until Select; one answer, a single pick or Cancel goes to the host
    if (act === 'ask') {
      const card = t.closest('[data-ask]'), aid = t.getAttribute('data-id');
      if (data === 'tick') { const on = t.getAttribute('aria-selected') !== 'true'; t.setAttribute('aria-selected', String(on)); t.classList.toggle('on', on); return; }
      if (data === 'one') { post({ type: 'ask', id: aid, op: 'done', ids: [t.getAttribute('data-value')] }); return; }
      if (data === 'done') { const inp = card ? card.querySelector('[data-ask-input]') : null; const ids = card ? [...card.querySelectorAll('.mi[aria-selected="true"]')].map((x) => x.getAttribute('data-value')) : []; post({ type: 'ask', id: aid, op: 'done', value: inp ? inp.value : undefined, ids }); return; }
      post({ type: 'ask', id: aid, op: data, value: t.getAttribute('data-value') || undefined });
      return;
    }
    if (act === 'po-pick') {
      const f = t.closest('[data-cpick]'); if (!f) return;
      if (data === 'open') { if (f.classList.contains('open')) cpClose(true); else cpShow(f); return; }
      if (data === 'tick') { const on = t.getAttribute('aria-selected') !== 'true'; t.setAttribute('aria-selected', String(on)); t.classList.toggle('on', on); return; }
      if (data === 'apply') {
        const opts = [...f.querySelectorAll('.mi[data-data="tick"]')];
        const same = opts.every((m) => (m.getAttribute('aria-selected') === 'true') === m.hasAttribute('data-now'));
        const ids = opts.filter((m) => m.getAttribute('aria-selected') === 'true').map((m) => m.getAttribute('data-id'));
        cpClose(true);
        if (!same) post({ type: 'act', act: 'po-classify', data: t.getAttribute('data-id'), ids });
        return;
      }
      cpClose(true);
      return;
    }
    // a Classification option: the value the ticket holds posts nothing; None of Epic is the empty id
    if (act === 'po-classify' && t.closest('[data-cpick]')) {
      cpClose(true);
      if (!t.hasAttribute('data-now')) post({ type: 'act', act, data, id: t.getAttribute('data-id') || '' });
      return;
    }
    if (t.matches('.pick[aria-haspopup="listbox"]')) window.__pickWant = { act, data: t.getAttribute('data-data'), id: t.getAttribute('data-id'), search: !t.classList.contains('open') };
    if (act === 'po-sort-open') {
      const mn = t.parentElement.querySelector('.sortmenu');
      if (mn) { mn.hidden = !mn.hidden; t.setAttribute('aria-expanded', String(!mn.hidden)); if (!mn.hidden) { const on = mn.querySelector('.mi.on') || mn.querySelector('.mi'); if (on) on.focus(); } }
      return;
    }
    // The Dev/PO switch shows the mode clicked at once; the host redraws the page in it
    if (act === 'mode' && data) { document.querySelectorAll('.segmode [data-act="mode"]').forEach((b) => b.classList.toggle('on', b.getAttribute('data-data') === data)); document.body.classList.add('mode-switching'); }
    if (act === 'po-sort' && sp) { const mn = sp.querySelector('.sortmenu'); if (mn) mn.hidden = true; }
    if (act === 'adhoc-rename-edit') { startRename(t); return; }
    if (act === 'choice-apply') {
      const box = t.closest('.decision'), set = box && box.querySelector('.dchoice');
      if (!set) return;
      const picked = [...set.querySelectorAll('input.dpick:checked')];
      if (!picked.length) { set.classList.add('dchoice-want'); setTimeout(() => set.classList.remove('dchoice-want'), 900); return; }
      // Stop and the person's own words are answers of their own, even on a checklist question
      const solo = picked.find((p) => p.hasAttribute('data-solo'));
      const first = solo || picked[0], oact = first.getAttribute('data-opt-act');
      let odata = first.getAttribute('data-opt-data') || undefined;
      // an option with its own box sends what is written in it; an empty box is asked for, nothing is sent
      const wbox = first.closest('.dopt') && first.closest('.dopt').querySelector('textarea.owords');
      if (wbox) {
        const words = wbox.value.trim();
        if (!words) { wbox.classList.add('want'); wbox.focus(); setTimeout(() => wbox.classList.remove('want'), 900); return; }
        post({ type: 'card-choice', id: set.getAttribute('data-item') || '', q: set.getAttribute('data-q') || '', options: [...set.querySelectorAll('input.dpick')].map((x) => ({ id: x.value, label: x.getAttribute('data-label') || '', recommended: x.hasAttribute('data-rec') })), chosen: [first.value], act: oact });
        post({ type: 'act', act: oact, data: odata, text: words });
        return;
      }
      if (oact === 'q-apply' && odata) {
        try {
          const base = JSON.parse(odata);
          base[3] = set.getAttribute('data-select') === 'many' && !solo ? picked.slice(1).map((p) => JSON.parse(p.getAttribute('data-opt-data'))[2]) : [...first.closest('.dopt').querySelectorAll('input.ditem-pick:checked')].map((x) => x.value);
          odata = JSON.stringify(base);
        } catch { /* sent as it is */ }
      }
      post({ type: 'card-choice', id: set.getAttribute('data-item') || '', q: set.getAttribute('data-q') || '', options: [...set.querySelectorAll('input.dpick')].map((x) => ({ id: x.value, label: x.getAttribute('data-label') || '', recommended: x.hasAttribute('data-rec') })), chosen: picked.map((x) => x.value), act: oact });
      // the acts the page posts as messages of their own, as their buttons did
      if (oact === 'group-merge') { post({ type: 'merge-all-click', data: odata }); return; }
      if (oact === 'start-click') { post({ type: 'start-click', phase: odata }); return; }
      // a PO option carries its item, the reply it posts and the "record as a decision" box with it
      const oid = first.getAttribute('data-opt-id'), otext = first.getAttribute('data-opt-text'), flag = box.querySelector('input.dflag');
      post({ type: 'act', act: oact, data: odata, ...(oid ? { id: oid } : {}), ...(otext !== null ? { text: otext } : {}), ...(flag ? { flag: flag.checked } : {}) });
      return;
    }
    // The notifications (the bell, the tray, the whole view). A row or a line also brings the focus column in on a narrow window.
    if (act === 'bell') { post({ type: 'notify', op: 'tray-toggle' }); return; }
    // The press already opened it (mousedown above); the click that follows is not sent twice
    if (act === 'n-open' && window.__trayOpened && Date.now() - window.__trayOpened < 1500) { window.__trayOpened = 0; return; }
    if (act && act.indexOf('n-') === 0) {
      if (act === 'n-select' || act === 'n-open' || (act === 'n-action' && data === 'focus')) { dropFloat(); showFocusColumn(true); }
      if (act === 'n-back') showFocusColumn(false);
      post({ type: 'notify', op: act.slice(2), entry: t.getAttribute('data-entry') || undefined, item: t.getAttribute('data-item') || undefined, data });
      return;
    }
    if (act === 'select') {
      // On the Dev queue (a row or its hover float), Ctrl-click (Cmd-click on macOS) adds or takes a row, Shift-click adds a run (rowMenu.ts nextSelection)
      const how = devRow(t) ? selectHow(e) : undefined;
      dropFloat();
      if (how) { post({ type: 'select-more', id: t.getAttribute('data-id'), how }); return; }
      showFocusColumn(true); post({ type: 'select', id: t.getAttribute('data-id') }); return;
    }
    // S1 (PO surface, po/cockpit): a suggestion fills the reply box; the buttons send its text and the decision checkbox with them.
    if (act === 'po-suggest') { const r = document.getElementById('po-reply'); if (r) { r.value = data || ''; r.focus(); } return; }
    // S3 (the Batch view): a question's answer goes with the tickets ticked in its list, and a button names the box whose text goes with it.
    if (act === 'po-batch') {
      // A row's Gap puts its question on the card, then the page goes there
      const goto = t.getAttribute('data-po-goto'); if (goto) setTimeout(() => poGoto(goto), 80);
      const from = t.getAttribute('data-from'), src = from ? document.querySelector('[data-po-field="' + from + '"]') : null, id = t.getAttribute('data-id') || undefined;
      const pick = data === 'answer' ? id : data === 'maybe' ? 'maybe' : data === 'type' ? 'type' : undefined;
      const ids = pick ? [...document.querySelectorAll('input[data-pick="' + pick + '"]:checked')].map((c) => c.value) : undefined;
      post({ type: 'act', act, data, id, text: src ? src.value : undefined, ids });
      return;
    }
    // S4 (the Board): a button may name the box whose text goes with it (the dispatch source); a card's title opens it.
    if (act === 'po-board') {
      showFocusColumn(data !== 'overview'); // the Board is the focus column of a narrow window (and "← Overview" goes back to the tracker)
      const from = t.getAttribute('data-from'), src = from ? document.querySelector('[data-po-field="' + from + '"]') : null;
      post({ type: 'act', act, data, id: t.getAttribute('data-id') || undefined, text: src ? src.value : undefined });
      return;
    }
    if (act === 'po-research') {
      const from = t.getAttribute('data-from'), src = from ? document.querySelector('[data-po-field="' + from + '"]') : null;
      post({ type: 'act', act, data, id: t.getAttribute('data-id') || undefined, text: src ? src.value : undefined });
      return;
    }
    // A chip of the Create view's "What's left" strip: to that section's field, on the page itself
    if (act === 'po-goto') { poGoto(t.getAttribute('data-po-goto')); return; }
    if (act === 'po-draft') {
      const from = t.getAttribute('data-from'), src = from ? document.querySelector('[data-po-field="' + from + '"]') : null;
      post({ type: 'act', act, data, id: t.getAttribute('data-id') || undefined, text: src ? src.value : undefined });
      // A list's add box is emptied once its text is sent, and keeps the cursor for the next one
      if (src && src.hasAttribute('data-po-enter') && src.value.trim()) { src.value = ''; src.removeAttribute('data-dirty'); grow(src); src.focus(); }
      return;
    }
    if (act === 'po-option') { const r = document.getElementById('po-reply'), c = document.getElementById('po-record'); post({ type: 'act', act, data, id: t.getAttribute('data-id') || undefined, text: r ? r.value : undefined, flag: c ? c.checked : undefined }); return; }
    if (act === 'config') showFocusColumn(true);
    if (act === 'back') { showFocusColumn(false); post({ type: 'back' }); return; }
    // close-out: a narrow window shows one column. The tracker's Overview button brings the Overview in (nothing selected), its Tracker button goes back.
    if (act === 'po-overview') { showFocusColumn(true); post({ type: 'back' }); return; }
    if (act === 'po-tracker') { showFocusColumn(false); return; }
    if (act === 'merge') { post({ type: 'merge-click', id: t.getAttribute('data-id'), headSha: t.getAttribute('data-sha') }); return; }
    if (act === 'group-merge') { post({ type: 'merge-all-click', data: t.getAttribute('data-data') }); return; }
    if (act === 'done-publish') { const n = document.getElementById('merge-note'); post({ type: 'done-publish', id: t.getAttribute('data-id'), text: n ? n.value : '' }); return; }
    if (act === 'start-click') { post({ type: 'start-click', phase: t.getAttribute('data-phase') }); return; }
    if (act === 'pr-approve' || act === 'pr-request-changes' || act === 'plan-approve' || act === 'itsm-confirm' || act === 'gate-revise' || act === 'gate-replan' || act === 'gate-other') { const v = document.querySelector('textarea.vtext'); post({ type: 'act', act, data: t.getAttribute('data-data') || undefined, text: v ? v.value : undefined }); return; }
    post({ type: 'act', act, data, id: t.getAttribute('data-id') || undefined });
  });
  // The Verdict card: Request Changes needs a comment, so it is off while the text is empty (Approve then posts no comment).
  const syncVerdict = () => {
    const v = document.getElementById('verdict-text');
    const rc = document.querySelector('[data-act="pr-request-changes"]');
    if (!v || !rc) return;
    if (!rc.hasAttribute('data-title')) rc.setAttribute('data-title', rc.title || '');
    const empty = !v.value.trim();
    rc.disabled = empty;
    rc.title = empty ? 'Request Changes needs a comment: write what should change' : rc.getAttribute('data-title');
  };
  document.addEventListener('input', (e) => { if (e.target && e.target.id === 'verdict-text') syncVerdict(); });
  // A decision card the person has touched is kept across redraws; writing in an option's own box picks that option
  const dcTouch = (e) => {
    const t = e.target, f = t && t.closest ? t.closest('fieldset.dchoice') : null;
    if (!f) return;
    f.setAttribute('data-touched', '1');
    if (t.matches && t.matches('textarea.owords')) {
      const p = t.closest('.dopt') ? t.closest('.dopt').querySelector('input.dpick') : null;
      if (p && !p.checked && !p.disabled) { if (p.type === 'radio') p.checked = true; else { f.querySelectorAll('input.dpick:checked').forEach((x) => { x.checked = false; }); p.checked = true; } }
    }
  };
  document.addEventListener('input', dcTouch);
  document.addEventListener('change', dcTouch);
  document.addEventListener('focusin', (e) => { if (e.target && e.target.matches && e.target.matches('textarea.owords')) dcTouch(e); });
  // An open board. The filter narrows the cards on the page (the host keeps the text for the next draw); a card is dragged onto a column
  // of the same board and the host does what Jira does with it. A redraw that comes during a drag waits for the drop (it would take the card away).
  // An open board is filtered by the host, with Dev's search (the query goes as for the queue)
  // Several cards: Ctrl/Cmd-click adds or takes one, Shift-click takes the run from the last one clicked, a plain click picks only it; Esc lets go.
  // Dragging one of the picked cards takes all of them to the column it is dropped on.
  window.__wsel = window.__wsel || new Set();
  let wselLast = null;
  const wselPaint = () => {
    const keys = new Set([...document.querySelectorAll('.bcard[data-drag-key]')].map((c) => c.getAttribute('data-drag-key')));
    [...window.__wsel].forEach((k) => { if (!keys.has(k)) window.__wsel.delete(k); });
    document.querySelectorAll('.bcard[data-drag-key]').forEach((c) => c.classList.toggle('sel', window.__wsel.has(c.getAttribute('data-drag-key'))));
    const bar = document.getElementById('wb-selbar');
    if (bar) { const n = window.__wsel.size; bar.hidden = n < 2; bar.textContent = n + ' selected · drag one to move them all · Esc to clear'; }
  };
  window.__wselPaint = wselPaint;
  // What a card can be given is a right-click away, never a button on the card that a stray click could press. On one card: its own
  // actions; on a card of the selection: the selection's ("Mark 4 as refined"); on a column (its name, or its empty room): "Mark all 21 as refined".
  // Each is staged in Pending changes (nothing reaches Jira until Apply). The counts say how many each one applies to.
  const W_ICO = {
    open: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="2"/><path d="M5.5 6.5h5M5.5 9.5h3"/></svg>',
    jira: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M6.5 3H3v10h10V9.5M9 3h4v4M13 3 7.5 8.5"/></svg>',
    flag: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true" style="color: var(--queue-yellow)"><path d="M4 14V2.5M4 3c1.3-.7 2.7-.7 4 0s2.7.7 4 0v6c-1.3.7-2.7.7-4 0s-2.7-.7-4 0"/></svg>',
    unflag: '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M4 14V2.5M4 3c1.3-.7 2.7-.7 4 0s2.7.7 4 0v6c-1.3.7-2.7.7-4 0s-2.7-.7-4 0M2.5 2.5l11 11"/></svg>',
  };
  const W_ACTS = [
    ['markRefined', 'Mark refined', 'as refined', 'blue', (chip, st) => st === 'backlog' && (chip === '' || chip === 'refine')],
    ['markBacklogReady', 'Mark as Ready', 'as Ready', 'green', (chip, st) => st === 'backlog' && chip !== 'refine'],
    ['tagRefineByDevs', 'Tag Refine by Devs', 'Refine by Devs', 'yellow', (chip, st) => st === 'backlog' && chip === ''],
    ['untagRefineByDevs', 'Untag Refine by Devs', 'from Refine by Devs', 'grey', (chip) => chip === 'refine'],
  ];
  const wEsc = (t) => String(t).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const wMenuClose = () => document.querySelectorAll('.wmenu').forEach((m) => m.remove());
  // head: { key, title } for one card, { title, count } for a selection or a column
  const wMenuOpen = (x, y, head, entries, single) => {
    wMenuClose();
    const item = (w, ids, icon, label, n) => '<button type="button" class="mi" role="menuitem" data-w="' + w + '" data-ids="' + wEsc(ids) + '"><span class="wm-i">' + icon + '</span><span class="wm-l">' + wEsc(label) + '</span>' + (n !== undefined ? '<span class="wm-n">' + n + '</span>' : '') + '</button>';
    const groups = [];
    if (single) groups.push('<div class="wm-g"><p class="wm-cap">Ticket</p>' + item('card', single, W_ICO.open, 'Open', undefined) + item('jira-card', single, W_ICO.jira, 'Open in Jira', undefined) + '</div>');
    const acts = W_ACTS.map(([id, one, many, tone, applies]) => {
      const keys = entries.filter((x2) => applies(x2.chip, x2.stage)).map((x2) => x2.key);
      if (!keys.length) return '';
      const verb = id === 'tagRefineByDevs' ? 'Tag' : id === 'untagRefineByDevs' ? 'Untag' : 'Mark';
      const label = single ? one : verb + (entries.allOf ? ' all ' : ' ') + many;
      return item('stage-many:' + id, keys.join(' '), '<i class="dot tone-' + tone + '"></i>', label, single ? undefined : keys.length);
    }).filter(Boolean);
    if (acts.length) groups.push('<div class="wm-g"><p class="wm-cap">Lifecycle</p>' + acts.join('') + '</div>');
    // Jira's flag: Flag what is not flagged, Remove flag from what is
    const toFlag = entries.filter((x2) => !x2.flag).map((x2) => x2.key), toUnflag = entries.filter((x2) => x2.flag).map((x2) => x2.key);
    const flagItems = (toFlag.length ? item('stage-many:flag', toFlag.join(' '), W_ICO.flag, single ? 'Flag' : 'Flag' + (entries.allOf ? ' all' : ''), single ? undefined : toFlag.length) : '') + (toUnflag.length ? item('stage-many:unflag', toUnflag.join(' '), W_ICO.unflag, single ? 'Remove flag' : 'Remove flag' + (entries.allOf ? ' from all' : ''), single ? undefined : toUnflag.length) : '');
    if (flagItems) groups.push('<div class="wm-g"><p class="wm-cap">Flag</p>' + flagItems + '</div>');
    // Close as done / Close as duplicate of... on one card, last (the Board's own close: it asks first and the guard is asked again at write time).
    // A card whose status says the work is in flight shows both off, with the guard's sentence under each.
    const why = single && entries[0] ? entries[0].inflight : '';
    if (single) {
      const closeItem = (w, label) => '<button type="button" class="mi" role="menuitem" data-w="' + w + '" data-data="' + w + '" data-ids="' + wEsc(single) + '"' + (why ? ' disabled aria-disabled="true" title="' + wEsc(why) + '"' : '') + '><span class="wm-i"></span><span class="wm-l">' + wEsc(label) + '</span></button>' + (why ? '<p class="why">' + wEsc(why) + '</p>' : '');
      groups.push('<div class="wm-g"><p class="wm-cap">Close</p>' + closeItem('close-done', 'Close as done') + closeItem('close-dup', 'Close as duplicate of...') + '</div>');
    }
    const top = single
      ? '<div class="wm-h"><span class="wm-k mono">' + wEsc(head.key) + '</span>' + (head.title ? '<span class="wm-t">' + wEsc(head.title) + '</span>' : '') + '</div>'
      : '<div class="wm-h wm-row"><span class="wm-t">' + wEsc(head.title) + '</span><span class="chip">' + head.count + '</span></div>';
    const closeNote = single ? '<p class="wm-f">Close asks you first, then writes to Jira at once</p>' : '';
    const foot = (acts.length || flagItems ? '<p class="wm-f">Staged in Pending changes · nothing reaches Jira until Apply</p>' : single ? '' : '<p class="wm-f">Nothing here takes a lifecycle mark: only backlog tickets do.</p>') + closeNote;
    const m = document.createElement('div');
    m.className = 'menu wmenu';
    m.setAttribute('role', 'menu');
    m.innerHTML = top + groups.join('<div class="wm-sep" role="separator"></div>') + foot;
    document.body.appendChild(m);
    const r = m.getBoundingClientRect();
    m.style.left = Math.max(4, Math.min(x, window.innerWidth - r.width - 8)) + 'px';
    m.style.top = Math.max(4, Math.min(y, window.innerHeight - r.height - 8)) + 'px';
    const first = m.querySelector('.mi'); if (first) first.focus({ preventScroll: true });
  };
  const wEntriesOfCards = (cards) => cards.map((c) => ({ key: c.getAttribute('data-drag-key'), chip: c.getAttribute('data-chip') || '', stage: c.getAttribute('data-cstage') || '', flag: c.getAttribute('data-flag') === '1', inflight: c.getAttribute('data-inflight') || '' }));
  const wCardMenu = (c, x, y) => {
    const k = c.getAttribute('data-drag-key');
    if (!window.__wsel.has(k)) { window.__wsel.clear(); window.__wsel.add(k); wselPaint(); }
    const picked = [...document.querySelectorAll('.bcard[data-open-act="po-watch"]')].filter((x2) => window.__wsel.has(x2.getAttribute('data-drag-key')));
    if (picked.length > 1) wMenuOpen(x, y, { title: 'Selected cards', count: picked.length }, wEntriesOfCards(picked), null);
    else { const t = c.querySelector('.t'); wMenuOpen(x, y, { key: k, title: t ? t.textContent : '' }, wEntriesOfCards([c]), k); }
  };
  document.addEventListener('contextmenu', (e) => {
    const c = e.target.closest && e.target.closest('.bcard[data-open-act="po-watch"]');
    if (c) { e.preventDefault(); wCardMenu(c, e.clientX, e.clientY); return; }
    const lane = e.target.closest && e.target.closest('[data-keys]');
    if (!lane || !lane.closest('[data-view="watch-board"]')) return;
    e.preventDefault();
    const stage = lane.getAttribute('data-stage') || '';
    const entries = (lane.getAttribute('data-keys') || '').split(' ').filter(Boolean).map((p) => { const bits = p.split(':'); return { key: bits[0], chip: bits[1] || '', stage, flag: bits[2] === 'f' }; });
    entries.allOf = true;
    wMenuOpen(e.clientX, e.clientY, { title: lane.getAttribute('data-title') || 'This column', count: entries.length }, entries, null);
  });
  document.addEventListener('click', (e) => {
    const mi = e.target.closest && e.target.closest('.wmenu .mi[data-w]');
    if (mi) {
      e.preventDefault(); e.stopPropagation();
      const w = mi.getAttribute('data-w'), ids = (mi.getAttribute('data-ids') || '').split(' ').filter(Boolean);
      wMenuClose();
      if (w === 'card' || w === 'jira-card') post({ type: 'act', act: 'po-watch', data: w, id: ids[0] });
      else post({ type: 'act', act: 'po-watch', data: w, id: ids[0], ids });
      return;
    }
    if (!(e.target.closest && e.target.closest('.wmenu'))) wMenuClose();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && document.querySelector('.wmenu')) { e.preventDefault(); wMenuClose(); return; }
    const c = e.target && e.target.matches && e.target.matches('.bcard[data-open-act="po-watch"]') ? e.target : null;
    if (c && ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu')) { e.preventDefault(); const r = c.getBoundingClientRect(); wCardMenu(c, r.left + 12, r.top + 24); }
  });
  document.addEventListener('scroll', (e) => { if (!(e.target && e.target.closest && e.target.closest('.wmenu'))) wMenuClose(); }, true);
  // The Dev queue's right-click menu (rowMenu.ts draws it in the boards' .wmenu look; the handlers above also close it on a scroll or a click
  // outside). One row: its Focus pane's buttons with the same attributes, so a choice goes through the click handler like the pane's own button.
  // A selection: the actions all its rows share ("Assign to me (3)"), posted as 'bulk' and run by the host one row after another.
  let qSeq = 0, qId = null;
  function devRow(el) {
    const r = el && el.closest ? el.closest('.row') : null;
    const real = r && r.classList.contains('rowfloat') ? floatFor : r;
    return real && real.closest && real.closest('[data-rows="dev"]') ? real : null;
  }
  function selectHow(e) {
    const mac = typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform || navigator.userAgent || '');
    return (mac ? e.metaKey : e.ctrlKey) ? 'toggle' : e.shiftKey ? 'range' : undefined;
  }
  const askMenu = (row, x, y) => { qId = row.getAttribute('data-id'); dropFloat(); post({ type: 'row-menu', id: qId, x: Math.round(x), y: Math.round(y), seq: ++qSeq }); };
  const qMenuClose = (refocus) => {
    document.querySelectorAll('.qmenu').forEach((x) => x.remove());
    const row = refocus && qId ? [...document.querySelectorAll('[data-rows="dev"] .row')].find((r) => r.getAttribute('data-id') === qId) : null;
    if (row) row.focus();
  };
  // opened after the redraw its click caused: that redraw's scroll (the focus pane back to its top) would close it again
  const qMenuOpen = (m) => requestAnimationFrame(() => {
    if (m.seq !== qSeq) return;
    document.querySelectorAll('.wmenu').forEach((x) => x.remove());
    const el = document.createElement('div');
    el.className = 'menu wmenu qmenu'; el.setAttribute('role', 'menu'); el.innerHTML = m.html;
    document.body.appendChild(el);
    const r = el.getBoundingClientRect();
    el.style.left = Math.max(4, Math.min(m.x, window.innerWidth - r.width - 8)) + 'px';
    el.style.top = Math.max(4, Math.min(m.y, window.innerHeight - r.height - 8)) + 'px';
    const first = el.querySelector('.mi:not([disabled])'); if (first) first.focus({ preventScroll: true });
  });
  document.addEventListener('contextmenu', (e) => { const row = devRow(e.target); if (!row) return; e.preventDefault(); askMenu(row, e.clientX, e.clientY); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.querySelector('.qmenu')) { e.preventDefault(); e.stopPropagation(); qMenuClose(true); } }, true);
  document.addEventListener('keydown', (e) => {
    const qm = document.querySelector('.qmenu');
    if (qm && (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End')) {
      const items = [...qm.querySelectorAll('.mi:not([disabled])')];
      if (!items.length) return;
      e.preventDefault();
      const at = items.indexOf(document.activeElement);
      items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : e.key === 'ArrowDown' ? (at + 1) % items.length : at <= 0 ? items.length - 1 : at - 1].focus();
      return;
    }
    if (e.key === 'Escape') {
      const tag = e.target && e.target.tagName;
      if (e.defaultPrevented || tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.querySelector('#trayhost .tray')) return;
      if (document.querySelectorAll('[data-rows="dev"] .row.sel').length > 1) { e.preventDefault(); post({ type: 'select-clear' }); }
      return;
    }
    const row = e.target && e.target.matches && e.target.matches('[data-rows="dev"] .row') ? e.target : null;
    if (row && ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu')) { e.preventDefault(); const r = row.getBoundingClientRect(); askMenu(row, r.left + 12, r.top + 24); }
  });
  // Shift-click picks a run of rows: it must not select their text
  document.addEventListener('mousedown', (e) => { if (e.shiftKey && devRow(e.target)) e.preventDefault(); });
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('[data-bulk]');
    if (b && !b.disabled) { e.preventDefault(); post({ type: 'bulk', act: b.getAttribute('data-bulk') }); }
    if (e.target.closest && e.target.closest('.qmenu .mi')) setTimeout(() => qMenuClose(false), 0);
  });
  // A PO card opens its ticket on a double-click (or Enter when it has the focus); a single click only picks it.
  const openCard = (c) => { window.__wsel.clear(); wselPaint(); post({ type: 'act', act: c.getAttribute('data-open-act'), data: c.getAttribute('data-open-data'), id: c.getAttribute('data-open-id') || c.getAttribute('data-card') }); };
  document.addEventListener('dblclick', (e) => {
    const c = e.target && e.target.closest ? e.target.closest('[data-open-act]') : null;
    if (!c || e.target.closest('button, input, textarea, .menu')) return;
    e.preventDefault();
    try { window.getSelection().removeAllRanges(); } catch (e7) {}
    openCard(c);
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target && e.target.matches && e.target.matches('[data-open-act]')) { e.preventDefault(); openCard(e.target); } });
  document.addEventListener('click', (e) => {
    const c = e.target && e.target.closest ? e.target.closest('.bcard[data-drag-key]') : null;
    if (!c) return;
    const mod = e.metaKey || e.ctrlKey, shift = e.shiftKey;
    if (!mod && !shift && e.target.closest('button, [data-act]')) return;
    if (e.target.closest('button')) return;
    e.preventDefault(); e.stopPropagation();
    const k = c.getAttribute('data-drag-key');
    if (shift && wselLast) {
      const all = [...document.querySelectorAll('.bcard[data-drag-key]:not([hidden])')].filter((x) => x.getAttribute('data-board') === c.getAttribute('data-board')).map((x) => x.getAttribute('data-drag-key'));
      const a = all.indexOf(wselLast), b = all.indexOf(k);
      if (a >= 0 && b >= 0) all.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((x) => window.__wsel.add(x));
    } else if (mod) { if (window.__wsel.has(k)) window.__wsel.delete(k); else window.__wsel.add(k); wselLast = k; }
    else { const only = window.__wsel.size === 1 && window.__wsel.has(k); window.__wsel.clear(); if (!only) window.__wsel.add(k); wselLast = k; }
    wselPaint();
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && window.__wsel.size) { window.__wsel.clear(); wselPaint(); } });
  // The boards on the home are put in order by dragging one onto another (before it on its left half, after it on its right half).
  const bClear = () => document.querySelectorAll('.bdrop-before, .bdrop-after, .bdragging').forEach((x) => x.classList.remove('bdrop-before', 'bdrop-after', 'bdragging'));
  const bTarget = (e) => { const t = e.target && e.target.closest ? e.target.closest('[data-board-drag]') : null; return t && window.__bdrag && t.getAttribute('data-board-drag') !== window.__bdrag ? t : null; };
  document.addEventListener('dragstart', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('[data-board-drag]') : null;
    if (!b) return;
    window.__bdrag = b.getAttribute('data-board-drag');
    try { e.dataTransfer.setData('text/plain', 'board ' + window.__bdrag); e.dataTransfer.effectAllowed = 'move'; } catch (e8) {}
    b.classList.add('bdragging');
  });
  document.addEventListener('dragover', (e) => {
    if (!window.__bdrag) return;
    const t = bTarget(e);
    document.querySelectorAll('.bdrop-before, .bdrop-after').forEach((x) => { if (x !== t) x.classList.remove('bdrop-before', 'bdrop-after'); });
    if (!t) return;
    e.preventDefault();
    const r = t.getBoundingClientRect();
    const after = e.clientX > r.left + r.width / 2;
    t.classList.toggle('bdrop-after', after); t.classList.toggle('bdrop-before', !after);
  });
  document.addEventListener('drop', (e) => {
    if (!window.__bdrag) return;
    const t = bTarget(e);
    if (t) {
      e.preventDefault();
      const ids = [...document.querySelectorAll('[data-board-drag]')].map((x) => x.getAttribute('data-board-drag')).filter((id) => id !== window.__bdrag);
      const at = ids.indexOf(t.getAttribute('data-board-drag')) + (t.classList.contains('bdrop-after') ? 1 : 0);
      ids.splice(at, 0, window.__bdrag);
      post({ type: 'act', act: 'po-watch', data: 'reorder', id: ids[0], ids });
    }
    window.__bdrag = null; bClear();
  });
  document.addEventListener('dragend', () => { if (window.__bdrag) { window.__bdrag = null; bClear(); } });
  document.addEventListener('dragstart', (e) => {
    const c = e.target && e.target.closest ? e.target.closest('[data-drag-key]') : null;
    if (!c) return;
    const key = c.getAttribute('data-drag-key');
    const order = [...document.querySelectorAll('.bcard[data-drag-key]')].map((x) => x.getAttribute('data-drag-key'));
    const keys = window.__wsel.has(key) && window.__wsel.size > 1 ? order.filter((k) => window.__wsel.has(k)) : [key];
    window.__drag = { key, keys, board: c.getAttribute('data-board') };
    try { e.dataTransfer.setData('text/plain', keys.join(' ')); e.dataTransfer.effectAllowed = 'move'; } catch (e5) {}
    document.querySelectorAll('.bcard[data-drag-key]').forEach((x) => { if (keys.indexOf(x.getAttribute('data-drag-key')) >= 0) x.classList.add('dragging'); });
  });
  const dropZone = (e) => { const z = e.target && e.target.closest ? e.target.closest('[data-drop-col]') : null; return z && window.__drag && z.getAttribute('data-board') === window.__drag.board ? z : null; };
  document.addEventListener('dragover', (e) => {
    const z = dropZone(e);
    document.querySelectorAll('.drop-on').forEach((x) => { if (x !== z) x.classList.remove('drop-on'); });
    if (!z) return;
    e.preventDefault();
    try { e.dataTransfer.dropEffect = 'move'; } catch (e6) {}
    z.classList.add('drop-on');
  });
  const endDrag = () => {
    document.querySelectorAll('.dragging, .drop-on').forEach((x) => x.classList.remove('dragging', 'drop-on'));
    window.__drag = null;
    if (window.__heldFocus !== undefined) { const h = window.__heldFocus; window.__heldFocus = undefined; window.dispatchEvent(new MessageEvent('message', { data: { type: 'view', focus: h } })); }
  };
  document.addEventListener('drop', (e) => {
    const z = dropZone(e);
    if (z) {
      e.preventDefault();
      const d = window.__drag;
      const col = z.getAttribute('data-drop-col');
      const moving = d.keys.filter((k) => { const el = document.querySelector('.bcard[data-drag-key="' + (window.CSS && CSS.escape ? CSS.escape(k) : k) + '"]'); const lane = el ? el.closest('[data-drop-col]') : null; return !lane || lane.getAttribute('data-drop-col') !== col; });
      if (moving.length) post({ type: 'act', act: 'po-watch', data: 'move', id: moving[0], ids: moving, text: JSON.stringify({ board: Number(d.board), column: col, stage: z.getAttribute('data-stage') }) });
      window.__wsel.clear();
    }
    endDrag();
  });
  document.addEventListener('dragend', endDrag);
  // S1: the Overview's project filter narrows the cards on the page itself (no round trip, so the box keeps its focus); the host keeps the text.
  let fTimer;
  document.addEventListener('input', (e) => {
    if (!e.target || e.target.id !== 'po-filter') return;
    const f = e.target.value.trim().toLowerCase();
    document.querySelectorAll('[data-view="overview"] .card[data-name]').forEach((c) => { c.style.display = !!f && c.getAttribute('data-name').indexOf(f) < 0 ? 'none' : ''; });
    clearTimeout(fTimer); fTimer = setTimeout(() => post({ type: 'act', act: 'po-filter', text: e.target.value }), 300);
  });
  // The Create view's gaps: a section's field (data-po-gap) is opened, brought into view under the sticky strip and takes the cursor.
  // A Create box grows with its text (no inner scrollbar, no grip): as it is typed in, after a redraw, and when its section opens. Enter in a
  // list's add box adds the item (Shift+Enter is a new line).
  const grow = (el) => { el.style.height = 'auto'; el.style.height = el.scrollHeight + 'px'; };
  const growAll = (root) => (root || document).querySelectorAll('textarea[data-grow]').forEach(grow);
  document.addEventListener('toggle', (e) => { if (e.target && e.target.querySelectorAll) growAll(e.target); }, true);
  document.addEventListener('keydown', (e) => {
    const el = e.target;
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing || !el || !el.hasAttribute || !el.hasAttribute('data-po-enter')) return;
    const b = [...document.querySelectorAll('[data-from]')].find((x) => x.getAttribute('data-from') === el.getAttribute('data-po-field'));
    if (b && !b.disabled) { e.preventDefault(); b.click(); }
  });
  growAll();
  // A Create section is open or closed as the PERSON left it: their click on its header, or a jump to it, is sent and kept by the host across redraws
  const secKey = (d) => (d && d.closest('[data-po-template]') && (d.getAttribute('data-key') || '').indexOf('po-sec-') === 0 ? d.getAttribute('data-key').slice(7) : null);
  const secSay = (d) => { const k = secKey(d); if (k) post({ type: 'act', act: 'po-draft', data: 'sec', id: k + ':' + (d.open ? '1' : '0') }); };
  // A batch's ticket row opens on the host (one at a time, it holds that ticket's sections): the click is sent, not toggled here
  document.addEventListener('click', (e) => {
    const sm = e.target.closest && e.target.closest('details[data-brow] > summary');
    if (!sm || (e.target.closest('input, button, .x') && e.target.closest('input, button, .x') !== sm)) return;
    e.preventDefault();
    post({ type: 'act', act: 'po-batch', data: 'row', id: (sm.parentElement.getAttribute('data-key') || '').slice(8) });
  });
  document.addEventListener('click', (e) => {
    const sm = e.target.closest && e.target.closest('details > summary');
    if (!sm || !secKey(sm.parentElement) || (e.target.closest('button') && e.target.closest('button') !== sm)) return;
    setTimeout(() => secSay(sm.parentElement), 0);
  });
  const poGoto = (sec) => {
    const el = sec ? document.querySelector('[data-po-gap="' + sec + '"]') : null;
    if (!el) return;
    const d = el.closest('details'); if (d && !d.open) d.open = true;
    if (d) secSay(d);
    el.scrollIntoView({ block: 'nearest' });
    try { el.focus({ preventScroll: true }); } catch (e5) { el.focus(); }
  };
  // S2: the Create template. What, Why and Title are saved as they are typed (a short pause after the last key, and when the box loses focus); a picker's
  // search narrows its list on the page itself, with no round trip.
  // Per field, the last text sent to the host. A redraw whose text is neither what the box was drawn with nor what was sent was changed by someone
  // else (a Suggest, the chat): the page takes it instead of putting the person's older typing back over it.
  let sTimer;
  const poSent = {};
  // the draft the box belongs to goes with its text: the chat can open another ticket while the pause after the last key is running
  const poSave = (f, el) => { poSent[f] = el.value; const own = el.closest('[data-draft]'); post({ type: 'act', act: 'po-draft-save', data: f, id: own ? own.getAttribute('data-draft') : undefined, text: el.value }); };
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!el || !el.getAttribute) return;
    if (el.hasAttribute('data-grow')) grow(el);
    const f = el.getAttribute('data-po-field');
    if (f) {
      el.setAttribute('data-dirty', '1');
      // New ticket's text changed after Draft read it: its reading is for the old text, so it goes (Draft reads it again)
      if (f === 'batch-source') { const dc = document.querySelector('[data-src-decision]'); if (dc) { dc.remove(); const db = document.querySelector('[data-data="src-draft"]'); if (db) db.classList.add('primary'); } }
      if (f === 'what' || f === 'why' || f === 'title' || (f.indexOf('df-') === 0 && f !== 'df-steps-new')) {
        clearTimeout(sTimer);
        // the box stays marked until a redraw shows the host holds its text (no timer: typing after the save would lose its mark and be drawn over)
        sTimer = setTimeout(() => poSave(f, el), 500);
      }
      return;
    }
    if (el.hasAttribute('data-po-search')) pickFilter(el);
  });
  // The PO pickers by keyboard (the Classification's and the Create view's alike): Down or Alt+Down on the box opens it, Down and Up move through what
  // the search leaves, Enter in the search takes the first one, a letter on an option goes to the search, Esc closes and gives the box the cursor back.
  document.addEventListener('keydown', (e) => {
    const el = e.target;
    if (!el || !el.closest) return;
    if (e.key === 'Enter' && el.hasAttribute && el.hasAttribute('data-ask-input')) { e.preventDefault(); const ok = el.closest('[data-ask]').querySelector('[data-act="ask"][data-data="done"]'); if (ok) ok.click(); return; }
    const box = el.closest('.pick[aria-haspopup="listbox"]');
    if (box && e.key === 'ArrowDown' && !box.classList.contains('open')) { e.preventDefault(); box.click(); return; }
    const inMenu = el.closest('.menu[role="listbox"]');
    if (!inMenu && !(box && box.classList.contains('open'))) return;
    const f = (inMenu || box).closest('.u-rel, [data-ask]');
    const list = f ? f.querySelector('.menu[role="listbox"]') : null;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); pickClose(f); return; }
    if (!list || list.hidden) return;
    const opts = [...list.querySelectorAll('.mi')].filter((m) => m.style.display !== 'none' && !m.disabled);
    const s = list.querySelector('[data-po-search]');
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const at = opts.indexOf(document.activeElement);
      const next = e.key === 'ArrowDown' ? opts[at + 1] || opts[0] : at <= 0 ? s || opts[opts.length - 1] : opts[at - 1];
      if (next) next.focus();
      return;
    }
    if (e.key === 'Enter' && el === s) { e.preventDefault(); if (opts[0]) opts[0].click(); return; }
    if (s && el !== s && e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) s.focus();
  });
  // S3: a field of a batch ticket (data-po-field bf:Ticket #14:why) is saved when it loses focus, with the ticket and the field it belongs to.
  document.addEventListener('focusout', (e) => {
    const f = e.target && e.target.getAttribute ? e.target.getAttribute('data-po-field') : null;
    if (!f || f.indexOf('bf:') !== 0 || f.slice(-3) === ':ro' || f.slice(-8) === ':what-ro') return;
    post({ type: 'act', act: 'po-batch', data: 'field', id: f.slice(3), text: e.target.value });
    const el = e.target; setTimeout(() => el.removeAttribute('data-dirty'), 1500);
  });
  document.addEventListener('focusout', (e) => {
    const f = e.target && e.target.getAttribute ? e.target.getAttribute('data-po-field') : null;
    if (f !== 'what' && f !== 'why' && f !== 'title' && !(f && f.indexOf('df-') === 0 && f !== 'df-steps-new')) return;
    clearTimeout(sTimer);
    // only the person's unsent typing: a box merely left (or drawn over by a Suggest) does not send its older text back
    if (e.target.hasAttribute('data-dirty') && poSent[f] !== e.target.value) poSave(f, e.target);
    setTimeout(() => post({ type: 'act', act: 'po-draft-flush' }), 700);
  });
  document.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches && e.target.matches('.row, .nr, .ti, .stage.rw')) { e.preventDefault(); e.target.click(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const cur = document.activeElement && document.activeElement.closest && document.activeElement.closest('.list .row, .list .nr, .tray .ti');
      if (!cur) return;
      const rows = [...document.querySelectorAll(cur.matches('.ti') ? '.tray .ti' : '.list .row, .list .nr')];
      const next = rows[rows.indexOf(cur) + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) { e.preventDefault(); next.focus(); }
    }
  });

  // S4 (the Board): a card's menu opens on the context-menu event, Shift+F10 and the context-menu key; Esc and a click elsewhere close it; arrows move inside it. A lane's open state and
  // the filter box are sent as they change (the page already shows them, so the host does not redraw for them).
  const boardPost = (data, id, text) => post({ type: 'act', act: 'po-board', data, id, text });
  document.addEventListener('contextmenu', (e) => { const c = e.target.closest && e.target.closest('[data-card]'); if (!c || c.getAttribute('data-open-act') === 'po-watch') return; e.preventDefault(); window.__boardKeys = false; boardPost('menu', c.getAttribute('data-card')); });
  document.addEventListener('keydown', (e) => {
    const c = e.target.closest && e.target.closest('[data-card]');
    if (c && c.getAttribute('data-open-act') !== 'po-watch' && ((e.shiftKey && e.key === 'F10') || e.key === 'ContextMenu')) { e.preventDefault(); window.__boardKeys = true; boardPost('menu', c.getAttribute('data-card')); return; }
    const open = document.querySelector('.focus[data-view="board"] [data-board-menu], .focus[data-view="board"] .menu');
    if (!open) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); boardPost('menu-close'); const cc = document.querySelector('.bcard.sel'); if (cc) cc.focus(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const items = [...open.querySelectorAll('.mi:not([disabled])')]; if (!items.length) return;
      e.preventDefault(); const at = items.indexOf(document.activeElement); items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length].focus();
    }
  }, true);
  document.addEventListener('mousedown', (e) => { if (document.querySelector('.focus[data-view="board"] .menu') && !(e.target.closest && e.target.closest('.menu, [data-data="project-menu"], [data-data="assignee-menu"]'))) boardPost('menu-close'); });
  document.addEventListener('toggle', (e) => { const d = e.target; if (d && d.getAttribute && d.getAttribute('data-lane')) boardPost('lane-toggle', d.getAttribute('data-lane') + '|' + (d.open ? '1' : '0')); }, true);
  let bfTimer;
  document.addEventListener('input', (e) => {
    const el = e.target;
    if (!el || !el.getAttribute) return;
    const f = el.getAttribute('data-po-field');
    if (el.id === 'board-filter') {
      const q = el.value.trim().toLowerCase();
      document.querySelectorAll('.bcard[data-search]').forEach((c) => { c.hidden = q !== '' && c.getAttribute('data-search').indexOf(q) < 0; });
      clearTimeout(bfTimer); bfTimer = setTimeout(() => boardPost('filter-text', undefined, el.value), 300);
    } else if (f === 'board:dispatch') { clearTimeout(bfTimer); bfTimer = setTimeout(() => boardPost('dispatch-text', undefined, el.value), 400); }
  });

  // The budget hover sits over the used share of the bar but is kept inside the window (it was cut at the left edge).
  function placeBudgetTip() {
    const f = document.querySelector('.budget'); const tip = f && f.querySelector('.btip');
    if (!f || !tip) return;
    const W = f.clientWidth || document.documentElement.clientWidth;
    const bp = parseFloat(f.style.getPropertyValue('--bp')) || 0;
    const w = tip.offsetWidth;
    tip.style.left = Math.round(Math.max(8, Math.min(W - w - 8, (W * bp) / 100 - w / 2))) + 'px';
  }
  ['mouseover', 'focusin'].forEach((ev) => document.addEventListener(ev, (e) => { if (e.target && e.target.closest && e.target.closest('.budget')) placeBudgetTip(); }));
  window.addEventListener('resize', placeBudgetTip);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const mn = document.querySelector('.sortmenu:not([hidden])');
    if (!mn) return;
    mn.hidden = true; e.preventDefault(); e.stopPropagation();
    const c = mn.parentElement.querySelector('[data-act="po-sort-open"]'); if (c) { c.setAttribute('aria-expanded', 'false'); c.focus(); }
  }, true);

  // "Updated N min ago" keeps counting on the page, and turns into "Stale" by itself.
  setInterval(() => {
    const b = document.querySelector('.fresh[data-stale="false"]');
    const at = b ? Number(b.getAttribute('data-at')) : 0;
    if (!b || !at || b.hasAttribute('disabled')) return;
    const age = Date.now() - at, t = b.querySelector('[data-fresh-text]'), ago = b.querySelector('[data-ago]');
    if (!t) return;
    if (ago) { const mn = Math.floor(age / 60000); ago.textContent = (b.getAttribute('data-ago-label') || 'PRs ') + (mn < 1 ? 'just now' : mn < 60 ? mn + ' min ago' : Math.floor(mn / 60) + ' h ago'); }
    if (age > 300000) { t.textContent = 'Stale \\u00b7 Press to refresh'; b.setAttribute('data-stale', 'true'); b.classList.remove('fresh-ok'); b.classList.add('stale'); return; }
    t.textContent = 'Updated';
  }, 20000);

  // Nothing is redrawn under a pressed button. A redraw between the press and the release puts a new element where the pressed one was, and the
  // browser then sends the click to neither. What the host sends meanwhile waits, in order, for the release. A press held longer than a click (text being
  // marked), a drag and a window that loses the pointer let it through.
  let wantBox = 0; // until when the command box takes the focus back (focus-command, below)
${FLOWS_CLIENT}
  let pressed = 0; const waiting = [];
  const letGo = () => { clearTimeout(pressed); pressed = 0; while (waiting.length) { try { fromHost(waiting.shift()); } catch (e) { console.error(e); } } }; // one that fails never takes the next ones with it
  document.addEventListener('mousedown', () => { clearTimeout(pressed); pressed = setTimeout(letGo, 800); }, true);
  document.addEventListener('mouseup', () => { if (pressed) { clearTimeout(pressed); pressed = setTimeout(letGo, 0); } }, true); // the click comes right after the release, before this runs
  document.addEventListener('dragstart', letGo, true);
  window.addEventListener('blur', letGo);
  window.addEventListener('message', (event) => {
    if (!event.data) return;
    if (pressed) { waiting.push(event.data); return; }
    fromHost(event.data);
  });
  function fromHost(m) {
    if (m.type === 'view') {
      const list = $('.list'); const keep = list ? list.scrollTop : 0;
      const fp = $('#focus'); const keepF = fp ? fp.scrollTop : 0;
      // Another page opens at its top (it kept the last page's position, so a ticket opened with its title out of sight); going back to a board finds it where it was
      const pageOf = () => { const p = document.querySelector('#focus .focus[data-view]'); return p ? p.getAttribute('data-view') + '|' + (p.getAttribute('data-id') || '') : ''; };
      const pageWas = pageOf();
      // The Verdict (or Plan) card's text: the person's edits (not sent yet) survive a redraw of the same pull request's draft.
      // the Verdict / Plan text only: a PO text box (data-po-field) is kept by its own name below, never by this one (it once carried a pasted list into the next view's first box)
      const ve = document.querySelector('textarea.vtext:not([data-po-field])');
      // Collapsible groups the person opened (a ticket's diff per repository / pull request) stay open across a redraw.
      const openGroups = new Set([...document.querySelectorAll('details.tgroup[open], details.adiff[open][data-key]')].map((d) => d.getAttribute('data-key')).filter((k) => !(k || '').startsWith('po-sec-') && !(k || '').startsWith('po-brow-'))); // the Create template's sections (and a batch's open row) are the host's (the person's open / closed, kept per draft), not the last view
      const vk = ve ? { id: ve.id, key: ve.getAttribute('data-key'), value: ve.value, edited: ve.value !== ve.defaultValue, focused: document.activeElement === ve, a: ve.selectionStart, b: ve.selectionEnd } : undefined;
      dropFloat();
      // S2: the Create template's text boxes (What, Why, Title, a new edge case, a new ACC, a new label) keep what the person typed and where the caret was across a redraw.
      const poKeep = [...document.querySelectorAll('[data-po-field]')].filter((el) => el.hasAttribute('data-dirty') || document.activeElement === el).map((el) => ({ f: el.getAttribute('data-po-field'), v: el.value, base: el.defaultValue, dirty: el.hasAttribute('data-dirty'), focused: document.activeElement === el, a: el.selectionStart, b: el.selectionEnd }));
      // The whole view's search box keeps its focus and caret across a redraw of the column.
      const ns = document.activeElement && document.activeElement.id === 'nsearch' ? document.activeElement : null;
      const nsKeep = ns ? { a: ns.selectionStart, b: ns.selectionEnd } : null;
      // A rename being typed survives a redraw of the same item's title.
      const rn = document.querySelector('.ft-input');
      const rnKeep = rn && !rn.disabled ? { old: rn.getAttribute('data-old'), value: rn.value, a: rn.selectionStart, b: rn.selectionEnd } : null;
      // The button (or section header) that had the cursor in the focus column gets it back after the redraw: the same act, else its section's header
      const fa = document.activeElement, fpane = $('#focus');
      const faKeep = fa && fpane && fpane.contains(fa) && !fa.hasAttribute('data-po-field') && !fa.hasAttribute('data-po-search') && !(fa.closest && fa.closest('[data-cpick]'))
        ? { act: fa.getAttribute('data-act'), data: fa.getAttribute('data-data'), id: fa.getAttribute('data-id'), go: fa.getAttribute('data-po-goto'), sec: fa.closest('details[data-key]') ? fa.closest('details[data-key]').getAttribute('data-key') : null }
        : null;
      // What is being typed in a flow's box stays through a redraw, with its cursor; a list or a box that had the cursor gets it back
      const fwKeep = [...document.querySelectorAll('#focus [data-act-change]')].filter((el) => el === fa || (el.defaultValue !== undefined && el.value !== el.defaultValue)).map((el) => ({ k: el.getAttribute('data-k'), v: el.value, base: el.defaultValue, on: el === fa, a: el.selectionStart, b: el.selectionEnd }));
      const cv = document.querySelector('.fw-canvas'); const cvKeep = cv ? [cv.scrollLeft, cv.scrollTop] : null;
      const cl = document.querySelector('.cleft .list'); const keepCl = cl ? cl.scrollTop : 0;
      // An open Classification picker stays open across a redraw (the research ticking, the lists arriving), with its search and its ticks.
      const cpo = cpOpen(), cpS = cpo ? cpo.querySelector('[data-po-search]') : null, cpA = cpo && cpo.contains(document.activeElement) ? document.activeElement : null;
      const cpKeep = cpo ? { k: cpo.getAttribute('data-cpick'), q: cpS ? cpS.value : '', ticks: cpo.querySelector('.mi[data-data="tick"]') ? [...cpo.querySelectorAll('.mi[data-data="tick"][aria-selected="true"]')].map((x) => x.getAttribute('data-id')) : null, at: cpA && cpA.matches('.mi') ? cpA.getAttribute('data-id') : null, inside: !!cpA } : null;
      // A question asked in the page keeps its ticks, its search and its typed answer across a redraw of the focus column
      const akKeep = [...document.querySelectorAll('[data-ask]')].map((c) => { const q = c.querySelector('[data-po-search]'), inp = c.querySelector('[data-ask-input]'), ae = document.activeElement; return { id: c.getAttribute('data-ask'), ticks: c.querySelector('.mi[data-data="tick"]') ? [...c.querySelectorAll('.mi[aria-selected="true"]')].map((x) => x.getAttribute('data-value')) : null, q: q ? q.value : '', v: inp ? inp.value : null, at: ae && c.contains(ae) ? (ae === q ? 'q' : ae === inp ? 'v' : null) : null }; });
      // A card's pick, its ticks and its words
      // survive a redraw of the focus column, while it is the same question
      const dcKeep = [...document.querySelectorAll('fieldset.dchoice')].map((f) => { const ae = document.activeElement; return { q: f.getAttribute('data-q'), item: f.getAttribute('data-item'), picked: [...f.querySelectorAll('input.dpick:checked')].map((x) => x.value), ticks: [...f.querySelectorAll('input.ditem-pick')].map((x) => x.checked), words: [...f.querySelectorAll('.dopt')].map((o) => { const w = o.querySelector('textarea.owords'), p = o.querySelector('input.dpick'); return w ? { id: p ? p.value : '', v: w.value, at: ae === w ? { a: w.selectionStart, b: w.selectionEnd } : null } : null; }).filter(Boolean), touched: f.hasAttribute('data-touched') }; }).filter((k) => k.touched);
      if (m.topLeft !== undefined) { $('#tb-l').innerHTML = m.topLeft; document.body.classList.remove('mode-switching'); }
      if (m.topRight !== undefined) $('#tb-r').innerHTML = m.topRight;
      if (m.banner !== undefined) $('#bannerhost').innerHTML = m.banner;
      if (m.queue !== undefined) $('#queue').innerHTML = m.queue;
      // The open tray is not redrawn when nothing in it changed: a redraw between the press and the release of a click swallowed the click
      if (m.tray !== undefined && m.tray !== window.__trayHtml) { window.__trayHtml = m.tray; $('#trayhost').innerHTML = m.tray; }
      if (m.budget !== undefined) { $('#budgethost').innerHTML = m.budget; placeBudgetTip(); }
      if (nsKeep) { const n2 = document.getElementById('nsearch'); if (n2) { n2.focus(); try { n2.setSelectionRange(nsKeep.a, nsKeep.b); } catch (e2) {} } }
      if (m.nview !== undefined) document.body.classList.toggle('nview', m.nview);
      if (m.wide !== undefined) document.body.classList.toggle('po-wide', m.wide);
      placeTray();
      if (m.focus !== undefined && window.__drag) { window.__heldFocus = m.focus; m.focus = undefined; }
      if (m.focus !== undefined) $('#focus').innerHTML = m.focus;
      // The page never stays slid sideways (a focused card could scroll the whole document)
      if (document.scrollingElement && document.scrollingElement.scrollLeft) document.scrollingElement.scrollLeft = 0;
      if (m.focus !== undefined && window.__wselPaint) window.__wselPaint();
      // The person's typing is put back only while the host still holds what the box was drawn with (or what was sent): text the host changed
      // meanwhile (a Suggest, the chat) is shown as it is, and a box whose text the host now holds is no longer marked
      poKeep.forEach((k) => { const el = document.querySelector('[data-po-field="' + k.f + '"]'); if (!el || (m.focus === undefined)) return; const host = el.value, nz = (s) => String(s == null ? '' : s).replace(/^\\n/, ''), moved = nz(host) !== nz(k.base) && nz(host) !== nz(poSent[k.f]); if (k.dirty && !moved && k.v !== host) { el.value = k.v; el.setAttribute('data-dirty', '1'); } if (k.focused) { el.focus(); try { if (moved) el.setSelectionRange(host.length, host.length); else el.setSelectionRange(k.a, k.b); } catch (e4) {} } });
      if (m.focus !== undefined) fwKeep.forEach((k) => { const el = [...document.querySelectorAll('#focus [data-act-change]')].find((x) => x.getAttribute('data-k') === k.k); if (!el) return; if (k.base !== undefined && el.defaultValue === k.base) el.value = k.v; if (k.on) { el.focus({ preventScroll: true }); if (k.a != null) try { el.setSelectionRange(k.a, k.b); } catch (e4) {} } });
      const cv2 = document.querySelector('.fw-canvas'); if (cv2 && cvKeep && m.focus !== undefined) { cv2.scrollLeft = cvKeep[0]; cv2.scrollTop = cvKeep[1]; }
      if (m.focus !== undefined) flowsAfter();
      if (m.focus !== undefined) growAll($('#focus'));
      if (m.focus !== undefined) floatAll();
      if (faKeep && m.focus !== undefined && (!document.activeElement || document.activeElement === document.body)) {
        const same = faKeep.act ? [...$('#focus').querySelectorAll('[data-act]')].find((x) => x.getAttribute('data-act') === faKeep.act && x.getAttribute('data-data') === faKeep.data && x.getAttribute('data-id') === faKeep.id && x.getAttribute('data-po-goto') === faKeep.go && !x.disabled) : null;
        const head = !same && faKeep.sec ? [...$('#focus').querySelectorAll('details[data-key]')].find((x) => x.getAttribute('data-key') === faKeep.sec) : null;
        const to = same || (head && head.querySelector('summary'));
        if (to) to.focus({ preventScroll: true });
      }
      if (m.focus !== undefined) dcKeep.forEach((k) => { const f = [...document.querySelectorAll('fieldset.dchoice')].find((x) => x.getAttribute('data-q') === k.q && x.getAttribute('data-item') === k.item); if (!f) return; const picks = [...f.querySelectorAll('input.dpick')]; if (k.picked.every((v) => picks.some((x) => x.value === v))) picks.forEach((x) => { x.checked = k.picked.indexOf(x.value) >= 0; }); const ticks = [...f.querySelectorAll('input.ditem-pick')]; if (ticks.length === k.ticks.length) ticks.forEach((x, n) => { x.checked = k.ticks[n]; }); k.words.forEach((w) => { const p = picks.find((x) => x.value === w.id), box = p && p.closest('.dopt') ? p.closest('.dopt').querySelector('textarea.owords') : null; if (!box) return; box.value = w.v; if (w.at) { box.focus({ preventScroll: true }); try { box.setSelectionRange(w.at.a, w.at.b); } catch (e5) {} } }); f.setAttribute('data-touched', '1'); });
      const cl2 = document.querySelector('.cleft .list'); if (cl2) cl2.scrollTop = keepCl;
      if (rnKeep) { const b2 = document.querySelector('.ft-rename'); if (b2 && b2.textContent === rnKeep.old) { const i2 = startRename(b2); if (i2) { i2.value = rnKeep.value; try { i2.setSelectionRange(rnKeep.a, rnKeep.b); } catch (e3) {} } } }
      const l2 = $('.list'); if (l2) l2.scrollTop = keep;
      const f2 = $('#focus'); if (f2) {
        const page = pageOf(), at = window.__pageAt || (window.__pageAt = {});
        if (page !== pageWas) at[pageWas] = keepF;
        f2.scrollTop = page && page !== pageWas ? (/^(boards|watch-board)[|]/.test(page) ? at[page] || 0 : 0) : m.resetScroll ? 0 : keepF;
      }
      if (m.focus !== undefined) akKeep.forEach((k) => { const c = [...document.querySelectorAll('[data-ask]')].find((x) => x.getAttribute('data-ask') === k.id); if (!c) return; if (k.ticks) c.querySelectorAll('.mi[data-data="tick"]').forEach((x) => { const on = k.ticks.indexOf(x.getAttribute('data-value')) >= 0; x.setAttribute('aria-selected', String(on)); x.classList.toggle('on', on); }); const q = c.querySelector('[data-po-search]'); if (q && k.q) { q.value = k.q; pickFilter(q); } const inp = c.querySelector('[data-ask-input]'); if (inp && k.v !== null) inp.value = k.v; const to = k.at === 'q' ? q : k.at === 'v' ? inp : null; if (to) to.focus({ preventScroll: true }); });
      // A new question takes the cursor (its first answer, or its field) and is brought into view, once
      const nask = document.querySelector('[data-ask]');
      // A button that raised a question still open (the same data-ask-subject) stays off until it is answered: a second click asks nothing twice
      if (m.focus !== undefined) document.querySelectorAll('button[data-ask-subject]').forEach((b) => { const open = !!document.querySelector('[data-ask][data-ask-subject="' + b.getAttribute('data-ask-subject') + '"]'); b.disabled = open; if (open) { b.setAttribute('aria-busy', 'true'); b.title = 'Answer the question above first'; } else b.removeAttribute('aria-busy'); });
      // a new question, or one asked again while open (its data-ask-n grew), is brought into view and takes the cursor, once
      if (nask && m.focus !== undefined) { window.__askSeen = window.__askSeen || new Set(); const fresh = [...document.querySelectorAll('[data-ask]')].find((c) => !window.__askSeen.has(c.getAttribute('data-ask') + ':' + c.getAttribute('data-ask-n'))); if (fresh) { document.querySelectorAll('[data-ask]').forEach((c) => window.__askSeen.add(c.getAttribute('data-ask') + ':' + c.getAttribute('data-ask-n'))); showFocusColumn(true); fresh.scrollIntoView({ block: 'nearest' }); const to = fresh.querySelector('[data-ask-input], [data-po-search], .act.primary, .act'); if (to) to.focus({ preventScroll: true }); } }
      if (cpKeep && m.focus !== undefined) { const f3 = [...document.querySelectorAll('[data-cpick]')].find((x) => x.getAttribute('data-cpick') === cpKeep.k); if (f3) cpShow(f3, cpKeep); }
      // the Create view's and a batch's picker: the box just clicked has its list open now, so its search takes the cursor (closed: the box keeps it)
      if (window.__pickWant && m.focus !== undefined) { const w = window.__pickWant; window.__pickWant = null; const b3 = [...document.querySelectorAll('.pick[aria-haspopup="listbox"]')].find((x) => x.getAttribute('data-act') === w.act && x.getAttribute('data-data') === w.data && x.getAttribute('data-id') === w.id); const s3 = b3 && w.search && b3.classList.contains('open') ? b3.parentElement.querySelector('.menu [data-po-search]') : null; if (b3) (s3 || b3).focus({ preventScroll: true }); }
      // An opened Activity row too (by its key)
      document.querySelectorAll('details.tgroup, details.adiff[data-key]').forEach((d) => { if (openGroups.has(d.getAttribute('data-key'))) d.open = true; });
      const v2 = document.querySelector('textarea.vtext:not([data-po-field])');
      if (v2 && vk && vk.edited && v2.id === vk.id && v2.getAttribute('data-key') === vk.key) { v2.value = vk.value; if (vk.focused) { v2.focus(); v2.setSelectionRange(vk.a, vk.b); } }
      syncVerdict();
      // A card the person just opened (an ITSM Comment, Work note...) is brought into view and its text box takes the cursor, once per card.
      const af = document.querySelector('textarea[data-autofocus]');
      if (af) { const k = af.getAttribute('data-key'); window.__afDone = window.__afDone || new Set(); if (!window.__afDone.has(k)) { window.__afDone.add(k); const card = af.closest('.decision'); if (card) card.scrollIntoView({ block: 'nearest' }); af.focus(); } }
      // When the Create view's first gap changes (a section confirmed or filled), the cursor moves there; never out of a box the person is typing in
      const ng = document.querySelector('[data-po-next]');
      if (ng) { const k = ng.getAttribute('data-po-next'); if (window.__poNext !== k) { window.__poNext = k; const ae = document.activeElement; if (!(ae && ae.matches && ae.matches('input, textarea, select')) && !(ae && ae.closest && ae.closest('[data-po-template]'))) poGoto(k.slice(k.lastIndexOf('|') + 1)); } }
      if (window.__boardKeys) { const mi = document.querySelector('[data-board-menu] .mi:not([disabled])'); if (mi) mi.focus(); }
      if (m.config !== undefined) document.body.classList.toggle('cfg', m.config);
      if (m.showFocus !== undefined) showFocusColumn(m.showFocus);
    } else if (m.type === 'acted') {
      // The host finished an act (done, refused, cancelled, failed): a button the page turned to "running" at the click and the host has not
      // redrawn since goes back as it was; one the host now draws running is a new element and stays
      document.querySelectorAll('[data-busy-local]').forEach((b) => { const was = b.__busyWas; b.removeAttribute('data-busy-local'); b.removeAttribute('aria-busy'); if (was) { b.replaceChildren(...was.kids); b.disabled = was.off; } });
    } else if (m.type === 'focus-command') { box.focus(); box.select(); wantBox = Date.now() + 1000; }
    else if (m.type === 'row-menu') qMenuOpen(m);
  }
  document.addEventListener('input', (e) => { if (e.target && e.target.id === 'nsearch') { clearTimeout(qTimer); qTimer = setTimeout(() => post({ type: 'notify', op: 'search', data: e.target.value }), 150); } });
  placeTray();
  // The editor shows the cockpit and sends focus-command as two things, in no fixed order. When showing comes last, the page gets the focus and
  // the command box loses it: then the box takes it back, unless the person pressed something meanwhile.
  window.addEventListener('focus', () => { if (Date.now() < wantBox) { box.focus(); box.select(); } });
  ['mousedown', 'keydown'].forEach((ev) => document.addEventListener(ev, () => { wantBox = 0; }, true));
  // The page says when it has the focus, so a cockpit shown in the side bar holds toasts only while the person is on it.
  window.addEventListener('focus', () => post({ type: 'page-focus', on: true }));
  window.addEventListener('blur', () => post({ type: 'page-focus', on: false }));
  post({ type: 'ready' });
})();
`;

/**
 * B3: the budget bar (a thin track along the bottom). The hover says only "Remaining Budget: $x", with the age of figures kept from before under
 * it. with no real figure yet the bar is grey, says "Budget: not validated yet" and why, and shows no $ at all. The hover is placed by the page
 * script so it never leaves the window.
 */
export function renderBudgetBar(b: BudgetBarView | undefined): string {
  if (!b) return '';
  const w = Math.max(0, Math.min(100, Math.round(b.pct)));
  const label = b.pending ? `${b.hover}. ${b.note ?? ''}`.trim() : `Budget ${Math.round(b.pct)}% used. ${b.hover}${b.note ? `, ${b.note}` : ''}`;
  const first = b.pending || b.remaining === undefined ? esc(b.hover) : `<span class="mono">${esc(b.remaining)}</span>`;
  const meter = b.pending ? 'The budget is not known yet' : `${w}% of the budget used`;
  return `<footer class="budget" tabindex="0" data-source="${b.pending ? 'pending' : b.note ? 'kept' : 'portal'}" style="--bp: ${w}%" aria-label="${esc(label)}"><div class="btrack tone-${b.tone}" role="img" aria-label="${meter}"><i style="width: ${w}%"></i></div><div class="btip" role="tooltip"><p class="bt1">${first}</p>${b.note ? `<p class="bt2">${esc(b.note)}</p>` : ''}</div></footer>`;
}

export function renderCockpit(s: CockpitViewState, ui?: UiOptions): string {
  return documentShell({
    title: `${COCKPIT_NAME} cockpit`,
    ui,
    bodyClass: `cockpit${s.po?.wide && !s.nview && !s.config ? ' po-wide' : ''}${s.selected || s.config ? ' show-focus' : ''}${s.config ? ' cfg' : ''}${s.nview ? ' nview' : ''}`,
    extraStyles: [`<style>${COCKPIT_CSS}</style>`],
    body: [
      '<div class="shell">',
      '<div class="topwrap">',
      '<header class="top">',
      `<div class="tb-l" id="tb-l">${renderTopLeft(s.top)}</div>`,
      `<label class="tb-box">${ICON_SEARCH}<input id="cmd" class="cmd" type="search" autocomplete="off" spellcheck="false" placeholder="Ticket key, PR number, or /command" aria-label="Command box" /><span class="kbd mono" aria-hidden="true">Ctrl K</span></label>`,
      `<div class="tb-r" id="tb-r">${renderTopRight(s.top)}</div>`,
      '</header>',
      `<div id="bannerhost">${renderModelBanner(s.top)}</div>`,
      '</div>',
      '<div class="panes">',
      `<aside class="queue" id="queue" aria-label="Queue">${s.po && !s.nview ? s.po.queue : renderQueue(s)}</aside>`,
      `<main class="focuspane" id="focus" aria-label="Focus">${s.po && !s.nview && !s.config ? s.po.focus : renderFocusRegion(s)}</main>`,
      '</div>',
      s.errors?.length ? `<p class="errs">${s.errors.map(esc).join(' ')}</p>` : '',
      '</div>',
      `<div id="trayhost">${renderTrayHost(s)}</div>`,
      `<div id="budgethost">${renderBudgetBar(s.budget)}</div>`,
    ],
    script: SCRIPT.split('\n'),
  });
}
