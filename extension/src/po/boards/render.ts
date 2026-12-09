// The always-watching focus. Two views, both drawn from the watcher's last reads (watch.ts):
//   - Home (nothing open): every watched board as a tile: its five stages with each column's count under them, a green dot when nothing on it needs the
//     person (else how many do), and what moved in the last minutes. Clicking a tile opens the board.
//   - An open board: the Needs-you sidecar on the left (the tracker's items of that board's project, and the ITSM records mapped to it), then the board:
//     the five stages, each with the board's own columns as lanes, the tickets as cards in swimlanes by epic. A card is dragged to another column (moveCard
//     does what Jira does); the Undo bar offers the move back for a minute.

import { esc, SUMMARY_CHEV } from '../../cockpit/focus.js';
import { poCrumb } from '../cockpit/crumb.js';
import { inFlightReason } from '../board/guard.js';
import { typeChip } from './typeChip.js';

export { typeChip };
import { agoLabel, badgeOf, btn, tagChip, ICON_CHEV_DOWN, ICON_PLUS, ICON_TICK, ICON_X, renderPoFresh } from '../cockpit/render.js';
import type { FreshnessView } from '../../viewers/refresh.js';
import { tagHueIndex } from '../tagHue.js';
import { filterItems, type FilterItem } from '../../viewers/filter.js';
import type { TrackerTone } from '../tracker/types.js';
import { CANON_STAGES, STAGE_NAME, type CanonStage } from './stages.js';
import type { BoardState, LifecycleChip, WatchCard } from './watch.js';
import { CHANGED_FOR_MS } from './watch.js';

/** What the swimlanes are (the "Order by" dropdown). */
export type WatchGroup = 'epic' | 'assignee' | 'priority' | 'type' | 'none';
export const WATCH_GROUPS: readonly WatchGroup[] = ['epic', 'assignee', 'priority', 'type', 'none'];
export const WATCH_GROUP_LABEL: Readonly<Record<WatchGroup, string>> = { epic: 'Epic', assignee: 'Assignee', priority: 'Priority', type: 'Issue type', none: 'None' };

export interface BoardNeed {
  /** What the page's `select` act opens (a tracker row's id, or an ITSM queue row's id). */
  id: string;
  key: string;
  title: string;
  pill: string;
  tone: TrackerTone;
  detail: string;
  source: 'jira' | 'itsm';
  /** The project the record is raised on (an ITSM record's badge reads IT-UR: ITSM, then the project's alias). */
  project?: string;
}

export interface UndoView {
  key: string;
  said: string;
  /** Seconds left. */
  left: number;
}

export interface RunningView {
  id: string;
  key: string;
  title: string;
  pill: string;
}

export interface WatchHomeState {
  boards: BoardState[];
  needs: ReadonlyMap<number, BoardNeed[]>;
  /** Needs you that no watched board holds (a draft of a project without a board, an ITSM record not mapped). */
  elsewhere: BoardNeed[];
  running: RunningView[];
  resolved: boolean;
  configured: number;
  /** The Refresh pill (Dev's): the boards' oldest read. */
  fresh: FreshnessView;
  now: number;
  message?: string;
}

export interface WatchBoardState {
  state: BoardState;
  needs: BoardNeed[];
  swim: WatchGroup;
  /** How many Needs you rows Leave all would quiet. */
  leavable?: number;
  /** The top search box's query: Dev's syntax (words, "phrases", key:, type:, status:, assignee:, label:, AND / OR / NOT, /regex/), with related matches. */
  query?: string;
  /** Dev's "Show n ignored": the cards the hide settings leave out are drawn too. */
  showHidden?: boolean;
  /** The cells whose "n more" was opened (all their cards drawn). */
  expanded?: ReadonlySet<string>;
  fresh?: FreshnessView;
  /** Board-wide text filter (the page narrows the cards itself). */
  filter: string;
  undo?: UndoView;
  busyKey?: string;
  message?: string;
  /** The board can be opened in Jira (the host opens it: no address is in the page). */
  jiraUrl?: boolean;
  now: number;
}

const CHIP_WORD: Readonly<Record<LifecycleChip, string>> = { refine: 'Refine by Devs', poCheck: 'PO check', ready: 'Ready' };
const CHIP_TONE: Readonly<Record<LifecycleChip, string>> = { refine: 'yellow', poCheck: 'yellow', ready: 'green' };
/** The stage tones the Overview's tiles already use (Ready green, In progress blue, the rest neutral). */
const STAGE_TONE: Readonly<Record<CanonStage, string>> = { backlog: 'grey', ready: 'green', progress: 'blue', review: 'yellow', done: 'grey' };
const TILE_TONE: Readonly<Record<CanonStage, string>> = { backlog: '', ready: ' tone-green', progress: ' tone-blue', review: ' tone-yellow', done: '' };
/** Done holds many: a column shows this many, then "n more". */
const DONE_SHOWN = 6;
const CELL_SHOWN = 40;
const LANE_MIN_PX = 200;
const PRIORITY_ORDER = ['highest', 'blocker', 'critical', 'high', 'major', 'medium', 'normal', 'low', 'minor', 'lowest', 'trivial'];

/** "Alan Cole (ABC)" -> "AC": a name's first and last word, without what is in brackets or anything that is not a letter (it drew "A("). */
export const initials = (name: string): string => {
  const p = name.replace(/\([^)]*\)?|\[[^\]]*\]?/g, ' ').replace(/[^\p{L}\s'-]/gu, ' ').trim().split(/\s+/).filter((w) => /\p{L}/u.test(w));
  return ((p[0]?.[0] ?? '') + (p.length > 1 ? (p[p.length - 1]?.[0] ?? '') : (p[0]?.[1] ?? ''))).toUpperCase() || '?';
};
const typeWord = (t: string): string => (t ? t[0]!.toUpperCase() + t.slice(1) : '');

/** Needs you on a board: how many, or the green dot when nothing does. */
function needMark(n: number, loaded: boolean): string {
  if (!loaded) return '';
  return n > 0 ? `<span class="pill tone-yellow">${n} need${n === 1 ? 's' : ''} you</span>` : '<span class="u-row wb-calm" title="Nothing on this board needs you"><i class="dot tone-green" aria-hidden="true"></i><span>Nothing needs you</span></span>';
}

/** A record's badge: a ticket's project ("UR"), an ITSM record's "IT-" and the project it is raised on ("IT-UR"). */
const badgeFor = (n: BoardNeed): string => (n.source === 'itsm' ? `IT${n.project ? `-${badgeOf(n.project)}` : ''}` : badgeOf(n.key.replace(/-\d+$/, '')));

/** A Needs you line: the tracker's own row (cockpit/render.ts `.row`), so it reads, floats out on hover and clicks the same as Dev's queue. */
function needRow(n: BoardNeed): string {
  return [
    `<div class="row tone-${n.tone}" role="option" tabindex="0" data-act="select" data-id="${esc(n.id)}" aria-label="${esc(`${n.key} · ${n.title} · ${n.detail} · ${n.pill}`)}">`,
    '<i class="dot" aria-hidden="true"></i>',
    `<span class="rb"><span class="rk"><span class="proj">${esc(badgeFor(n))}</span><span class="k mono">${esc(n.key)}</span><span class="m">${esc(n.detail)}</span></span><span class="t">${esc(n.title)}</span></span>`,
    `<span class="p"><span class="pill">${esc(n.pill)}</span></span>`,
    '</div>',
  ].join('');
}

/** The tracker's Needs you group (header, Leave all, rows) inside a `.list`, as Dev's queue draws one. */
function needsGroup(needs: readonly BoardNeed[], title: string, leave?: { scope: string; n: number }): string {
  const leaveBtn = leave && leave.n > 0 ? `<button type="button" class="grpact" data-act="po-leave-all" data-data="${esc(leave.scope)}" title="Leave every one of them as it is: only something new brings one back">Leave all ${leave.n}</button>` : '';
  return `<div class="list"><div class="qgrp"><div class="grp needs-you"><h3>${esc(title)}</h3><span class="grpend">${leaveBtn}<span class="n">${needs.length}</span></span></div>${needs.map(needRow).join('')}</div></div>`;
}

// ---- Home ---------------------------------------------------------------------------------------------------------------------------

/** One watched board as the Overview draws a project: its badge, its five stage tiles (the board's own columns under each), and Open board. */
function boardCard(s: BoardState, needs: number, now: number): string {
  const snap = s.snap;
  const moved = snap ? snap.cards.filter((c) => c.changedAt !== undefined && now - c.changedAt < CHANGED_FOR_MS).length : 0;
  const tiles = CANON_STAGES.map((stage) => {
    const cards = snap?.cards.filter((c) => c.stage === stage) ?? [];
    const cols = snap?.map.columns.filter((c) => c.stage === stage) ?? [];
    const lanes = stage === 'backlog' && snap?.map.virtualBacklog ? [] : cols.filter((c) => cols.length > 1 || c.name.toLowerCase() !== STAGE_NAME[stage].toLowerCase());
    const sub = lanes.map((c) => `<span class="wt-sub" title="${esc(c.name)}">${esc(c.name)} · ${cards.filter((x) => x.column === c.name).length}</span>`).join('');
    return `<div class="tile${TILE_TONE[stage]}"><span class="num">${snap ? cards.length : '–'}</span><span class="lbl">${STAGE_NAME[stage]}</span>${sub}</div>`;
  }).join('');
  const meta = [s.board.project, typeWord(s.board.type)].filter(Boolean).join(' · ');
  const read = s.reading ? 'Reading…' : s.error ? `Read failed: ${s.error}` : s.snap ? `Read ${now - s.snap.readAt < 60_000 ? 'just now' : `${agoLabel(s.snap.readAt, now)} ago`}` : 'Waiting to read';
  return [
    `<section class="card wboard" data-board="${s.board.id}" data-open-act="po-watch" data-open-data="open" data-open-id="${s.board.id}" draggable="true" data-board-drag="${s.board.id}" tabindex="0" aria-label="${esc(`${s.board.name}: double-click to open`)}" title="Double-click to open · drag to reorder">`,
    `<div class="u-row"><span class="proj lg">${esc(badgeOf(s.board.project || s.board.name))}</span><div class="u-grow wb-name"><b>${esc(s.board.name)}</b>${meta ? ` <span class="muted small">${esc(meta)}</span>` : ''}</div>${needMark(needs, !!snap)}<button type="button" class="act ghost small wb-x" data-act="po-watch" data-data="remove" data-id="${s.board.id}" aria-label="Stop watching ${esc(s.board.name)}" title="Stop watching this board">${ICON_X}</button></div>`,
    `<div class="u-g5">${tiles}</div>`,
    `<div class="u-row"><span class="muted small">${esc(read)}${moved ? ` · ${moved} moved lately` : ''}</span><span class="u-grow"></span><span class="muted small">Double-click to open</span></div>`,
    '</section>',
  ].join('');
}

export function renderWatchHome(h: WatchHomeState): string {
  const total = h.boards.reduce((n, s) => n + (h.needs.get(s.board.id)?.length ?? 0), 0) + h.elsewhere.length;
  const head = [
    '<div class="u-row ovh">',
    '<h2 class="ft">Boards</h2>',
    `<span class="muted ovm">${h.boards.length} board${h.boards.length === 1 ? '' : 's'} · ${total} need you</span>`,
    '<span class="u-grow"></span>',
    `<span class="wh-fresh">${renderPoFresh(h.fresh, h.now, 'Boards')}</span>`,
    btn('New board', { icon: ICON_PLUS, act: 'po-watch', data: 'add', extra: ' data-ask-subject="new-board"' }),
    btn('New ticket', { cls: 'primary', icon: ICON_PLUS, act: 'po-new-batch' }),
    '</div>',
  ].join('');
  const say = h.message ? `<p class="msg" role="status">${esc(h.message)}</p>` : '';
  if (!h.configured) return `<div class="focus" data-view="boards">${head}${say}<p class="empty">Pick the Jira projects PO mode follows: each one's main board is watched from then on.</p><div class="u-row">${btn('Pick projects', { cls: 'primary', act: 'po-watch', data: 'projects' })}</div></div>`;
  const running = h.running.length ? `<div class="u-row u-wrap"><span class="lbl">Running</span>${h.running.map((r) => `<button type="button" class="fchip" data-act="select" data-id="${esc(r.id)}" title="${esc(r.title)}"><span class="mono">${esc(r.key)}</span> · ${esc(r.pill)}</button>`).join('')}</div>` : '';
  const body = !h.resolved ? '<p class="empty">Finding the boards.</p>' : h.boards.length ? `<div class="u-g2">${h.boards.map((s) => boardCard(s, h.needs.get(s.board.id)?.length ?? 0, h.now)).join('')}</div>` : '<p class="empty">None of the projects has a board J.O.B.S can read. Add one by its id with New board.</p>';
  const elsewhere = h.elsewhere.length ? `<section class="card wb-else">${needsGroup(h.elsewhere, 'Needs you, on no watched board')}</section>` : '';
  return `<div class="focus" data-view="boards">${head}${say}${running}${body}${elsewhere}</div>`;
}

// ---- An open board ------------------------------------------------------------------------------------------------------------------

interface Lane {
  stage: CanonStage;
  /** The column's name; '' = the board's backlog section; undefined = a stage the board has no column for (not a drop target). */
  column: string | undefined;
  title: string;
}

export function lanesFor(s: BoardState): Lane[] {
  const m = s.snap?.map;
  if (!m) return [];
  return CANON_STAGES.flatMap((stage): Lane[] => {
    const cols = m.columns.filter((c) => c.stage === stage).map((c) => ({ stage, column: c.name, title: c.name }));
    if (stage === 'backlog' && m.virtualBacklog) return [{ stage, column: '', title: 'Backlog' }, ...cols];
    return cols.length ? cols : [{ stage, column: undefined, title: STAGE_NAME[stage] }];
  });
}

const inLane = (c: WatchCard, l: Lane): boolean => (l.column === '' ? c.stage === 'backlog' && !c.column : l.column !== undefined && c.column === l.column && c.stage === l.stage);

/** A card as the Board draws one (`.bcard`): dot, key, who; the title opens it; the lifecycle pills; the backlog's quick actions (staged in Pending changes). */
/** Jira's flag on a card: the flag mark beside the key (the card is tinted too). */
export const FLAG_ICON = '<span class="wflag-i" title="Flagged: an impediment" aria-label="Flagged"><svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M3.5 1.5a.75.75 0 0 1 .75.75v.6c1.2-.55 2.5-.6 3.9.05 1.3.6 2.6.6 3.95-.1a.6.6 0 0 1 .9.53v6.4a.75.75 0 0 1-.42.67c-1.75.86-3.5.9-5.15.12-1.2-.56-2.15-.52-3.18.05V14a.75.75 0 0 1-1.5 0V2.25a.75.75 0 0 1 .75-.75z"/></svg></span>';

/** A person's initials in their own colour (the tag hue of their name: the same person reads the same everywhere). */
export const avatar = (name: string): string => `<span class="wav t${tagHueIndex(name) + 1}" title="${esc(name)}">${esc(initials(name))}</span>`;

/** The issue type as a coloured chip: Epic, Story, Task, Bug and the rest each in their own colour. */
/** The ticket's kind as Jira draws it, a coloured mark before the key (stories green, tasks blue, defects red, epics purple), its name on hover: apart from the labels. */
export function typeMark(type: string): string {
  const html = typeChip(type);
  const cls = /class="([^"]*)"/.exec(html)![1]!;
  return `<span class="${cls} wty-m" title="${esc(type)}" role="img" aria-label="${esc(type)}"></span>`;
}

/** The epic a card belongs to, in the epic's own colour (the same hue as its swimlane). */
const epicChip = (c: WatchCard): string => (c.epicKey ? `<span class="lab t${tagHueIndex(c.epicKey) + 1}" title="${esc(`${c.epicKey}${c.epicSummary ? ` · ${c.epicSummary}` : ''}`)}"><i class="ld" aria-hidden="true"></i>${esc(c.epicSummary ? (c.epicSummary.length > 28 ? `${c.epicSummary.slice(0, 27)}…` : c.epicSummary) : c.epicKey)}</span>` : '');

/** The PO lifecycle's own labels are the chip already; the other labels keep their tag colour. */
const LIFECYCLE_LABEL = /^(refine[-_ ]?by[-_ ]?devs|po[-_ ]?check|backlog[-_ ]?ready)$/i;

function card(c: WatchCard, boardId: number, now: number, busy: boolean, by: WatchGroup = 'none'): string {
  const tone = STAGE_TONE[c.stage];
  const fresh = c.changedAt !== undefined && now - c.changedAt < CHANGED_FOR_MS;
  const moved = fresh && c.from ? `Moved from ${STAGE_NAME[c.from]} · ${agoLabel(c.changedAt!, now)}` : '';
  // New only for a ticket created since the last read, beside its key; the Jira status is not repeated (the column says it)
  const isNew = fresh && c.isNew ? `<span class="pill tone-blue wnew" title="Created in Jira since the last read (seen ${esc(agoLabel(c.changedAt!, now))} ago)">New</span>` : '';
  const who = c.assignee ? `<span class="m">${avatar(c.assignee)}</span>` : '<span class="m"></span>';
  const labels = c.labels.filter((l) => !LIFECYCLE_LABEL.test(l)).slice(0, 4);
  const pills = [
    c.chip ? `<span class="pill tone-${CHIP_TONE[c.chip]}">${CHIP_WORD[c.chip]}</span>` : '',
    moved ? `<span class="pill tone-blue">${esc(moved)}</span>` : '',
  ].filter(Boolean).join('');
  const tags = [by !== 'epic' ? epicChip(c) : '', ...labels.map(tagChip)].filter(Boolean).join('');
  // The menu's Close items are off, with the guard's own sentence, on a card whose status already says the work is in flight (branches, pull requests and runs are asked when it is chosen)
  const inflight = inFlightReason({ status: c.status, branches: [], openPrs: [] });
  const search = `${c.key} ${c.title} ${c.assignee ?? ''} ${c.epicKey ?? ''} ${c.epicSummary ?? ''} ${c.issueType ?? ''} ${c.status} ${c.labels.join(' ')}`.toLowerCase();
  return [
    `<div class="bcard tone-${tone}${busy ? ' busy' : ''}${c.flagged ? ' wflag' : ''}" data-card="${esc(c.key)}" data-open-act="po-watch" data-open-data="card" data-search="${esc(search)}" draggable="${busy ? 'false' : 'true'}" data-drag-key="${esc(c.key)}" data-board="${boardId}" data-chip="${c.chip ?? ''}" data-cstage="${c.stage}" data-flag="${c.flagged ? '1' : ''}"${inflight ? ` data-inflight="${esc(inflight)}"` : ''} tabindex="0" aria-label="${esc(`${c.key}: ${c.title}`)}" title="Double-click to open · right-click for actions">`,
    `<div class="rk">${c.issueType ? typeMark(c.issueType) : `<i class="dot tone-${tone}" aria-hidden="true"></i>`}<span class="k mono">${esc(c.key)}</span>${isNew}${c.flagged ? FLAG_ICON : ''}${who}</div>`,
    `<div class="t" title="Double-click to open ${esc(c.key)}">${esc(c.title)}</div>`,
    pills ? `<div class="u-row u-wrap">${pills}</div>` : '',
    tags ? `<div class="u-row u-wrap wtags">${tags}</div>` : '',
    '</div>',
  ].join('');
}

/** The keys and lifecycle chips of a set of cards ("ACME-1:poCheck ACME-2:"): the page's right-click menu counts what each action applies to. */
const keysOf = (cards: readonly WatchCard[]): string => cards.map((c) => `${c.key}:${c.chip ?? ''}${c.flagged ? ':f' : ''}`).join(' ');

function column(cards: WatchCard[], l: Lane, boardId: number, now: number, busyKey: string | undefined, cell: string, open: boolean, by: WatchGroup): string {
  const shown = open ? cards : cards.slice(0, l.stage === 'done' ? DONE_SHOWN : CELL_SHOWN);
  const more = cards.length - shown.length;
  const drop = l.column !== undefined ? ` data-drop-col="${esc(l.column)}" data-board="${boardId}"` : ' data-nocol';
  const toggle = more > 0 ? `<button type="button" class="more wb-more" data-act="po-watch" data-data="more" data-id="${esc(cell)}">${more} more</button>` : open && cards.length > (l.stage === 'done' ? DONE_SHOWN : CELL_SHOWN) ? `<button type="button" class="more wb-more" data-act="po-watch" data-data="more" data-id="${esc(cell)}">Show fewer</button>` : '';
  return `<div class="bcol"${drop} data-stage="${l.stage}" data-title="${esc(l.title)}" data-keys="${esc(keysOf(cards))}">${shown.map((c) => card(c, boardId, now, c.key === busyKey, by)).join('')}${toggle}</div>`;
}

/** The swimlanes for the "Order by" choice: each with its title, its colour (a tag hue, stable per name) and its cards. */
export function groupCards(cards: readonly WatchCard[], by: WatchGroup): { id: string; title: string; sub?: string; cards: WatchCard[] }[] {
  if (by === 'none') return [{ id: 'all', title: '', cards: [...cards] }];
  const keyOf = (c: WatchCard): [string, string, string?] => {
    if (by === 'epic') return c.epicKey ? [c.epicKey, c.epicKey, c.epicSummary] : ['', 'No epic'];
    if (by === 'assignee') return c.assignee ? [c.assignee, c.assignee] : ['', 'Unassigned'];
    if (by === 'priority') return c.priority ? [c.priority, c.priority] : ['', 'No priority'];
    return c.issueType ? [c.issueType, c.issueType] : ['', 'No type'];
  };
  const by_ = new Map<string, { title: string; sub?: string; cards: WatchCard[] }>();
  for (const c of cards) {
    if (by === 'epic' && /^epic$/i.test(c.issueType ?? '')) continue;
    const [id, title, sub] = keyOf(c);
    const g = by_.get(id) ?? { title, ...(sub ? { sub } : {}), cards: [] };
    g.cards.push(c);
    by_.set(id, g);
  }
  const rank = (id: string): number => (by === 'priority' ? (PRIORITY_ORDER.indexOf(id.toLowerCase()) + 1 || 99) : 0);
  return [...by_].sort((a, b) => (a[0] === '' ? 1 : b[0] === '' ? -1 : rank(a[0]) - rank(b[0]) || b[1].cards.length - a[1].cards.length || a[0].localeCompare(b[0]))).map(([id, g]) => ({ id, ...g }));
}

/**
 * Every option's label sits in the same grid cell and only the chosen
 * one shows, so the chip is as wide as its longest option in whatever font the editor uses, and never resizes on a choice.
 */
function sizedLabel(by: WatchGroup): string {
  return `<span class="sortlbl">${WATCH_GROUPS.map((k) => (k === by ? `<span>${esc(WATCH_GROUP_LABEL[k])}</span>` : `<span class="ghost" aria-hidden="true">${esc(WATCH_GROUP_LABEL[k])}</span>`)).join('')}</span>`;
}

/** "Order by: Epic": the Overview's sort dropdown (the page opens and closes it; a choice is sent as `po-watch swim`). */
function orderPick(by: WatchGroup): string {
  const opts = WATCH_GROUPS.map((k) => `<button type="button" class="mi${k === by ? ' on' : ''}" role="menuitemradio" aria-checked="${k === by}" data-act="po-watch" data-data="swim" data-id="${k}">${esc(WATCH_GROUP_LABEL[k])}${k === by ? `<span class="ck">${ICON_TICK}</span>` : ''}</button>`).join('');
  return `<span class="u-rel sortpick"><button type="button" class="fchip" data-act="po-sort-open" aria-haspopup="menu" aria-expanded="false" title="The swimlanes: one per epic, person, priority or type">Order by: ${sizedLabel(by)} ${ICON_CHEV_DOWN}</button><div class="menu sortmenu" role="menu" aria-label="Order by" hidden>${opts}</div></span>`;
}

/** The words a kind of ticket is searched by: a defect is found by "bug" and "defect", a story by "story" and "user story". */
function kindWords(type: string | undefined): string[] {
  const t = (type ?? '').toLowerCase();
  if (/bug|defect|incident|problem/.test(t)) return ['bug', 'defect'];
  if (/story/.test(t)) return ['story', 'user story'];
  if (/sub-?task/.test(t)) return ['subtask', 'sub-task'];
  if (/task|chore/.test(t)) return ['task'];
  if (/epic/.test(t)) return ['epic'];
  return [];
}

/** A card as Dev's search reads an item: its epic and lifecycle mark are searchable text too. */
const filterItemOf = (c: WatchCard): FilterItem => ({
  id: c.key,
  key: c.key,
  title: c.title,
  status: c.status,
  ...(c.assignee ? { person: c.assignee } : {}),
  labels: [...c.labels, ...(c.chip ? [CHIP_WORD[c.chip]] : []), ...(c.flagged ? ['flagged'] : []), ...kindWords(c.issueType)],
  components: c.components,
  ...(c.issueType ? { type: c.issueType } : {}),
  project: c.project,
  description: [c.epicKey, c.epicSummary, c.column, STAGE_NAME[c.stage]].filter(Boolean).join(' '),
});

/** The board's cards narrowed by the search box, the way Dev's queue is: exact hits, else related ones; a query that does not parse shows everything and says why. */
export function searchCards(cards: readonly WatchCard[], query: string | undefined): { cards: WatchCard[]; note?: string; error?: string } {
  const q = (query ?? '').trim();
  if (!q || /^[\/>]/.test(q)) return { cards: [...cards] };
  const r = filterItems(cards.map(filterItemOf), q, {});
  if (r.error) return { cards: [...cards], error: r.error };
  const keep = new Set(r.shown);
  const out = cards.filter((c) => keep.has(c.key));
  const related = r.mode === 'related' && r.related.length > 0;
  const said = r.suggestions[0] ? ` · did you mean "${r.suggestions[0].query}"?` : '';
  return { cards: out, note: `${out.length} of ${cards.length} match "${q}"${related ? ' (related: nothing matched exactly)' : ''}${said}` };
}

export function renderWatchBoard(v: WatchBoardState): string {
  const s = v.state;
  const hiddenN = s.snap ? s.snap.cards.filter((c) => c.hidden).length : 0;
  const found = s.snap ? searchCards(v.showHidden ? s.snap.cards : s.snap.cards.filter((c) => !c.hidden), v.query) : undefined;
  const snap = s.snap && found ? { ...s.snap, cards: found.cards } : s.snap;
  const lanes = lanesFor(s);
  const n = Math.max(lanes.length, 1);
  const grid = `display: grid; grid-template-columns: repeat(${n}, minmax(0, 1fr)); gap: 10px`;
  // The board's controls sit on the breadcrumb's line, at its right, not on a row of their own
  const tools = [
    '<span class="wb-tools">',
    '<span class="chip" id="wb-selbar" hidden></span>',
    orderPick(v.swim),
    v.fresh ? `<span class="wh-fresh">${renderPoFresh(v.fresh, v.now, 'Board')}</span>` : '',
    '</span>',
  ].join('');
  const head = poCrumb({ back: { label: 'All boards', act: 'po-watch', data: 'home' }, here: s.board.name, statusHtml: needMark(v.needs.length, !!snap), right: tools });
  const status = [
    found?.note ? `<p class="note2 wb-found" role="status">${esc(found.note)}</p>` : '',
    found?.error ? `<p class="caution tone-yellow" role="status">The search does not parse (${esc(found.error)}): every card is shown.</p>` : '',
    v.undo ? `<div class="u-row msg" role="status"><span class="u-grow">${esc(v.undo.said)}</span>${btn('Undo', { cls: 'toned tone-blue', act: 'po-watch', data: 'undo' })}<span class="muted small">${v.undo.left} s</span></div>` : '',
    v.message ? `<p class="msg" role="status">${esc(v.message)}</p>` : '',
    s.error ? `<p class="caution tone-yellow" role="status">${esc(s.error)}</p>` : '',
    // only a read Jira cut short is said (hidden cards are the person's own choice: the toggle under the board)
    s.snap && s.snap.total > s.snap.cards.length ? `<p class="note2" role="status">Jira gave the first ${s.snap.cards.length} of ${s.snap.total} tickets.</p>` : '',
  ].filter(Boolean);
  const side = [
    '<aside class="card wb-side" aria-label="Needs you on this board">',
    v.needs.length ? needsGroup(v.needs, 'Needs you', { scope: String(s.board.id), n: v.leavable ?? 0 }) : '<div class="grp needs-you"><h3>Needs you</h3></div><div class="u-row wb-calm"><i class="dot tone-green" aria-hidden="true"></i><span>Nothing on this board needs you.</span></div>',
    '</aside>',
  ].join('');
  if (!snap) return `<div class="focus" data-view="watch-board">${head}${status.length ? `<div class="bstatus">${status.join('')}</div>` : ''}<div class="wb-body">${side}<p class="empty">${s.error ? 'The board could not be read.' : 'Reading the board.'}</p></div></div>`;
  const bars = `<ol class="bar wb-bar" style="${grid}" aria-label="Stages">${CANON_STAGES.map((stage) => `<li class="stage tone-${STAGE_TONE[stage]}" style="grid-column: span ${lanes.filter((l) => l.stage === stage).length}"><i aria-hidden="true"></i><span>${STAGE_NAME[stage]} <span class="chip">${snap.cards.filter((c) => c.stage === stage).length}</span></span></li>`).join('')}</ol>`;
  const names = `<div class="wb-cols" style="${grid}">${lanes.map((l) => {
    const why = snap.map.columns.find((c) => c.name === l.column)?.why;
    const same = l.title.toLowerCase() === STAGE_NAME[l.stage].toLowerCase() && lanes.filter((x) => x.stage === l.stage).length === 1;
    return `<p class="note2" data-stage="${l.stage}" data-title="${esc(l.title)}" data-keys="${esc(keysOf(snap.cards.filter((c) => inLane(c, l))))}"${why ? ` title="${esc(`${l.title}: ${STAGE_NAME[l.stage]} by ${why}. Right-click to act on all of it`)}"` : ''}>${l.column === undefined ? 'No column on this board' : same ? '' : esc(l.title)}</p>`;
  }).join('')}</div>`;
  const rows = groupCards(snap.cards, v.swim)
    .map((g) => {
      const cols = `<div class="bcols" style="${grid}">${lanes.map((l, li) => {
        const cell = `${s.board.id}|${v.swim}|${g.id}|${li}`;
        return column(g.cards.filter((c) => inLane(c, l)), l, s.board.id, v.now, v.busyKey, cell, v.expanded?.has(cell) === true, v.swim);
      }).join('')}</div>`;
      if (!g.title) return `<div class="wswim">${cols}</div>`;
      const hue = g.id ? ` t${tagHueIndex(g.id) + 1}` : '';
      const lead = v.swim === 'assignee' && g.id ? avatar(g.id) : v.swim === 'type' && g.id ? '' : '<i class="ld" aria-hidden="true"></i>';
      return `<details class="tgroup wswim${hue}" data-key="po-sec-wlane-${esc(v.swim)}-${esc(g.id || 'none')}" open><summary>${SUMMARY_CHEV}${lead}<span class="gt${v.swim === 'epic' && g.id ? ' mono' : ''}">${esc(g.title)}</span>${g.sub ? `<span class="gs">${esc(g.sub)}</span>` : '<span class="gs"></span>'}<span class="chip">${g.cards.length}</span></summary>${cols}</details>`;
    })
    .join('');
  return [
    `<div class="focus" data-view="watch-board" data-id="${s.board.id}">`,
    head,
    status.length ? `<div class="bstatus">${status.join('')}</div>` : '',
    `<div class="wb-body">${side}`,
    `<section class="card bcard-shell wb-shell"><div class="bscroll"><div class="binner" style="min-width: ${n * LANE_MIN_PX}px">${bars}${names}${rows}</div></div>${hiddenN > 0 ? `<button type="button" class="more wb-hidden" data-act="po-watch" data-data="hidden" title="What jobs.po.hiddenTypes / hiddenLabels and jobs.tickets.ignore leave out">${v.showHidden ? 'Hide' : 'Show'} ${hiddenN} hidden</button>` : ''}</section>`,
    '</div></div>',
  ].join('');
}

/** Only what the shared stylesheet has no class for: the sidecar beside the board, the swimlanes' colour, a drop target, a dragged or selected card, the full-width focus. */
export const WATCH_CSS = `
.wb-body { display: grid; grid-template-columns: minmax(260px, 320px) minmax(0, 1fr); gap: 12px; align-items: start; min-width: 0; }
.wb-side { position: sticky; top: 0; max-height: calc(100vh - 140px); padding: 12px; gap: 8px; }
.wb-side .list, .wb-else .list { flex: 1 1 auto; gap: 2px; overflow-y: auto; }
.wb-else { padding: 12px; }
.wb-calm { gap: 8px; color: var(--muted); font-size: 12px; }
.wboard { position: relative; }
.wboard > .u-row:first-child { padding-right: 22px; }
.wb-x { position: absolute; top: 6px; right: 6px; width: 24px; height: 24px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; color: var(--dim); background: transparent; }
.wboard:hover .wb-x, .wb-x:focus-visible { color: var(--fg); }
.wb-x svg { flex: none; width: 12px; height: 12px; }
.wb-x:hover:not([disabled]) { background: var(--s2); }
.wb-x:hover:not([disabled]), .wb-x:focus-visible { color: var(--fg); }
.wboard .tile .wt-sub { font-size: 11px; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wh-fresh .fresh { width: auto; }
.wb-tools { display: inline-flex; align-items: center; gap: 8px; flex: none; margin-left: auto; }
.sortlbl { display: inline-grid; justify-items: start; text-align: left; }
.sortlbl > span { grid-area: 1 / 1; white-space: nowrap; }
.sortlbl > .ghost { visibility: hidden; }
.ovh .act, .bhead .act, .wb-tools .act, .ovh .fresh, .bhead .fresh, .wb-tools .fresh, .bhead .fchip, .sortpick .fchip, .bhead .pg-inp { display: inline-flex; align-items: center; justify-content: center; gap: 4px; height: 30px; box-sizing: border-box; line-height: 1; padding-top: 0; padding-bottom: 0; }
.ovh .act, .bhead .act, .wb-tools .act { padding: 0 14px; }
.ovh .act.primary { padding: 0 16px; }
.ovh .act svg, .bhead .act svg, .wb-tools .act svg { flex: none; }
.bhead .pg-inp { display: block; }
.wb-shell { padding: 14px 16px; }
.wb-bar .stage span { font-size: 12.5px; color: var(--fg); font-weight: 600; }
.wb-cols .note2 { margin: 0; font-size: 11.5px; color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.wswim { margin: 10px 0 0; }
/* each swimlane is framed: a ring round it, its own colour on the left, a header band with a rule under it, room between two */
.wswim + .wswim { margin-top: 16px; }
details.wswim { background: var(--s1); box-shadow: inset 3px 0 0 var(--tg, var(--s3)), 0 0 0 1px color-mix(in srgb, var(--fg) 10%, transparent); padding: 0 8px 8px 11px; border-radius: 10px; overflow: hidden; }
details.wswim > summary { margin: 0 -8px 8px -11px; padding-left: 14px !important; padding-right: 12px !important; background: color-mix(in srgb, var(--tg, var(--fg)) 7%, var(--bg)); box-shadow: inset 3px 0 0 var(--tg, var(--s3)), inset 0 -1px 0 color-mix(in srgb, var(--fg) 10%, transparent); }
details.wswim:not([open]) > summary { margin-bottom: 0; box-shadow: inset 3px 0 0 var(--tg, var(--s3)); }
details.wswim > summary { padding: 10px 4px 8px; gap: 8px; align-items: center; font-size: 13px; }
.wb-more { align-self: flex-start; font-size: 12px; }
.bcol .wb-more { margin: 2px 4px; }
.wb-cols .note2[data-keys] { cursor: context-menu; }
.bcard.wflag { background: color-mix(in srgb, var(--queue-yellow) 8%, var(--s1)); box-shadow: inset 3px 0 0 var(--queue-yellow); }
.wswim .bcard.wflag:hover { background: color-mix(in srgb, var(--queue-yellow) 11%, var(--s1)); }
.wflag-i { display: inline-flex; color: var(--queue-yellow); }
.wav { display: inline-flex; align-items: center; justify-content: center; min-width: 22px; height: 22px; padding: 0 5px; box-sizing: border-box; border-radius: 999px; font-family: 'IBM Plex Mono', var(--vscode-editor-font-family, ui-monospace), monospace; font-size: 10.5px; font-weight: 600; letter-spacing: 0.02em; color: var(--tg, var(--dim)); background: color-mix(in srgb, var(--tg, var(--dim)) 20%, var(--bg)); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tg, var(--dim)) 35%, transparent); }
.wty { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: var(--tone, var(--dim)); background: color-mix(in srgb, var(--tone, var(--dim)) 14%, var(--bg)); border-radius: 4px; padding: 1px 7px; white-space: nowrap; }
.bcard .rk .m { flex: 1 0 auto; overflow: visible; }
.bcard .rk .wnew { flex: none; font-size: 10.5px; font-weight: 600; padding: 1px 7px; line-height: 1.3; }
.wty.wty-m { flex: none; width: 14px; height: 14px; padding: 0; gap: 0; justify-content: center; border-radius: 4px; background: color-mix(in srgb, var(--tone, var(--dim)) 22%, var(--bg)); }
.wty.wty-m::before { width: 6px; height: 6px; }
.wty.ty-bug.wty-m::before { border-radius: 50%; }
.wty.ty-epic.wty-m::before { transform: rotate(45deg); }
.bcard .rk .wty-k { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: transparent; padding: 0; font-size: 10.5px; letter-spacing: 0.04em; text-transform: uppercase; font-weight: 600; }
.wty::before { content: ''; width: 6px; height: 6px; border-radius: 2px; background: currentColor; }
/* user stories green, tasks blue, defects red */
.wty.ty-epic { --tone: var(--tag-5); } .wty.ty-story { --tone: var(--queue-green); } .wty.ty-task { --tone: var(--queue-blue); } .wty.ty-sub { --tone: var(--dim); } .wty.ty-spike { --tone: var(--queue-yellow); } .wty.ty-other { --tone: var(--tag-3); }
.wtags .lab { max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
details.wswim > summary .wav { margin-right: 2px; }
.wmenu { position: fixed; z-index: 30; min-width: 260px; max-width: 330px; padding: 0; gap: 0; overflow: hidden; border-radius: 12px; background: var(--s1); box-shadow: 0 0 0 1px color-mix(in srgb, var(--fg) 12%, transparent), 0 16px 40px color-mix(in srgb, var(--vscode-widget-shadow, currentColor) 50%, transparent); }
.wmenu .wm-h { display: flex; flex-direction: column; gap: 4px; padding: 12px 14px 11px; background: var(--bg); box-shadow: inset 0 -1px 0 color-mix(in srgb, var(--fg) 12%, transparent); }
.wmenu .wm-h.wm-row { flex-direction: row; align-items: center; justify-content: space-between; gap: 10px; }
.wmenu .wm-k { font-size: 11.5px; color: var(--muted); }
.wmenu .wm-t { font-size: 13px; font-weight: 600; color: var(--fg); line-height: 1.35; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.wmenu .wm-g { display: flex; flex-direction: column; gap: 2px; padding: 8px 6px; }
.wmenu .wm-cap { margin: 0 8px 4px; font-size: 10.5px; letter-spacing: 0.07em; text-transform: uppercase; color: var(--muted); }
.wmenu .wm-sep { height: 1px; background: color-mix(in srgb, var(--fg) 12%, transparent); }
.wmenu .mi { gap: 10px; padding: 8px 10px; font-size: 12.5px; border-radius: 8px; }
.wmenu .mi:hover, .wmenu .mi:focus-visible { background: var(--s3); outline: none; }
.wmenu .wm-i { display: inline-flex; align-items: center; justify-content: center; width: 16px; flex: none; color: var(--dim); }
.wmenu .mi:hover .wm-i { color: var(--fg); }
.wmenu .wm-i .dot { width: 8px; height: 8px; }
.wmenu .wm-l { flex: 1; min-width: 0; }
.wmenu .wm-n { flex: none; font-size: 11px; color: var(--dim); background: var(--bg); border-radius: 999px; padding: 1px 8px; }
.wmenu .wm-f { margin: 0; padding: 9px 14px; font-size: 11px; color: var(--muted); background: var(--bg); box-shadow: inset 0 1px 0 color-mix(in srgb, var(--fg) 12%, transparent); }
/* The breadcrumb's line carries the board's controls: it wraps rather than push the page wider than the window, and its right edge is the board's content edge */
.focus[data-view="watch-board"] .pcrumb { row-gap: 8px; padding-right: 16px; }
/* The open board stays inside the pane (a focused card or the menu could slide it sideways) and keeps room between its controls and the scrollbar */
body.cockpit.po-wide .focuspane { overflow-x: clip; }
html:has(> body.cockpit), body.cockpit { overflow: clip; }
.focus[data-view="watch-board"], .focus[data-view="boards"] { padding-right: 14px; min-width: 0; }
.wboard[data-open-act] { cursor: pointer; }
.wboard.bdragging { opacity: 0.45; }
.wboard.bdrop-before { box-shadow: inset 3px 0 0 var(--queue-blue); }
.wboard.bdrop-after { box-shadow: inset -3px 0 0 var(--queue-blue); }
.wboard[data-open-act]:hover { background: color-mix(in srgb, var(--fg) 3%, var(--bg)); }
.wboard[data-open-act]:focus-visible { outline: 2px solid var(--queue-blue); outline-offset: 2px; }
details.wswim > summary .gt { font-size: 13px; font-weight: 600; color: var(--fg); }
details.wswim > summary .gs { color: var(--dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
details.wswim .bcols { margin-top: 0; }
.wswim .bcol { min-height: 64px; background: var(--bg); }
/* every column is a well of its own, ringed, so where one ends and the next begins reads at a glance (with or without swimlanes) */
.wb-shell .bcol { background: color-mix(in srgb, var(--fg) 3%, var(--bg)); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fg) 9%, transparent); border-radius: 10px; padding: 8px; }
.wb-shell details.wswim .bcol { background: var(--bg); }
.wb-shell .wswim:not(details) .bcols { gap: 12px; }
.wb-shell .bcol[data-nocol] { background: transparent; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--fg) 6%, transparent); }
.wswim .bcard { background: var(--s2); }
.wswim .bcard:hover { background: var(--s3); }
.wswim .bcard .t { font-size: 13px; color: var(--fg); }
.bcol[data-drop-col].drop-on { background: color-mix(in srgb, var(--queue-blue) 14%, var(--bg)); box-shadow: inset 0 0 0 2px var(--queue-blue); }
.bcol[data-nocol] { background: transparent; }
.bcard[draggable="true"] { cursor: grab; user-select: none; }
.bcard[data-open-act] { user-select: none; }
.bcard[data-open-act] .t { cursor: inherit; }
.bcard[data-open-act] .t:hover { text-decoration: none; }
.bcard.dragging, .bcard.busy { opacity: 0.5; }
body.cockpit.po-wide .panes { grid-template-columns: minmax(0, 1fr); }
body.cockpit.po-wide .queue { display: none; }
body.cockpit.po-wide .focuspane { display: block; }
@media (max-width: 900px) { .wb-body { grid-template-columns: minmax(0, 1fr); } .wb-side { position: static; max-height: none; } }
`;
