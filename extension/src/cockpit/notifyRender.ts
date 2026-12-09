//

import { esc } from './focus.js';
import type { Digest, TrayLine, TrayModel, WholeModel } from './notifyView.js';

/** The tone classes the cockpit already has (`.tone-red` ...) colour a dot and a pill by --tone. */
const dot = (tone: string): string => `<i class="dot tone-${tone}" aria-hidden="true"></i>`;

export const ICON_SEARCH_SM = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="7" cy="7" r="4.5"></circle><path d="M10.5 10.5 14 14"></path></svg>';
const ICON_BELL_SM = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M4 11V7a4 4 0 0 1 8 0v4l1 1H3z"></path><path d="M6.5 13.5a1.6 1.6 0 0 0 3 0"></path></svg>';

export const NOTIFY_CSS = `
/* ---- 2.2.0 notifications: the bell, the tray, the whole view, the unread signal (design/2.2/Notifications.dc.html) ---- */
.jobs-bell .cnt { font-size: 11px; font-weight: 600; color: var(--queue-yellow); }
.row { padding-left: 18px; }
.row.un::before, .nr.un::before { content: ""; position: absolute; left: 6px; top: 50%; width: 6px; height: 6px; margin-top: -3px; border-radius: 50%; background: var(--queue-blue); }
.row.un .k, .nr.un .k { font-weight: 600; }
.row .ub { flex: none; font-size: 11px; font-weight: 600; color: var(--queue-blue); }
.tray { position: fixed; top: 50px; right: var(--tray-right, 129px); z-index: 30; width: 360px; max-width: calc(100vw - 24px); display: flex; flex-direction: column; padding: 6px; background: var(--vscode-editor-background, var(--bg)); border-radius: 12px; box-shadow: 0 8px 24px color-mix(in srgb, var(--vscode-widget-shadow, currentColor) 38%, transparent), 0 0 0 1px color-mix(in srgb, var(--fg) 12%, var(--bg)); }
.tray::before { content: ""; position: absolute; top: -5px; right: var(--caret, 28px); width: 10px; height: 10px; background: var(--vscode-editor-background, var(--bg)); transform: rotate(45deg); box-shadow: -1px -1px 0 color-mix(in srgb, var(--fg) 12%, var(--bg)); }
@media (max-width: 760px) { .tray { right: var(--tray-right, 12px); } }
.th { display: flex; align-items: center; gap: 8px; padding: 8px 10px 6px; }
.th .lbl { flex: 1; }
.hint { color: var(--muted); font-size: 12px; }
.tlist { max-height: 252px; overflow-y: auto; overflow-x: hidden; display: flex; flex-direction: column; gap: 0; }
.ti { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 8px; min-height: 32px; cursor: pointer; }
.ti:hover, .ti:focus-visible { background: var(--s1); outline: none; }
.ti .k { font-size: 12px; color: var(--fg); flex: none; }
.ti .w { flex: 1; min-width: 0; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ti .a { font-size: 11px; color: var(--muted); flex: none; min-width: 22px; text-align: right; }
.tbtn { font: inherit; border: 0; border-radius: 6px; padding: 2px 8px; font-size: 11px; flex: none; cursor: pointer; background: var(--s2); color: var(--fg); white-space: nowrap; }
.tbtn:hover:not([disabled]), .tbtn:focus-visible { background: var(--s3); outline: none; }
.tbtn[disabled] { opacity: 0.45; cursor: default; }
.tbtn.ghost { background: transparent; font-size: 12px; padding: 5px 10px; color: var(--dim); }
.tbtn.ghost:hover:not([disabled]), .tbtn.ghost:focus-visible { background: var(--s1); color: var(--fg); }
.tbtn.ghost.go { color: var(--queue-blue); }
.tf { display: flex; align-items: center; justify-content: space-between; padding: 2px 4px; }
.tsep { height: 1px; background: color-mix(in srgb, var(--fg) 10%, var(--bg)); margin: 4px 8px 2px; }
.nempty { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 6px; padding: 26px 18px; color: var(--muted); }
.nempty .ic { width: 36px; height: 36px; border-radius: 50%; background: var(--s1); display: flex; align-items: center; justify-content: center; color: var(--muted); }
.nempty b { font-weight: 300; font-size: 16px; color: var(--fg); }
.nempty p { margin: 0; font-size: 12px; line-height: 1.45; }
.nempty .tbtn { margin-top: 8px; padding: 6px 14px; font-size: 13px; }
.nhead { display: flex; align-items: center; gap: 8px; flex: none; }
.nhead .lbl { flex: 1; }
.nhead .quiet { padding: 3px 8px; }
.clr { position: relative; }
.clr summary { list-style: none; cursor: pointer; padding: 3px 8px; font-size: 12px; color: var(--dim); border-radius: 6px; }
.clr summary::-webkit-details-marker { display: none; }
.clr summary:hover, .clr[open] summary { background: var(--s1); color: var(--fg); }
.clr .menu { position: absolute; right: 0; top: 100%; z-index: 10; display: flex; flex-direction: column; min-width: 150px; padding: 4px; background: var(--vscode-editor-background, var(--bg)); border-radius: 8px; box-shadow: 0 8px 24px color-mix(in srgb, var(--vscode-widget-shadow, currentColor) 38%, transparent); }
.clr .menu button { text-align: left; background: transparent; border: 0; color: var(--fg); padding: 6px 10px; border-radius: 6px; cursor: pointer; font-size: 12px; }
.clr .menu button:hover { background: var(--s1); }
.nsearch { display: flex; align-items: center; gap: 8px; background: var(--s1); border-radius: 8px; padding: 6px 12px; color: var(--muted); flex: none; }
.nsearch:focus-within { background: var(--s2); }
.nsearch input { flex: 1; min-width: 0; border: 0; background: transparent; color: var(--fg); font: inherit; outline: none; padding: 0; }
.fchips { display: flex; flex-wrap: wrap; gap: 6px; flex: none; }
.fchip { display: flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; background: var(--s1); color: var(--fg); font-size: 12px; white-space: nowrap; border: 0; font-family: inherit; cursor: pointer; }
.fchip:hover, .fchip:focus-visible { background: var(--s2); outline: none; }
.fchip.on { background: var(--s3); }
.fchip .n { font-size: 11px; color: var(--muted); }
.dig { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; background: var(--s1); border-radius: 8px; flex: none; }
.dig .dh { display: flex; align-items: center; gap: 8px; }
.dig .dh .lbl { flex: 1; color: var(--queue-blue); }
.dig .rst { font-size: 11px; color: var(--muted); background: transparent; border: 0; cursor: pointer; padding: 2px 6px; border-radius: 6px; font-family: inherit; }
.dig .rst:hover { background: var(--s2); color: var(--fg); }
.dig .ln { display: flex; gap: 8px; align-items: baseline; font-size: 12px; color: var(--dim); }
.dig .ln .dot { align-self: center; }
.dig .ln b { font-weight: 400; color: var(--fg); white-space: nowrap; }
.dig .ln span:last-child { min-width: 0; }
.ndays { display: flex; flex-direction: column; gap: 14px; }
.nday .lbl { padding: 2px 10px 4px; display: block; }
.nr { position: relative; display: flex; align-items: flex-start; gap: 10px; padding: 8px 10px 8px 18px; border-radius: 8px; cursor: pointer; outline: none; }
.nr:hover, .nr:focus-visible { background: var(--s1); }
.nr.sel { background: color-mix(in srgb, var(--queue-blue) 9%, var(--s1)); }
.nr .dot { margin-top: 5px; }
.nr .nb { flex: 1; min-width: 0; }
.nr .nl { display: flex; gap: 8px; align-items: baseline; }
.nr .k { font-size: 12px; color: var(--dim); flex: none; }
.nr.un .k, .nr.un .wh { color: var(--fg); }
.nr .wh { color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.nr .sub { font-size: 11px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nr .ag { font-size: 11px; color: var(--muted); flex: none; margin-top: 2px; }
.nr .pill { color: var(--dim); background: var(--s3); font-size: 11px; padding: 0 7px; }
.nnone { color: var(--muted); font-size: 0.86rem; padding: 12px 2px; }
.wh-card .rows li { align-items: baseline; }
`;

// ---------------------------------------------------------------------------------------------------------------------- the tray

function trayLine(l: TrayLine): string {
  if (l.po) {
    // PO form (frame v23-w-notify): badge, key, what happened, the ticket's pill, the age; the ticket's title under it. A click opens the ticket.
    return `<div class="ti tip" role="button" tabindex="0" data-act="n-open" data-entry="${esc(l.entryId)}" data-item="${esc(l.itemId ?? '')}" title="${esc(`${l.key} · ${l.what} · ${l.po.title}`)}">${dot(l.dot)}<span class="proj">${esc(l.po.badge)}</span><span class="tb"><span class="tl"><span class="k mono">${esc(l.key)}</span><span class="w">${esc(l.what)}</span><span class="pill">${esc(l.po.pill)}</span></span><span class="sub">${esc(l.po.title)}</span></span><span class="a">${esc(l.age)}</span></div>`;
  }
  const act = l.action ? `<button type="button" class="tbtn" data-act="n-action" data-entry="${esc(l.entryId)}" data-item="${esc(l.itemId ?? '')}" data-data="${esc(l.action.kind === 'quick' ? l.action.button ?? '' : 'focus')}">${esc(l.action.label)}</button>` : '';
  return `<div class="ti" role="button" tabindex="0" data-act="n-open" data-entry="${esc(l.entryId)}" data-item="${esc(l.itemId ?? '')}" title="${esc(`${l.key} · ${l.what}`)}">${dot(l.dot)}<span class="k mono">${esc(l.key)}</span><span class="w">${esc(l.what)}</span><span class="a">${esc(l.age)}</span>${act}</div>`;
}

/** The popover under the bell: one line per item with something unread, at most one action each; Mark all read, See all. */
export function renderTray(m: TrayModel): string {
  const head = `<div class="th"><span class="lbl">Unread · ${m.items === 0 ? 'none' : `${m.items} ${m.lines.length > 0 && m.lines.every((l) => l.po) ? 'ticket' : 'item'}${m.items === 1 ? '' : 's'}`}</span><span class="hint">Esc closes</span></div>`;
  const body =
    m.items === 0
      ? `<div class="nempty"><span class="ic">${ICON_BELL_SM}</span><b>All caught up</b><p>Things that need you will toast and land here.<br>Updates arrive quietly.</p></div>`
      : `<div class="tlist">${m.lines.map(trayLine).join('')}</div>`;
  const foot = `<div class="tsep"></div><div class="tf"><button type="button" class="tbtn ghost" data-act="n-read-all"${m.items === 0 ? ' disabled' : ''}>Mark all read</button><button type="button" class="tbtn ghost go" data-act="n-see-all">See all →</button></div>`;
  return `<div class="tray" id="tray" role="dialog" aria-label="Unread notifications">${head}${body}${foot}</div>`;
}

// ---------------------------------------------------------------------------------------------------------------------- the whole view

function digestHtml(d: Digest): string {
  return [
    '<div class="dig" role="status">',
    `<div class="dh"><span class="lbl">Since you were away</span><span class="hint">${esc(d.away)}</span><button type="button" class="rst" data-act="n-dismiss-digest">Dismiss</button></div>`,
    ...d.lines.map((l) => `<div class="ln">${dot(l.dot)}<b>${esc(l.head)}</b><span>${esc(l.detail)}</span></div>`),
    '</div>',
  ].join('');
}

function rowHtml(r: WholeModel['days'][number]['rows'][number]): string {
  return [
    `<div class="nr${r.unread ? ' un' : ''}${r.selected ? ' sel' : ''}" role="option" tabindex="0" aria-selected="${r.selected}" data-act="n-select" data-entry="${esc(r.id)}" data-item="${esc(r.itemId ?? '')}" title="${esc(`${r.key} · ${r.what}`)}">`,
    dot(r.dot),
    `<div class="nb"><div class="nl"><span class="k mono">${esc(r.key)}</span><span class="wh">${esc(r.what)}</span>${r.count > 1 ? `<span class="pill" title="${r.count} events">${r.count}</span>` : ''}</div><div class="sub">${esc(r.sub)}</div></div>`,
    `<span class="ag">${esc(r.when)}</span>`,
    '</div>',
  ].join('');
}

/** The queue column while Notifications is the view: Back, Clear, search, tone chips, the digest, then the days. */
export function renderNotifications(m: WholeModel, digest: Digest | undefined, historyDays = 30): string {
  const head = `<div class="nhead"><button type="button" class="quiet" data-act="n-back" title="Back to the queue">← Back</button><span class="lbl">Notifications</span><details class="clr"><summary>Clear ▾</summary><div class="menu"><button type="button" data-act="n-clear-read">Clear read</button><button type="button" data-act="n-clear-all">Clear all</button></div></details></div>`;
  if (m.total === 0) {
    return [
      head,
      `<label class="nsearch">${ICON_SEARCH_SM}<input id="nsearch" type="search" placeholder="Search" aria-label="Search notifications" autocomplete="off" disabled /></label>`,
      `<div class="fchips">${m.chips.map((c) => `<button type="button" class="fchip${c.on ? ' on' : ''}" disabled>${c.filter === 'needs_you' ? dot('yellow') : c.filter === 'updates' ? dot('blue') : ''}${esc(c.label)} <span class="n">0</span></button>`).join('')}</div>`,
      `<div class="nempty"><span class="ic">${ICON_BELL_SM}</span><b>Nothing yet</b><p>Notifications from the last ${historyDays} days appear here, even after you read them.</p><button type="button" class="tbtn" data-act="n-back">Back to the queue</button></div>`,
    ].join('');
  }
  const chips = m.chips
    .map((c) => `<button type="button" class="fchip${c.on ? ' on' : ''}" data-act="n-filter" data-data="${c.filter}" aria-pressed="${c.on}">${c.filter === 'needs_you' ? dot('yellow') : c.filter === 'updates' ? dot('blue') : ''}${esc(c.label)} <span class="n">${c.count}</span></button>`)
    .join('');
  const days = m.days.map((d) => `<div class="nday"><span class="lbl">${esc(d.label)}</span>${d.rows.map(rowHtml).join('')}</div>`).join('');
  return [
    head,
    `<label class="nsearch">${ICON_SEARCH_SM}<input id="nsearch" type="search" placeholder="Search key, repo, text" aria-label="Search notifications" autocomplete="off" spellcheck="false" value="${esc(m.query)}" /></label>`,
    `<div class="fchips" role="group" aria-label="Filter by tone">${chips}</div>`,
    digest ? digestHtml(digest) : '',
    `<div class="list"><div class="ndays" role="listbox" aria-label="Notifications">${days || '<p class="nnone">Nothing matches.</p>'}</div></div>`,
  ].join('');
}

/** The focus pane with nothing chosen yet, in the whole view. */
export function renderNotifyFocusEmpty(): string {
  return '<div class="empty-focus"><p class="big">Nothing selected</p><p class="muted">Pick a notification and its item opens here.</p></div>';
}

// ---------------------------------------------------------------------------------------------------------------------- under a focused notification

export interface WhatHappened {
  lines: { at: string; text: string }[];
  /** How many notifications opening the item marked read. */
  read: number;
  /** Set when the item is no longer in the queue (a merged PR that left, a ticket Done). */
  gone?: string;
}

/** "What happened": the notification's own lines with their times, under the item it belongs to. */
export function renderWhatHappened(w: WhatHappened): string {
  const rows = w.lines.map((l) => `<li><span class="tm mono">${esc(l.at)}</span><span class="rt">${esc(l.text)}</span></li>`).join('');
  return [
    '<section class="card wh-card" aria-label="What happened">',
    '<div class="lbl">What happened · from this notification</div>',
    w.gone ? `<p class="note2">${esc(w.gone)}</p>` : '',
    `<ul class="rows">${rows}</ul>`,
    w.read > 0 ? `<p class="note2">Opening this item marked its ${w.read} notification${w.read === 1 ? '' : 's'} read.</p>` : '',
    '</section>',
  ].join('');
}
