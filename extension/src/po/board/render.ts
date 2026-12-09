// The Board's HTML (pure strings, no `vscode`; every dynamic string goes through `esc`). Built from the frame `v23-w-board` with KIT classes only: the header (back,
// project switcher, Swimlanes, Filter, Assignee), the five columns with a coloured top bar and a count, one line under each, swimlanes as `.tgroup` headers, `.bcol` / `.bcard`
// cards with their quick actions, and the right-click menu built from `.menu` (`.mi`, `.mi[disabled]`, `.why`, `.hr`), which has no frame of its own.
//
// Every click is `data-act="po-board"` with `data-data` = what and `data-id` = which one; the page script posts it. A card is a `.bcard[data-card]`: the page also opens its menu
// on the context-menu event, Shift+F10 and the context-menu key.

import { busyLine } from '../../ui/busy.js';
import { esc, SUMMARY_CHEV } from '../../cockpit/focus.js';
import { poCrumb } from '../cockpit/crumb.js';
import { avatar } from '../boards/render.js';
import { badgeOf, btn, ICON_CHEV_DOWN, ICON_PLUS, tagChip } from '../cockpit/render.js';
import { assigneesOf, BOARD_COLUMNS, BOARD_FOOTER, BOARD_LIFECYCLE, COLUMN_INFO, type BoardCard, type BoardColumnId, type BoardLane, type BoardModel, type LaneBy } from './model.js';

/** What the close safeguard says about a ticket (checked when the menu opens, and again at write time). */
export type CloseGuard = { state: 'checking' } | { state: 'ok' } | { state: 'blocked'; why: string; started?: true };

export interface BoardMenu {
  key: string;
  guard: CloseGuard;
}

export interface BoardViewState {
  model: BoardModel;
  /** The projects the switcher lists, with Jira's name when known. */
  projects: readonly { key: string; name?: string }[];
  projectMenu?: boolean;
  lane: LaneBy;
  text: string;
  /** The label / component filter that is on. */
  labels: readonly string[];
  components: readonly string[];
  assignee?: string;
  /** The Filter chip's panel is open. */
  filterOpen?: boolean;
  assigneeMenu?: boolean;
  collapsed: ReadonlySet<string>;
  /** Cards the person opened to check (ACs, intent, description): they show "Checked" + Mark as Ready. */
  checked: ReadonlySet<string>;
  menu?: BoardMenu;
  /** The card whose action is running. */
  busyKey?: string;
  busy?: string;
  message?: string;
  loading?: boolean;
  /** The "Dispatch agent: draft from..." box. */
  dispatch?: { source: 'text' | 'ticket' | 'page'; text: string; plan?: string };
  now: number;
  lanes: readonly BoardLane[];
  /** Stage a card was moved from (a refused move is outlined dashed red). */
  refusedKey?: string;
  /** Tickets whose Mark refined / Tag waits to be sent (they go together once the person stops clicking). */
  queued?: ReadonlySet<string>;
  /** The queue is being sent now. */
  sending?: boolean;
}

const act = (label: string, op: string, o: { id?: string; cls?: string; off?: string; icon?: string; extra?: string } = {}): string =>
  btn(label, { act: 'po-board', data: op, ...(o.id !== undefined ? { id: o.id } : {}), ...(o.cls ? { cls: o.cls } : {}), ...(o.off ? { off: o.off } : {}), ...(o.icon ? { icon: o.icon } : {}), ...(o.extra ? { extra: o.extra } : {}) });


const TONE_OF: Readonly<Record<BoardColumnId, string>> = { drafts: 'blue', poCheck: 'yellow', refining: 'blue', readyForCheck: 'yellow', backlogReady: 'green' };

/** The Jira stages a ticket can be moved to by hand: its three Jira columns. */
export const MOVE_STAGES: readonly BoardColumnId[] = ['refining', 'readyForCheck', 'backlogReady'];

// ---------------------------------------------------------------------------------------------------------------------- the card

function quick(c: BoardCard, s: BoardViewState): string {
  if (s.queued?.has(c.key)) return `<div class="u-row"><span class="pill tone-blue" data-queued>${s.sending ? 'Sending' : 'Queued'}</span><span class="muted small">Sent with the others once you stop clicking</span></div>`;
  const busy = s.busyKey === c.key ? ' disabled aria-disabled="true"' : '';
  const a = (label: string, op: string, cls = '', icon?: string): string => act(label, op, { id: c.key, cls, ...(icon ? { icon } : {}), ...(busy ? { extra: busy } : {}) });
  const pill = (text: string, tone: string): string => `<div class="u-row"><span class="pill tone-${tone}">${esc(text)}</span></div>`;
  switch (c.column) {
    case 'drafts':
      return pill(c.agentDrafting ? 'Agent drafting' : c.gaps ? (c.gapsTotal ? `Gaps ${c.gapsTotal - c.gaps + 1} of ${c.gapsTotal}` : `Gaps ${c.gaps}`) : 'Draft', 'blue');
    case 'poCheck':
      return `${pill(c.refused ? 'Refused' : 'Draft ready', c.refused ? 'red' : 'yellow')}<div class="u-row">${a('Check', 'check', 'primary')}</div>`;
    case 'refining':
      return c.tagged
        ? `<div class="u-row u-wrap"><span class="pill tone-yellow">Refine by Devs</span>${a('Mark refined', 'mark-refined')}</div>`
        : `<div class="u-row u-wrap">${a('Tag Refine by Devs', 'tag')}${a('Mark refined', 'mark-refined')}</div><span class="muted small">No tag: counts as refined</span>`;
    case 'readyForCheck':
      return s.checked.has(c.key)
        ? `<div class="u-row u-wrap"><span class="chip">Checked</span>${a('Mark as Ready', 'mark-ready', 'primary')}</div>`
        : `<div class="u-row">${a('Check ACs, intent, description', 'check-acs')}</div>`;
    case 'backlogReady':
      return '';
  }
}

export function renderCard(c: BoardCard, s: BoardViewState): string {
  const tone = TONE_OF[c.column];
  const who = c.assignee ? `<span class="m">${avatar(c.assignee)}</span>` : '<span class="m"></span>';
  const chips = c.labels.length ? `<div class="u-row u-wrap">${c.labels.map(tagChip).join('')}</div>` : '';
  const moved = c.movedBackFrom ? `<div class="u-row"><span class="pill tone-red" title="A change by someone moved it back">Moved back from ${esc(c.movedBackFrom)}</span></div>` : '';
  const menuOpen = s.menu?.key === c.key;
  const refused = s.refusedKey === c.key ? ' ghost refused' : '';
  // the menu's fresh check found it started: the card says so instead of offering the Refining actions it no longer has (the board is read again when the menu closes)
  const started = menuOpen && s.menu?.guard.state === 'blocked' && s.menu.guard.started === true;
  const search = `${c.key} ${c.title} ${c.assignee ?? ''}`.toLowerCase();
  return [
    `<div class="bcard tone-${tone}${menuOpen ? ' sel' : ''}${refused} u-rel" data-card="${esc(c.key)}" data-open-act="po-board" data-open-data="open" data-search="${esc(search)}" tabindex="0" aria-label="${esc(`${c.key}: ${c.title}`)}"${menuOpen ? ' aria-haspopup="menu" aria-expanded="true"' : ' aria-haspopup="menu"'}>`,
    `<div class="rk"><i class="dot tone-${tone}" aria-hidden="true"></i><span class="k mono">${esc(c.key)}</span>${who}</div>`,
    `<div class="t" title="Double-click to open ${esc(c.key)}">${esc(c.title)}</div>`,
    started ? '<div class="u-row"><span class="pill tone-blue" data-started>Started in Jira</span><span class="muted small">Not in this column any more.</span></div>' : moved,
    chips,
    started ? '' : quick(c, s),
    c.refused ? `<p class="caution tone-red" role="status">${esc(c.refused)}</p>` : '',
    menuOpen ? renderMenu(c, s.menu!) : '',
    '</div>',
  ].join('');
}

// ---------------------------------------------------------------------------------------------------------------------- the context menu

const STAGE_WORD: Readonly<Record<BoardColumnId, string>> = { drafts: 'Drafts', poCheck: 'Ready to create', refining: 'Refine by Devs', readyForCheck: 'Refined', backlogReady: 'Ready' };

/** A menu item. A disabled one says why under it (`.why`), and in its tooltip. */
const mi = (label: string, op: string, key: string, o: { off?: string; id?: string; go?: string } = {}): string =>
  `<button type="button" class="mi" role="menuitem" data-act="po-board" data-data="${esc(op)}" data-id="${esc(o.id ?? key)}"${o.off ? ` disabled aria-disabled="true" title="${esc(o.off)}"` : ''}>${esc(label)}${o.go ? `<span class="go">${esc(o.go)}</span>` : ''}</button>`;

export function renderMenu(c: BoardCard, m: BoardMenu): string {
  const local = c.local === true;
  const closeOff = local ? 'A draft is not in Jira yet: there is nothing to close. Discard it from its own view.' : m.guard.state === 'blocked' ? m.guard.why : m.guard.state === 'checking' ? 'Checking whether anyone is working on it.' : undefined;
  const why = (t: string | undefined): string => (t ? `<p class="why">${esc(t)}</p>` : '');
  // a ticket the fresh check found started is no longer the Refining card the board drew: no "Move to ..." and no tag items on it (the board is read again)
  const started = m.guard.state === 'blocked' && m.guard.started === true;
  const moves = local || started
    ? ''
    : MOVE_STAGES.filter((x) => x !== c.column)
        .map((x) => mi(`Move to ${STAGE_WORD[x]}`, 'move', c.key, { id: `${c.key}|${x}` }))
        .join('');
  const tag = local || started || c.column === 'backlogReady' ? '' : mi(c.tagged ? 'Untag Refine by Devs' : 'Tag Refine by Devs', c.tagged ? 'untag' : 'tag', c.key);
  return [
    `<div class="menu" role="menu" data-board-menu aria-label="${esc(`Actions for ${c.key}`)}" style="top: 30px; right: 8px">`,
    mi(local ? 'Open the draft' : 'Open', 'open', c.key),
    mi('Open in chat', 'chat', c.key),
    mi('Open in Jira', 'jira', c.key, local ? { off: 'It is not in Jira yet.' } : {}),
    moves || tag ? '<div class="hr"></div>' : '',
    moves,
    tag,
    '<div class="hr"></div>',
    mi('Close as done', 'close-done', c.key, closeOff ? { off: closeOff } : {}),
    why(closeOff),
    mi('Close as duplicate of...', 'close-dup', c.key, closeOff ? { off: closeOff } : {}),
    why(closeOff),
    '</div>',
  ].join('');
}

// ---------------------------------------------------------------------------------------------------------------------- the header

function renderHeader(s: BoardViewState): string {
  const cur = s.projects.find((p) => p.key === s.model.project);
  const items = s.projects.map((p) => `<button type="button" class="mi${p.key === s.model.project ? ' on' : ''}" role="option" data-act="po-board" data-data="project" data-id="${esc(p.key)}"><span class="k mono">${esc(p.key)}</span><span>${esc(p.name ?? '')}</span></button>`).join('');
  const switcher = `<span class="u-rel bsw"><button type="button" class="pick one"aria-haspopup="listbox" aria-expanded="${s.projectMenu === true}" data-act="po-board" data-data="project-menu"><span class="proj">${esc(badgeOf(s.model.project))}</span><span><b>${esc(s.model.project)}</b> <span class="muted">${esc(cur?.name ?? '')}</span></span><span class="u-end">${ICON_CHEV_DOWN}</span></button>${s.projectMenu ? `<div class="menu" role="listbox" style="top: 34px; left: 0">${items}</div>` : ''}</span>`;
  const lanes = (['epic', 'assignee', 'none'] as const).map((l) => `<button type="button" class="${s.lane === l ? 'on' : ''}" data-act="po-board" data-data="lane" data-id="${l}">${l === 'epic' ? 'Epic' : l === 'assignee' ? 'Assignee' : 'None'}</button>`).join('');
  const nFilters = s.labels.length + s.components.length + (s.text.trim() ? 1 : 0);
  const who = s.assignee ? (s.assignee === 'none' ? 'Unassigned' : s.assignee) : 'anyone';
  const people = assigneesOf(s.model.cards);
  const assMenu = s.assigneeMenu
    ? `<div class="menu" role="listbox" style="top: 30px; right: 0"><button type="button" class="mi${!s.assignee ? ' on' : ''}" role="option" data-act="po-board" data-data="assignee" data-id="">Anyone</button>${people.map((p) => `<button type="button" class="mi${s.assignee === p ? ' on' : ''}" role="option" data-act="po-board" data-data="assignee" data-id="${esc(p)}">${esc(p)}</button>`).join('')}<button type="button" class="mi${s.assignee === 'none' ? ' on' : ''}" role="option" data-act="po-board" data-data="assignee" data-id="none">Unassigned</button></div>`
    : '';
  return [
    poCrumb({ back: { label: 'Overview', act: 'po-board', data: 'overview' }, here: `Board · ${s.model.project}` }),
    '<div class="u-row bhead">',
    switcher,
    '<span class="u-grow"></span>',
    '<span class="lbl">Swimlanes</span>',
    `<span class="pg-seg" role="group" aria-label="Swimlanes">${lanes}</span>`,
    `<button type="button" class="fchip" data-act="po-board" data-data="filter-toggle" aria-expanded="${s.filterOpen === true}">Filter${nFilters ? ` · ${nFilters}` : ''}</button>`,
    `<span class="u-rel"><button type="button" class="fchip" data-act="po-board" data-data="assignee-menu">Assignee: ${esc(who)}</button>${assMenu}</span>`,
    '</div>',
  ].join('');
}

function renderFilter(s: BoardViewState, labels: readonly string[], components: readonly string[]): string {
  if (!s.filterOpen) return '';
  const chip = (op: string, name: string, on: boolean): string => `<button type="button" class="fchip${on ? ' on' : ''}" aria-pressed="${on}" data-act="po-board" data-data="${op}" data-id="${esc(name)}">${esc(name)}</button>`;
  return [
    '<section class="card"><div class="u-col12">',
    `<div class="u-row"><span class="lbl">Text</span><input class="pg-inp" id="board-filter" data-po-field="board:text" style="max-width: 320px" placeholder="Key, title or person" aria-label="Filter the board by text" value="${esc(s.text)}" autocomplete="off" spellcheck="false">${act('Clear filters', 'filter-clear', { cls: 'ghost' })}</div>`,
    labels.length ? `<div class="u-row u-wrap"><span class="lbl">Labels</span>${labels.map((l) => chip('filter-label', l, s.labels.includes(l))).join('')}</div>` : '',
    components.length ? `<div class="u-row u-wrap"><span class="lbl">Components</span>${components.map((l) => chip('filter-component', l, s.components.includes(l))).join('')}</div>` : '',
    '</div></section>',
  ].join('');
}

// ---------------------------------------------------------------------------------------------------------------------- columns, lanes, dispatch

function renderBars(s: BoardViewState): string {
  return `<ol class="bar bgrid5" aria-label="PO lifecycle">${BOARD_COLUMNS.map((id) => `<li class="stage tone-${TONE_OF[id]}"><i aria-hidden="true"></i><span>${esc(COLUMN_INFO[id].title)} <span class="chip">${s.model.counts[id]}</span></span></li>`).join('')}</ol>` + `<div class="bgrid5">${BOARD_COLUMNS.map((id) => `<div><p class="note2" style="margin: 0">${esc(COLUMN_INFO[id].explains)}</p>${id === 'refining' ? bulkRefining(s) : ''}</div>`).join('')}</div>`;
}

/** The Refining column's mass actions over the cards the board shows (the filter applies): one yes for the list, sent one at a time. */
function bulkRefining(s: BoardViewState): string {
  const cards = s.lanes.flatMap((l) => l.columns.refining).filter((c) => !c.local && !s.queued?.has(c.key));
  if (cards.length === 0) return '';
  const untagged = cards.filter((c) => !c.tagged).length;
  const off = s.sending ? { off: 'Sending the queued tickets now' } : {};
  return `<div data-bulk style="margin-top: 8px">${act(`Mark all refined (${cards.length})`, 'bulk-refined', { ...off })}${untagged ? act(`Tag all Refine by Devs (${untagged})`, 'bulk-tag', { ...off }) : ''}</div>`;
}

function renderDispatch(s: BoardViewState): string {
  const d = s.dispatch;
  if (!d) return `<div class="u-row">${act('Dispatch agent: draft from...', 'dispatch-open', { icon: ICON_PLUS })}</div>`;
  const src = (id: 'text' | 'ticket' | 'page', label: string): string => act(label, 'dispatch-source', { id, cls: `small${d.source === id ? ' primary' : ' ghost'}` });
  const ph = d.source === 'text' ? 'Paste notes, a QA report or a list: one ticket per line or per paragraph' : d.source === 'ticket' ? 'A Jira ticket key, for example SHOP-12' : 'A Confluence page: its address or its id';
  return [
    '<section class="card"><div class="u-col12">',
    `<div class="u-row u-wrap"><span class="lbl">Draft from</span><span class="quick">${src('text', 'Pasted text')}${src('ticket', 'A Jira ticket')}${src('page', 'A Confluence page')}</span></div>`,
    d.source === 'text' ? `<textarea class="vtext" data-po-field="board:dispatch" style="height: 96px; min-height: 0" aria-label="Source text" placeholder="${esc(ph)}" spellcheck="true">${esc(d.text)}</textarea>` : `<input class="pg-inp" data-po-field="board:dispatch" aria-label="Source" placeholder="${esc(ph)}" value="${esc(d.text)}" autocomplete="off" spellcheck="false">`,
    d.plan ? `<p class="note2">${esc(d.plan)}</p>` : '<p class="note2">Agents write drafts here, on this machine: nothing reaches Jira. One agent drafts each ticket; the number of model calls is said before anything starts.</p>',
    `<div class="u-row">${act('Draft it', 'dispatch-go', { cls: 'primary', extra: ' data-from="board:dispatch"' })}${act('Cancel', 'dispatch-cancel', { cls: 'ghost' })}</div>`,
    '</div></section>',
  ].join('');
}

function renderLane(l: BoardLane, s: BoardViewState): string {
  const open = !s.collapsed.has(l.id);
  const cols = BOARD_COLUMNS.map((id) => `<div class="bcol" data-col="${id}" data-title="${esc(COLUMN_INFO[id].title)}">${l.columns[id].map((c) => renderCard(c, s)).join('')}</div>`).join('');
  return `<details class="tgroup" data-key="po-sec-lane-${esc(l.id)}" data-lane="${esc(l.id)}"${open ? ' open' : ''}><summary>${SUMMARY_CHEV}<span class="gt">${esc(l.title)}</span><span class="gs">${esc(l.sub)}</span></summary><div class="bcols bgrid5">${cols}</div></details>`;
}

const statusStack = (lines: readonly string[]): string => {
  const on = lines.filter(Boolean);
  return on.length ? `<div class="bstatus">${on.join('')}</div>` : '';
};

/** The Board for one project. */
export function renderBoard(s: BoardViewState): string {
  const all = s.model.cards;
  const labels = [...new Set(all.flatMap((c) => c.labels))].sort((a, b) => a.localeCompare(b));
  const components = [...new Set(all.flatMap((c) => c.components))].sort((a, b) => a.localeCompare(b));
  const shown = s.lanes.reduce((n, l) => n + l.total, 0);
  const { at: readAt } = s.model;
  const footer = `${BOARD_FOOTER} ${s.model.at ? 'Updated just now.' : ''}`.trim();
  return [
    `<div class="focus" data-view="board" data-id="${esc(s.model.project)}">`,
    renderHeader(s),
    renderFilter(s, labels, components),
    // What is going on, in ONE stack of same-sized lines (working, said, Jira's problem), not three blocks of three sizes
    statusStack([
      s.busy ? busyLine(s.busy) : '',
      s.loading && !readAt ? busyLine(`Reading ${s.model.project} from Jira`) : '',
      s.message ? `<p class="msg" role="status">${esc(s.message)}</p>` : '',
      s.model.problem ? `<p class="caution tone-yellow" role="status">${esc(s.model.problem)} The drafts below are still yours.</p>` : '',
      s.model.truncated ? '<p class="caution tone-yellow" role="status">A column holds more tickets than are listed here: its count is Jira\'s, and the list is cut at 200. Narrow it with the filter.</p>' : '',
    ]),
    renderDispatch(s),
    `<section class="card bcard-shell"><div class="bscroll"><div class="binner">${renderBars(s)}<p class="note2" data-board-lifecycle>${esc(BOARD_LIFECYCLE)}</p>${shown === 0 ? `<p class="empty bempty">${all.length === 0 ? `Nothing in ${esc(s.model.project)}'s lifecycle yet. Start a draft from the Overview, or dispatch an agent above.` : 'No ticket matches the filter.'}</p>` : s.lanes.map((l) => renderLane(l, s)).join('')}</div></div><p class="note2">${esc(footer)}</p></section>`,
    '</div>',
  ].join('');
}
