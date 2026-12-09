// The PO cockpit's HTML. Pure strings, no `vscode`: the tracker column, the Overview and the focus panel, drawn from the S0 model (po/tracker) and
// the detail a port hands in (types.ts). Every class is a shipped Dev class or one KIT.md lists as new in 2.3 (po/cockpit/css.ts); every dynamic string goes
// through `esc` here and nowhere else. The page is the Dev cockpit's (cockpit/render.ts `renderCockpit`): the host swaps these regions in with the same
// `view` message, and the page script posts the clicks (`data-act`), so nothing here needs a script of its own.
//
// Frames: design/2.3 (canvas-v23 `w-overview`, `w-focus-*`, `w-notify*`, `c-action-chat`). Where a drawn detail contradicts a decided rule the rule wins:
//   - Open in Jira is drawn only when the item has a Jira key, and the options per item kind are `optionsFor` (S0), not the frame's per-frame buttons.
//   - What a later stage builds (Create S2, Batch S3, Board S4, research engine and Answer now / Stop S5) is drawn disabled, with the reason in its title.

import { busyLine } from '../../ui/busy.js';
import { esc, SUMMARY_CHEV } from '../../cockpit/focus.js';
import { renderTicketText } from '../../cockpit/markdown.js';
import { lineDiff } from './lineDiff.js';
import { poProgressOf, renderPoProgress } from './progressView.js';
import type { FreshnessView } from '../../viewers/refresh.js';
import { tagHueIndex } from '../tagHue.js';
import { filledTag } from '../filledTag.js';
import { hasJiraKey, type PoOption } from '../tracker/options.js';
import { TRACKER_GROUP_LABEL, TRACKER_GROUPS, type TrackerGroup, type TrackerItem, type TrackerKind, type TrackerTone, type TrackerView } from '../tracker/types.js';
import { checkAction, checkRest, findingActions, researchBtn, researchHeaderButton } from './readinessView.js';
import { SECTION_HINT } from '../create/model.js';
import { checkRow, sidePanel, SPIN, withPanel } from './sidePanel.js';
import { poCrumb } from './crumb.js';
import { typeChip } from '../boards/typeChip.js';
import { ICON_CHEV_DOWN, ICON_PLUS, pickField, pickMenu, pickOption, pickTrigger } from './picker.js';
import type { ProjectLists } from '../actions/types.js';
import { LIFECYCLE_STAGES, PO_TABS, SORT_LABEL, type ChangeView, type FilledFromChat, type FindingCard, type OverviewProject, type OverviewSort, type PoDetail, type PoTab, type ReadinessView, type ResearchRun } from './types.js';

// ---------------------------------------------------------------------------------------------------------------------- small helpers

/** The reasons a button is off until the stage that builds it. One place, so the tests can name them. */
export const LATER = {
  create: 'A ticket that is already created is changed in Jira, or in chat.',
  batch: 'Arrives with Batch (stage S3): several tickets from one source, created one at a time after your yes.',
  research: 'Arrives with the research engine (stage S5): it can answer from what is found so far, or stop and keep the findings.',
  classify: 'These are the ticket\'s own in Jira. Change them in Jira, or ask in chat.',
} as const;

const ICON_REFRESH = '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"></path><path d="M13.5 2.5v3.6H9.9"></path></svg>';
const ICON_CHEV = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4l4 4-4 4"></path></svg>';
export { ICON_CHEV_DOWN, ICON_PLUS };
export const ICON_X = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
const ICON_BOARD = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><rect x="2" y="3" width="4" height="10" rx="1"></rect><rect x="9" y="3" width="5" height="6" rx="1"></rect></svg>';
export const ICON_BACK = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13 8H3M7 4L3 8l4 4"></path></svg>';
export const ICON_TICK = '<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8.5l3.2 3.2L13 5"></path></svg>';

/** "9 m", "1 h", "3 d": the age the frames draw (a space before the unit). */
export function agoLabel(at: number, now: number): string {
  const min = Math.floor(Math.max(0, now - at) / 60_000);
  if (min < 60) return `${Math.max(1, min)} m`;
  if (min < 60 * 24) return `${Math.floor(min / 60)} h`;
  return `${Math.floor(min / 60 / 24)} d`;
}

/** The two letters of a project badge; a draft with no project shows two dots. */
export const badgeOf = (project: string): string => (/^[A-Za-z][A-Za-z0-9_]+$/.test(project) ? project.slice(0, 2).toUpperCase() : '··');

/** A label or component chip: the colour is the name's (tagHueIndex), identical everywhere. */
export const tagChip = (name: string): string => `<span class="lab t${tagHueIndex(name) + 1}">${esc(name)}</span>`;

const toneClass = (t: TrackerTone): string => `tone-${t}`;

export const btn = (label: string, o: { act?: string; data?: string; id?: string; cls?: string; off?: string; extra?: string; icon?: string } = {}): string =>
  `<button type="button" class="act${o.cls ? ` ${o.cls}` : ''}"${o.act ? ` data-act="${esc(o.act)}"` : ''}${o.data !== undefined ? ` data-data="${esc(o.data)}"` : ''}${o.id ? ` data-id="${esc(o.id)}"` : ''}${o.off ? ` disabled aria-disabled="true" title="${esc(o.off)}"` : ''}${o.extra ?? ''}>${o.icon ?? ''}${o.icon ? ' ' : ''}${esc(label)}</button>`;

// ---------------------------------------------------------------------------------------------------------------------- the tracker column

export interface PoQueueState {
  view?: TrackerView;
  /** The selected row's id (the one selection the tracker and the focus panel share). */
  selected?: string;
  /** The command box's text: it narrows the rows by key, title and detail. */
  query: string;
  collapsed: Readonly<Record<TrackerGroup, boolean>>;
  /** How many Watching rows are drawn (the rest: "N more"). */
  watchShown: number;
  /** Unread notifications per ticket key (upper-case). */
  unread: Readonly<Record<string, number>>;
  fresh: FreshnessView;
  now: number;
  /** The tracker could not be read: one plain line, the old rows stay. */
  error?: string;
  /** Batches whose rows show every ticket (the person pressed "N more"). */
  kidsAll?: ReadonlySet<string>;
  /** The ITSM section, already drawn with the shipped row and group (cockpit/render.ts `renderItsmSection`); it comes first, above Needs you. */
  itsmHtml?: string;
  /** How many Needs you rows Leave all would quiet (the group header offers it). */
  leavable?: number;
}

export const WATCH_PAGE = 6;

const matches = (i: TrackerItem, q: string): boolean => !q || `${i.key} ${i.title} ${i.detail} ${i.project} ${i.pill}`.toLowerCase().includes(q);

export function renderPoRow(i: TrackerItem, selected: boolean, unread: number): string {
  const full = `${i.key} · ${i.title} · ${i.detail} · ${i.pill}`;
  return [
    `<div class="row ${toneClass(i.tone)}${selected ? ' sel' : ''}${unread > 0 ? ' un' : ''}" role="option" tabindex="0" aria-selected="${selected}" data-act="select" data-id="${esc(i.id)}" title="${esc(full)}">`,
    '<i class="dot" aria-hidden="true"></i>',
    `<span class="rb"><span class="rk"><span class="proj">${esc(badgeOf(i.project))}</span><span class="k mono">${esc(i.key)}</span><span class="m">${esc(i.detail)}</span></span><span class="t">${esc(i.title)}</span></span>`,
    `<span class="p">${unread > 1 ? `<span class="ub" title="${unread} unread notifications">${unread}</span>` : ''}<span class="pill">${esc(i.pill)}</span></span>`,
    '</div>',
  ].join('');
}

/** How many of a batch's tickets its tracker row shows before "N more". */
export const KIDS_SHOWN = 5;

/** The state word of a batch ticket's row: Ready, Gap, Created, Refused, Merged, Dropped (the first words of its detail). */
const kidState = (i: TrackerItem): string => (/^Created/.test(i.detail) ? 'Created' : /refused/i.test(i.detail) ? 'Refused' : (i.detail.split(',')[0] ?? ''));

/** One ticket of a batch under the batch's own Running row: its number, its state and its title. Selecting it follows that ticket on its own. */
export function renderPoKid(i: TrackerItem, selected: boolean): string {
  return [
    `<div class="row kid ${toneClass(i.tone)}${selected ? ' sel' : ''}" role="option" tabindex="0" aria-selected="${selected}" data-act="select" data-id="${esc(i.id)}" title="${esc(`${i.key} · ${i.title} · ${i.detail}`)}">`,
    '<i class="dot" aria-hidden="true"></i>',
    `<span class="rb"><span class="rk"><span class="k mono">${esc(i.key)}</span><span class="m">${esc(kidState(i))}</span></span><span class="t">${esc(i.title)}</span></span>`,
    '</div>',
  ].join('');
}

/** The freshness line, as Dev's `.fresh`: the first thing in the column; a click refreshes now (PoRefresher.refresh). */
export function renderPoFresh(f: FreshnessView, now: number, what = 'Tickets'): string {
  const min = f.at === undefined ? undefined : Math.floor(Math.max(0, now - f.at) / 60_000);
  const ago = min === undefined ? '' : `${what} ${min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`}`;
  const text = /^Updated/.test(f.text) ? 'Updated' : f.text;
  return `<button type="button" class="fresh ${f.tone}" data-act="refresh"${f.busy ? ' disabled aria-busy="true"' : ''} data-at="${f.at ?? ''}" data-stale="${f.stale}" data-ago-label="${esc(what)} " aria-label="Refresh now" title="Refresh now. Automatic: every 1 min while focused, every 30 min otherwise"><i class="dot" aria-hidden="true"></i><span class="ft2" data-fresh-text>${esc(text)}</span><span class="mono ago" data-ago>${esc(ago)}</span>${ICON_REFRESH}</button>`;
}

function renderPoGroup(g: TrackerGroup, items: TrackerItem[], total: number, s: PoQueueState): string {
  const collapsible = g === 'watching';
  const collapsed = collapsible && s.collapsed[g];
  const head = collapsible
    ? `<div class="grp watching" role="button" tabindex="0" aria-expanded="${!collapsed}" data-act="po-group" data-data="${g}" title="${collapsed ? 'Show' : 'Hide'} the Watching rows"><h3>${esc(TRACKER_GROUP_LABEL[g])}</h3><span class="n u-row">${total} ${collapsed ? ICON_CHEV : ICON_CHEV_DOWN}</span></div>`
    : g === 'needs-you' && (s.leavable ?? 0) > 0
      ? `<div class="grp ${g}"><h3>${esc(TRACKER_GROUP_LABEL[g])}</h3><span class="grpend"><button type="button" class="grpact" data-act="po-leave-all" data-data="" title="Leave every one of them as it is: only something new brings one back">Leave all ${s.leavable}</button><span class="n">${total}</span></span></div>`
      : `<div class="grp ${g}"><h3>${esc(TRACKER_GROUP_LABEL[g])}</h3><span class="n">${total}</span></div>`;
  const shown = collapsed ? [] : g === 'watching' ? items.slice(0, s.watchShown) : items;
  const rest = collapsed ? 0 : items.length - shown.length;
  const rows = shown
    .map((i) => {
      const row = renderPoRow(i, i.id === s.selected, s.unread[i.key.toUpperCase()] ?? 0);
      const kids = i.children ?? [];
      if (kids.length === 0) return row;
      // a batch: one row, expanded into its tickets (state per row), "N more" for the rest
      const all = s.kidsAll?.has(i.key) === true || kids.length <= KIDS_SHOWN + 1;
      const showKids = all ? kids : kids.slice(0, KIDS_SHOWN);
      const hidden = kids.length - showKids.length;
      return `${row}<div class="kids">${showKids.map((k) => renderPoKid(k, k.id === s.selected)).join('')}${hidden > 0 ? `<button type="button" class="more kidmore" data-act="po-kids" data-data="${esc(i.key)}">${hidden} more</button>` : ''}</div>`;
    })
    .join('');
  const more = rest > 0 ? `<button type="button" class="more" data-act="po-more">${rest} more</button>` : '';
  return `<section class="qgrp">${head}<div role="listbox" aria-label="${esc(TRACKER_GROUP_LABEL[g])}">${rows}${more}</div></section>`;
}

/** The left column: the freshness line, then Needs you, Running, Watching (collapsible, with its count). */
export function renderPoQueue(s: PoQueueState): string {
  const q = s.query.trim().toLowerCase();
  const v = s.view;
  const by: Record<TrackerGroup, TrackerItem[]> = { 'needs-you': v?.needsYou ?? [], running: v?.running ?? [], watching: v?.watching ?? [] };
  const sections = (s.itsmHtml ?? '') + TRACKER_GROUPS.map((g) => {
    const items = by[g].filter((i) => matches(i, q));
    if (items.length === 0 && (g !== 'watching' || q)) return '';
    return renderPoGroup(g, items, q ? items.length : g === 'needs-you' ? (v?.needYouCount ?? items.length) : g === 'watching' ? (v?.watchingCount ?? items.length) : items.length, s);
  }).join('');
  const empty = !v
    ? '<p class="empty">Reading your tickets.</p>'
    : v.needsSetup
      ? '<p class="empty">Pick your projects in Settings (jobs.po.projects) and J.O.B.S will follow them here.</p>'
      : sections === ''
        ? `<p class="empty">${q ? 'Nothing matches.' : 'Nothing needs you and nothing is running.'}</p>`
        : '';
  return [
    `<button type="button" class="act ghost narrow-only" data-act="po-overview" title="Every project at a glance">Overview</button>`,
    renderPoFresh(s.fresh, s.now),
    s.fresh.note ? `<p class="fnote" role="status">${esc(s.fresh.note)}</p>` : '',
    s.error ? `<p class="fnote fail" role="status">${esc(s.error)}</p>` : '',
    `<div class="list">${sections}${empty}</div>`,
  ].join('');
}

// ---------------------------------------------------------------------------------------------------------------------- the Overview

export interface PoOverviewState {
  projects: readonly OverviewProject[];
  /** The tracker's Needs you count, for the heading. */
  needYou: number;
  filter: string;
  sort: OverviewSort;
  /** How many projects are configured (the heading), whether or not their counts are read yet. */
  configured?: number;
  /** A plain line from the last thing the person did ("Commented on BILL-14."). */
  notice?: string;
  /** Counts are being read. */
  loading?: boolean;
  /** `jobs.po.projects` is empty. */
  needsSetup?: boolean;
  error?: string;
}

export function sortProjects(list: readonly OverviewProject[], sort: OverviewSort): OverviewProject[] {
  return [...list].sort((a, b) => (sort === 'needs' ? b.needYou - a.needYou || a.key.localeCompare(b.key) : a.key.localeCompare(b.key)));
}

function renderProjectCard(p: OverviewProject): string {
  const c = p.counts;
  const tiles: [string, number, string][] = [
    ['Backlog', c.backlog, ''],
    ['Ready', c.ready, ' tone-green'],
    ['In progress', c.inProgress, ' tone-blue'],
    ['In review', c.inReview, ''],
    ['Done', c.done, ''],
  ];
  return [
    `<section class="card" data-proj="${esc(p.key)}" data-name="${esc(`${p.key} ${p.name ?? ''}`.toLowerCase())}">`,
    `<div class="u-row"><span class="proj lg">${esc(badgeOf(p.key))}</span><div class="u-grow"><b>${esc(p.key)}</b>${p.name ? ` <span class="muted small">${esc(p.name)}</span>` : ''}</div><span class="pill ${p.needYou > 0 ? 'tone-yellow' : 'tone-grey'}">${p.needYou} need you</span></div>`,
    `<div class="u-g5">${tiles.map(([label, n, tone]) => `<div class="tile${tone}"><span class="num">${n}</span><span class="lbl">${label}</span></div>`).join('')}</div>`,
    `<div class="u-row">${btn('Create issue', { cls: 'quiet', icon: ICON_PLUS, act: 'po-new', data: p.key })}<span class="u-grow"></span>${btn('Open board', { icon: ICON_BOARD, act: 'po-board', data: 'open-project', id: p.key })}</div>`,
    '</section>',
  ].join('');
}

/** The Sort dropdown: the chip opens a menu (the page script opens and closes it, nothing is sent), an option sends `po-sort` with its value. */
function renderSortPick(sort: OverviewSort): string {
  const opts = (Object.keys(SORT_LABEL) as OverviewSort[])
    .map((k) => `<button type="button" class="mi${k === sort ? ' on' : ''}" role="menuitemradio" aria-checked="${k === sort}" data-act="po-sort" data-data="${k}">${esc(SORT_LABEL[k])}${k === sort ? `<span class="ck">${ICON_TICK}</span>` : ''}</button>`)
    .join('');
  return `<span class="u-rel sortpick"><button type="button" class="fchip" data-act="po-sort-open" aria-haspopup="menu" aria-expanded="false" aria-label="Sort projects" title="Sort the projects: needs you first, or by key">Sort: ${esc(SORT_LABEL[sort])} ${ICON_CHEV_DOWN}</button><div class="menu sortmenu" role="menu" aria-label="Sort projects" hidden>${opts}</div></span>`;
}

/** The home of the right column while nothing is selected: every configured project at a glance. */
export function renderPoOverview(s: PoOverviewState): string {
  const f = s.filter.trim().toLowerCase();
  const list = sortProjects(s.projects, s.sort).filter((p) => !f || `${p.key} ${p.name ?? ''}`.toLowerCase().includes(f));
  // With no projects set the two buttons still work: the click asks which Jira projects PO mode follows first (a disabled button said nothing).
  const noProjects = s.needsSetup || (s.configured ?? s.projects.length) === 0;
  const ask = noProjects ? ` title="No PO projects yet: J.O.B.S asks which Jira projects to follow first"` : '';
  const head = [
    '<div class="u-row ovh">',
    `<button type="button" class="act ghost narrow-only" data-act="po-tracker" title="Back to the tracker">${ICON_BACK} Tracker</button>`,
    '<h2 class="ft">Overview</h2>',
    `<span class="muted ovm">${s.configured ?? s.projects.length} project${(s.configured ?? s.projects.length) === 1 ? '' : 's'} · ${s.needYou} need you</span>`,
    '<span class="u-grow"></span>',
    `<input class="pg-inp" id="po-filter" placeholder="Filter projects" aria-label="Filter projects" value="${esc(s.filter)}" autocomplete="off" spellcheck="false">`,
    renderSortPick(s.sort),
    btn('New batch', { icon: ICON_PLUS, act: 'po-new-batch', extra: ask }),
    btn('New ticket', { cls: 'primary', icon: ICON_PLUS, act: 'po-new', extra: ask }),
    '</div>',
  ].join('');
  const body = s.needsSetup
    ? '<p class="empty">Pick your projects in Settings (jobs.po.projects). The Overview shows each one once you have.</p>'
    : list.length === 0
      ? `<p class="empty">${(s.configured ?? s.projects.length) === 0 || s.projects.length === 0 ? (s.loading ? 'Reading your projects.' : 'No project counts yet. Press Refresh.') : 'No project matches.'}</p>`
      : `<div class="u-g2">${list.map(renderProjectCard).join('')}</div>`;
  return `<div class="focus" data-view="overview">${head}${s.notice ? `<p class="msg" role="status">${esc(s.notice)}</p>` : ''}${s.error ? `<p class="caution tone-yellow" role="status">${esc(s.error)}</p>` : ''}${body}</div>`;
}

// ---------------------------------------------------------------------------------------------------------------------- the focus panel

const KIND_LABEL: Readonly<Record<TrackerKind, string>> = {
  pending: 'Pending',
  blocked: 'Blocked',
  'developer-question': 'Developer question',
  changed: 'Changed by someone',
  'priority-changed': 'Priority changed',
  comment: 'Comment',
  flag: 'Flag from research',
  gap: 'Gap in the draft',
  decision: 'Decision',
  'draft-ready': 'Draft ready for your check',
  'needs-refinement': 'Needs refinement',
  refined: 'Refined by the developers',
  queued: 'Queued for Jira',
  'refused-create': 'Jira refused the create',
  stale: 'Going stale',
  'moved-back': 'Moved back',
  incomplete: 'Unfinished ticket',
  researching: 'Researching before answering',
  drafting: 'Drafting',
  'creating-ticket': 'Creating a ticket',
  'creating-batch': 'Creating a batch',
  adhoc: 'Ad-hoc PO work',
  'needs-input': 'Needs your answer',
  watching: 'Watching',
};

/** The impact line when the detail has none: what leaving it means, in plain words. */
const IMPACT: Readonly<Record<TrackerKind, string>> = {
  pending: 'The ticket is waiting on you before it can move on.',
  blocked: 'Nothing moves on this ticket until what blocks it is cleared.',
  'developer-question': 'A developer is waiting for your answer before they can go on.',
  changed: 'Someone else changed this ticket. Until you approve or disapprove, the text you validated is not the text it carries.',
  'priority-changed': 'Someone changed the priority. Confirm it, or answer them.',
  comment: 'There is something new on this ticket that expects an answer or a thumbs up.',
  flag: 'Research found something that does not fit together. It needs your eye before the ticket goes on.',
  gap: 'The draft cannot be completed until you answer this question.',
  decision: 'This is waiting for your decision.',
  'draft-ready': 'The draft is ready. Check it, then create it in Jira.',
  'needs-refinement': 'The ticket has not been refined yet.',
  queued: 'It waits its turn: a mass Jira action sends one ticket every few seconds, so Jira never rate-limits. Nothing to do.',
  refined: 'The developers posted their technical refinement. Read it; Mark as Ready moves it to the board\'s Ready column, or a developer picks it up.',
  'refused-create': 'Jira did not take the ticket. Nothing was written. Read the reason, then try again.',
  stale: 'Nobody has touched this refinement ticket for a while.',
  'moved-back': 'Someone moved this story backwards. Decide what it needs now: answer them, flag it for the developers, move it to the right stage, or clear the blocker.',
  incomplete: 'This ticket was made outside J.O.B.S and is not ready to be developed as it stands. Finish it, or send it to the developers to refine.',
  researching: 'Until this finishes, the question below is unanswered.',
  drafting: 'An agent is writing a draft. It stays local until you create it.',
  'creating-ticket': 'The ticket is being written. Nothing reaches Jira until you create it.',
  'creating-batch': 'The tickets are being written. Nothing reaches Jira until you create them.',
  'needs-input': 'An agent working on this asked you something and waits for your answer.',
  adhoc: 'Ad-hoc PO work in progress.',
  watching: 'A backlog ticket on your boards. Nothing is asked of you.',
};

const REPLY_KINDS: ReadonlySet<TrackerKind> = new Set(['comment', 'developer-question', 'pending', 'blocked', 'flag', 'stale', 'needs-refinement', 'priority-changed', 'moved-back']);

const LATER_OPTION: Readonly<Record<string, string>> = { createAll: LATER.batch, createSelected: LATER.batch, createDraft: LATER.batch, answerNow: LATER.research, stop: LATER.research };

/** The live research line of the header. The places are NOT listed here: they are the Research chip of the Progress tab (progressView.ts). */
export function renderResearch(r: ResearchRun): string {
  return busyLine(`Looking for: ${r.looking} · ${r.where}`);
}

const SEVERITY_WORD: Readonly<Record<FindingCard['severity'], string>> = { blocker: 'Blocker', 'should-fix': 'Should fix', note: 'Note' };
const SEVERITY_TONE: Readonly<Record<FindingCard['severity'], string>> = { blocker: 'tone-red', 'should-fix': 'tone-yellow', note: '' };

/** The findings of a finished (or partial) run: plain words first, the technical citations under them. Nothing here was shown without a verified citation. */
export function renderFindings(list: readonly FindingCard[], dropped: string | undefined): string {
  if (list.length === 0) return `<p class="note2">Nothing was found that needs your attention. Nothing found is a real answer.${dropped ? ` ${esc(dropped)}` : ''}</p>`;
  return [
    `<p class="lbl">What the agent found (${list.length})</p>`,
    '<ul class="rows finds">',
    ...list.map(
      (f) =>
        `<li class="find"><span class="rt"><span class="pill ${SEVERITY_TONE[f.severity]}">${esc(SEVERITY_WORD[f.severity])}</span> <span class="chip">${esc(f.kind)}</span>${f.confidence === 'inconclusive' ? ' <span class="chip tone-yellow">Not settled</span>' : ''}<b class="ft2"> ${esc(f.title)}</b><br>${esc(f.meaning)}${f.fix ? `<br><span class="muted small">Suggested: ${esc(f.fix)}</span>` : ''}${f.evidence.map((e) => `<br><span class="mono muted small">${esc(e)}</span>`).join('')}${findingActions(f)}</span></li>`,
    ),
    '</ul>',
    dropped ? `<p class="note2">${esc(dropped)}</p>` : '',
  ].join('');
}

export function renderSources(s: NonNullable<ResearchRun['sources']>): string {
  return `<details class="tgroup srcs"><summary>${SUMMARY_CHEV}<span class="gt">Sources read (${s.count})</span> <span class="muted">${esc(s.line)}</span></summary><ul class="rows">${s.items.map((i) => `<li><span class="rt mono small">${esc(i)}</span></li>`).join('')}</ul></details>`;
}

function renderBar(stage: number): string {
  return `<ol class="bar" aria-label="Lifecycle">${LIFECYCLE_STAGES.map((l, n) => `<li class="stage ${n < stage ? 'done' : n === stage ? 'current' : ''}"><i aria-hidden="true"></i><span>${esc(l)}</span></li>`).join('')}</ol>`;
}

/**
 * The ticket's header. the creation page's header: Back and the ticket's place on its first line, the
 * kicker, the title with its type chip, the chips, the lifecycle steps; Open in chat / Open in Jira top right.
 */
function renderHeader(item: TrackerItem, d: PoDetail | undefined, estimate?: PoFocusState['estimate'], options: readonly PoOption[] = [], crumb = ''): string {
  const project = d?.project ?? item.project;
  const place = `${project}${d?.projectName ? ` · ${d.projectName}` : ''}`;
  const chips = [
    `<span class="pill ${toneClass(item.tone)}">${esc(item.pill)}</span>`,
    d?.status ? `<span class="pill${d.statusTone ? ` ${toneClass(d.statusTone)}` : ''}">${esc(d.status)}</span>` : '',
    d?.epic ? `<span class="chip">Epic · ${esc(d.epic)}</span>` : '',
    ...(d?.labels ?? []).map(tagChip),
    ...(d?.components ?? []).map(tagChip),
    d?.person ? `<span class="chip">${esc(d.personRole ?? 'Reporter')} · ${esc(d.person)}</span>` : '',
  ].join('');
  return [
    '<section class="card fcard">',
    crumb,
    `<div class="fhead"><div class="fhl"><p class="fk"><span class="proj lg">${esc(badgeOf(project))}</span><span class="mono key">${esc(item.key)}</span><span class="lbl">${esc(place)}</span></p><div class="ftrow"><h2 class="ft">${esc(d?.title ?? item.title)}</h2>${typeChip(d?.issueType)}</div></div><div class="fbtns">${optionButtons(options, item, false).ghosts}${d && hasJiraKey({ key: item.key }) ? btn('Edit', { act: 'po-edit', id: item.id, cls: 'ghost', extra: ' title="Opens this ticket in the Create page, filled with what it says now: tweak it, suggest again, research again. Create then updates this ticket (it is refused if someone changed it in Jira meanwhile)."' }) : ''}</div></div>`,
    estimate && d?.readiness && d.readiness.research !== 'running' ? `<p class="startnote est tone-${esc(estimate.tone)}" role="status" title="${esc(estimate.title)}">${esc(estimate.text)}</p>` : '',
    `<div class="u-row u-wrap">${chips}</div>`,
    d ? renderBar(d.stage) : '',
    d?.research ? renderResearch(d.research) : '',
    '</section>',
  ].join('');
}

const OPTION_TONE: Readonly<Partial<Record<string, string>>> = {
  keepChange: 'green',
  revertChange: 'red',
  createDraft: 'green',
  createAll: 'green',
  createSelected: 'green',
  moveTo: 'green',
  runResearch: 'blue',
  answerNow: 'blue',
  openBlocker: 'blue',
  stop: 'red',
  tagRefineByDevs: 'yellow',
  leaveIt: 'grey',
};

const ICO = (d: string): string => `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
/** Each decision-card button says what it does at a glance. */
const OPTION_ICON: Readonly<Partial<Record<string, string>>> = {
  runResearch: ICO('<circle cx="7" cy="7" r="4"/><path d="M10 10l3.5 3.5"/>'),
  answerNow: ICO('<path d="M3 8h8M8 4.5 11.5 8 8 11.5"/>'),
  stop: ICO('<rect x="4" y="4" width="8" height="8" rx="1.5"/>'),
  tagRefineByDevs: ICO('<path d="M2.5 8.5V3h5.5l5.5 5.5-5 5z"/><circle cx="5.5" cy="5.5" r=".8"/>'),
  leaveIt: ICO('<path d="M3 8.5 6.5 12 13 4.5"/>'),
  keepChange: ICO('<path d="M3 8.5 6.5 12 13 4.5"/>'),
  revertChange: ICO('<path d="M5.5 4 2.5 7l3 3"/><path d="M3 7h6.5a3.5 3.5 0 0 1 0 7H8"/>'),
  moveTo: ICO('<path d="M3 8h9M9 5l3 3-3 3"/>'),
  createDraft: ICO('<path d="M8 3v10M3 8h10"/>'),
  openInChat: ICO('<path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z"/>'),
  openInJira: ICO('<path d="M6.5 3H3v10h10V9.5M9 3h4v4M13 3 7.5 8.5"/>'),
};

function optionButtons(options: readonly PoOption[], item: TrackerItem, withReplyBlock: boolean): { resolutions: string; ghosts: string } {
  const chosen: string[] = [];
  const ghosts: string[] = [];
  let first = true;
  for (const o of options) {
    if (o.id === 'openInChat' || o.id === 'openInJira') {
      // Dev's header buttons: the first one plain (filled), the rest ghost, words only
      ghosts.push(btn(o.label, { act: 'po-option', data: o.id, id: item.id, ...(ghosts.length ? { cls: 'ghost' } : {}) }));
      continue;
    }
    if (withReplyBlock && (o.id === 'quickReply' || o.id === 'acknowledge-up' || o.id === 'acknowledge-down')) continue;
    const off = o.builtIn || o.id.startsWith('create') ? (LATER_OPTION[o.id] ?? LATER.batch) : o.multi ? LATER.batch : undefined;
    // Resolutions: the first one is filled (primary), the rest plain; Approve and Disapprove keep Dev's state colours (a tone, not a size).
    // Every resolution in its own colour (Dev's state tones: green moves on, blue looks, yellow hands to the developers, red undoes, grey sets aside); the first one filled
    const hue = OPTION_TONE[o.id] ?? (o.choice?.id === 'keep' ? 'green' : o.choice?.id === 'revert' ? 'red' : 'blue');
    const tone = ` toned tone-${hue}${first && o.id !== 'leaveIt' ? ' primary' : ''}`;
    chosen.push(btn(o.label, { act: 'po-option', data: o.id, id: item.id, cls: `${tone.trim()} oa`, ...(OPTION_ICON[o.id] ? { icon: OPTION_ICON[o.id] } : {}), ...(off ? { off } : {}) }));
    if (o.id !== 'leaveIt') first = false;
  }
  return { resolutions: chosen.join(''), ghosts: ghosts.join('') };
}

/**
 */
export function renderPoChoice(item: TrackerItem, d: PoDetail | undefined, options: readonly PoOption[], draft: string | undefined): string {
  const rows: { value: string; label: string; data: string; text?: string; does?: string; rec?: boolean; off?: string; tone?: string }[] = [];
  const replying = REPLY_KINDS.has(item.kind) && options.some((o) => o.id === 'quickReply');
  if (replying) {
    const drafted = (draft ?? d?.question?.draft ?? '').trim();
    if (drafted) rows.push({ value: 'reply:draft', label: 'Post the drafted answer', data: 'quickReply', text: drafted, does: drafted, rec: true });
    for (const [n, sug] of (d?.question?.suggestions ?? []).entries()) rows.push({ value: `reply:${n}`, label: `Reply: ${sug}`, data: 'quickReply', text: sug, does: 'Posted as your reply on the ticket' });
    for (const o of options.filter((x) => x.id === 'acknowledge-up' || x.id === 'acknowledge-down')) rows.push({ value: o.id, label: o.label, data: o.id, does: 'Recorded in J.O.B.S; no comment is posted' });
  }
  for (const o of options) {
    if (o.id === 'openInChat' || o.id === 'openInJira' || o.id === 'quickReply' || o.id === 'acknowledge-up' || o.id === 'acknowledge-down') continue;
    const off = o.builtIn || o.id.startsWith('create') ? (LATER_OPTION[o.id] ?? LATER.batch) : o.multi ? LATER.batch : undefined;
    const hue = OPTION_TONE[o.id] ?? (o.choice?.id === 'keep' ? 'green' : o.choice?.id === 'revert' ? 'red' : 'blue');
    rows.push({ value: o.id, label: o.label, data: o.id, tone: hue, ...(off ? { off } : {}) });
  }
  if (!rows.length) return '';
  if (!rows.some((r) => r.rec)) {
    const first = rows.find((r) => !r.off && r.value !== 'leaveIt');
    if (first) first.rec = true;
  }
  const name = `po-choice-${esc(item.id)}`;
  const opt = (r: (typeof rows)[number]): string =>
    [
      `<label class="dopt${r.rec ? ' lead' : ''}${r.off ? ' off' : ''}${r.tone ? ` tone-${r.tone}` : ''}"${r.off ? ` title="${esc(r.off)}"` : ''}>`,
      `<input type="radio" name="${name}" class="dpick" value="${esc(r.value)}" data-opt-act="po-option" data-opt-data="${esc(r.data)}" data-opt-id="${esc(item.id)}"${r.text !== undefined ? ` data-opt-text="${esc(r.text)}"` : ''} data-label="${esc(r.label)}"${r.rec ? ' data-rec="1" checked' : ''}${r.off ? ' disabled' : ''}>`,
      `<span class="ol">${esc(r.label)}</span>`,
      r.rec ? '<span class="chip">Recommended</span>' : '',
      r.does ? `<span class="onote">${esc(r.does)}</span>` : '',
      '</label>',
    ].join('');
  return [
    `<fieldset class="dchoice" data-select="one" data-item="${esc(item.id)}" data-q="${esc(d?.question?.text ?? item.decision?.text ?? item.title)}">${rows.map(opt).join('')}</fieldset>`,
    replying ? '<label class="u-row note2"><input type="checkbox" class="dflag" id="po-record" aria-label="Also record as a decision"> Also record as a decision</label>' : '',
    '<p class="row-actions"><button type="button" class="act primary" data-act="choice-apply">Apply</button></p>',
  ].join('');
}

const hint = (text: string): string => `<p class="note2">${esc(text)}</p>`;
const hintAfter = (text: string): string => `<p class="note2">${ICON_BACK} ${esc(text)}</p>`;

function renderDecisionCard(item: TrackerItem, d: PoDetail | undefined, options: readonly PoOption[], draft: string | undefined, now: number, researchWhy?: string): string {
  const group = item.group === 'running' ? 'Running' : item.group === 'needs-you' ? 'Needs you' : 'Watching';
  const replying = REPLY_KINDS.has(item.kind);
  const headline = d?.change?.headline ?? d?.question?.text ?? (item.decision?.text || item.title);
  const asker = d?.research?.asker;
  const title = item.kind === 'researching' ? `Researching an answer${asker ? ` for ${asker}` : ''}` : headline;
  // One choice for the replies and the resolutions (the quick-reply box and its buttons are gone: own words go through the chat)
  const choice = renderPoChoice(item, d, options, draft);
  const change = item.kind === 'changed' && d?.change ? renderChangeFound(d.change) : '';
  const moved = item.movedBack ? renderMovedBack(item.movedBack, now, researchWhy) : '';
  const missing = item.kind === 'incomplete' && item.missing?.length ? `<span class="lbl">What is missing</span><ul class="rows" data-missing>${item.missing.map((m, n) => `<li><span class="tm mono">${n + 1}</span><span class="rt">${esc(m.charAt(0).toUpperCase() + m.slice(1))}</span></li>`).join('')}</ul>` : '';
  const foot: string[] = [];
  if (replying) foot.push(hint('To answer in your own words, or to research before answering, open it in chat.'), hintAfter('After you apply: Done · back to Overview.'));
  else if (item.kind === 'changed') foot.push(hint('Approve keeps the change as written. Disapprove writes the earlier text back, after your click. Open in chat: when the change needs more context than this card gives.'), hintAfter('After Approve or Disapprove: Done · back to Overview.'));
  else if (item.kind === 'researching' || item.kind === 'drafting') foot.push(hint('Answer now drafts from what is found so far. Stop ends the run and keeps the findings.'), hintAfter('You can leave: it keeps working.'));
  else if (item.kind === 'incomplete') foot.push(hint('Only you write What and Why. Run research to see what the code and the docs say, tag Refine by Devs to send it to the developers, or open it in chat or Jira to finish it.'), hintAfter('It leaves this list by itself once the ticket is complete.'));
  else if (item.decision) foot.push(hintAfter('After you answer: Done · back to Overview.'));
  return [
    `<section class="decision ${toneClass(item.tone)}" data-kind="${esc(item.kind)}">`,
    `<p class="dl"><i class="dot ${toneClass(item.tone)}" aria-hidden="true"></i><span class="lbl tl">${esc(group)} · ${esc(KIND_LABEL[item.kind])}</span></p>`,
    `<p class="dq">${esc(title)}</p>`,
    change ? '' : '<span class="lbl">What this means</span>',
    change ? '' : `<p class="note">${esc(d?.impact ?? IMPACT[item.kind])}</p>`,
    // An unfinished ticket's waiting line is the tracker row's cut first "missing" item; the full list follows, so the card skips it.
    change || missing ? '' : `<p class="note2">${esc(waitingLine(item, d))}</p>`,
    change,
    moved,
    missing,
    item.kind === 'researching' && d?.research?.question ? `<p class="note">${esc(d.research.question)}</p>` : '',
    // Open in chat / Open in Jira live in the ticket's header (top right): the card keeps what settles the item
    choice,
    ...foot,
    '</section>',
  ].join('');
}

/** A story that moved backwards: everything needed to act in one look: who moved it, from -> to, when, and the reason nearest the move ("No reason given" when there is none). */
export function renderMovedBack(m: NonNullable<TrackerItem['movedBack']>, now: number, researchWhy?: string): string {
  const reason = m.reason ? `${m.reason.kind === 'comment' ? `${m.reason.by ?? 'Someone'} wrote: “${m.reason.text}”` : m.reason.kind === 'flag' ? `${m.reason.text}${m.reason.by ? ` by ${m.reason.by}` : ''}` : m.reason.text}` : 'No reason given';
  const rows: [string, string][] = [
    ['Who', m.by],
    ['Moved', m.kind === 'sprint' ? `Out of ${m.from}, back to the backlog` : m.kind === 'reopened' ? `Reopened: ${m.from} to ${m.to}` : `${m.from} to ${m.to}`],
    ['When', `${agoLabel(m.at, now)} ago`],
    ['Why', m.reason || !researchWhy ? reason : researchWhy],
  ];
  return [
    '<span class="lbl">What happened</span>',
    `<ul class="rows" data-moved-back>${rows.map(([k, v]) => `<li><span class="tm mono">${esc(k)}</span><span class="rt">${esc(v)}</span></li>`).join('')}</ul>`,
    m.blocked ? `<p class="caution tone-red" role="status">${m.blockerKey ? `It is blocked by ${esc(m.blockerKey)}.` : 'It is flagged or marked blocked.'}</p>` : '',
  ].join('');
}

const waitingLine = (item: TrackerItem, d: PoDetail | undefined): string => d?.question?.waiting ?? item.detail;

/** The "Intent" row of a change waits for the research engine (S5): only then can anything say what a change does to What and Why. Until then it is not drawn, whoever supplies it. */
export const INTENT_ROW_READY = true;

function renderChangeFound(c: ChangeView): string {
  return [
    '<span class="lbl">What the agent found</span>',
    `<ul class="rows">${c.found.filter((f) => INTENT_ROW_READY || f.label !== 'Intent').map((f) => `<li><span class="tm mono">${esc(f.label)}</span><span class="rt">${esc(f.text)}</span></li>`).join('')}</ul>`,
    `<p class="note2">Changed ${esc(c.ago)} ago and not seen yet.</p>`,
  ].join('');
}

function renderOnlyActions(item: TrackerItem, options: readonly PoOption[]): string {
  // Nothing but Open in chat / Open in Jira (in the header now): no card of its own. what is left is a choice, then Apply.
  const choice = renderPoChoice(item, undefined, options, undefined);
  return choice ? `<section class="card">${choice}</section>` : '';
}

// ---- the tabs

const count = (n: number): string => ` <span class="muted">${n}</span>`;

function tabCount(id: PoTab, d: PoDetail, step?: string): string {
  switch (id) {
    case 'progress': {
      const c = poProgressOf(d, step)?.steps.find((x) => x.selected)?.count;
      return c ? ` <span class="muted">${esc(c)}</span>` : '';
    }
    case 'what':
      return d.change ? ' <span class="muted">1 change</span>' : '';
    case 'edge':
      return count(d.edge.length);
    case 'accs':
      return count(d.accs.length);
    case 'activity':
      return count(d.activity.length);
    case 'decisions':
      return count(d.decisions.length);
    case 'evidence':
      return d.research?.running ? ` <span class="muted">${d.evidence.length} so far</span>` : count(d.evidence.length);
    default:
      return '';
  }
}

function intentRow(d: PoDetail): string {
  if (!d.intent) return '';
  return [
    `<div class="u-row">${d.intent.improved ? '<span class="chip tone-blue">Agent improved your text</span>' : ''}<span class="chip tone-green">You validated it · ${esc(d.intent.when)}</span></div>`,
  ].join('');
}

function intentFacts(d: PoDetail): string {
  if (!d.intent) return '';
  return `<ul class="rows"><li><span class="tm mono">Who</span><span class="rt">${esc(d.intent.who)}</span></li><li><span class="tm mono">When</span><span class="rt">${esc(d.intent.when)}</span></li><li><span class="tm mono">Source</span><span class="rt"><span class="chip">${esc(d.intent.source)}</span></span></li></ul><p class="note2">What and Why are the intent. A person validates them, always; every other section is checked against them.</p>`;
}

/** A ticket's text as it reads in Jira (headings, lists, bold, code, tables), never raw "## Goal". Escaped before any tag is added (cockpit/markdown.ts). */
export function ticketText(text: string): string {
  return `<div class="note md ticket-text">${renderTicketText(text)}</div>`;
}

/** One row style for Activity, Decisions and Evidence: time · who · text · kind chip, one type scale. */
const logLine = (o: { when: string; who?: string; text: string; kinds: readonly string[] }): string =>
  `<span class="tm mono">${esc(o.when)}</span>${o.who ? `<span class="lw">${esc(o.who)}</span>` : ''}<span class="rt">${esc(o.text)}</span>${o.kinds.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}`;

/** One Activity line. A change opens on what it did (Previous / Current, or the lines taken out and put in); a long comment opens on its whole text. */
function activityRow(r: PoDetail['activity'][number]): string {
  const line = logLine({ when: r.when, who: r.who, text: r.text, kinds: r.tags });
  const cls = ` class="lrow${r.tone ? ` ${toneClass(r.tone)}` : ''}"`;
  // An opened row stays open across a redraw (the page keeps `details.adiff` by its key)
  const key = ` data-key="po-adiff-${esc(`${r.when}|${r.who}|${r.text}`.slice(0, 80))}"`;
  if (r.change) return `<li${cls}><details class="adiff"${key}><summary>${SUMMARY_CHEV}${line}</summary>${changeDiff(r.change)}</details></li>`;
  if (r.full) return `<li${cls}><details class="adiff"${key}><summary>${SUMMARY_CHEV}${line}</summary>${ticketText(r.full)}</details></li>`;
  return `<li${cls}>${line}</li>`;
}

/** What a change did: one-line values as Previous and Current; text as a diff (removed in red, added in green, unchanged runs folded). */
export function changeDiff(c: { field: string; before: string; after: string }): string {
  const oneLine = !c.before.includes('\n') && !c.after.includes('\n') && c.before.length < 160 && c.after.length < 160;
  if (oneLine)
    return `<div class="diff"><div class="d tone-red"><span class="dl">Previous</span>${esc(c.before || 'None')}</div><div class="a tone-green"><span class="dl">Current</span>${esc(c.after || 'None')}</div></div>`;
  const lines = lineDiff(c.before, c.after);
  const body = lines
    .map((l) => (l.op === 'gap' ? `<div class="g">⋯ ${l.count} unchanged line${l.count === 1 ? '' : 's'}</div>` : l.op === 'same' ? `<div>  ${esc(l.text)}</div>` : l.op === 'del' ? `<div class="d tone-red">− ${esc(l.text)}</div>` : `<div class="a tone-green">+ ${esc(l.text)}</div>`))
    .join('');
  const del = lines.filter((l) => l.op === 'del').length;
  const add = lines.filter((l) => l.op === 'add').length;
  return `<div class="u-row adiff-h"><span class="lbl">Previous → Current</span><span class="del tone-red">−${del}</span><span class="add tone-green">+${add}</span></div><div class="diff">${body}</div>`;
}

/** The lists a Jira ticket's Classification pickers offer: being read (`loading`), read (`lists`, with what could not be read in `problems`), or failed. */
export interface ClassifyListsView {
  project: string;
  lists?: ProjectLists;
  loading?: boolean;
  error?: string;
}

const ROWS_NOTE = (text: string): string => `<p class="muted small" style="padding: 4px 10px">${esc(text)}</p>`;

/**
 * A Jira ticket's Priority, Epic, Labels and Components are the Create view's
 * dropdowns (po/cockpit/picker.ts), opened on the page under the field. Priority and Epic (with None) are one choice: a click posts `po-classify` with the
 * value; Labels and Components tick several and post on Apply. The value the ticket holds posts nothing; the write still asks its own yes.
 */
function classifyPickers(d: PoDetail, cl: ClassifyListsView | undefined): string {
  const lists = cl?.lists;
  const failed = !lists && cl?.error !== undefined;
  const loading = !lists && !failed;
  const project = cl?.project || d.project;
  const none = '<span class="ph">None</span>';
  const epicKey = d.epic ? d.epic.split(' ')[0]! : '';
  const wait = loading ? '<span class="pload">Loading…</span>' : '';
  const field = (f: 'priority' | 'epic' | 'labels' | 'components', label: string, inner: string, menuHtml: string, oneLine?: string): string =>
    pickField(
      label,
      pickTrigger({ act: 'po-pick', data: 'open', id: f, inner: `${inner}${wait}`, open: false, ...(oneLine !== undefined ? { oneLine } : {}), title: failed ? `The lists of ${project} could not be read` : oneLine || `Change the ${f} of ${d.key}`, extra: failed ? ' disabled aria-disabled="true"' : loading ? ' aria-busy="true"' : '' }),
      failed ? '' : menuHtml,
      '',
      ` data-cpick="${esc(`${d.key}:${f}`)}"`,
    );
  const menuOf = (title: string, rows: string, search: string, multi?: 'labels' | 'components'): string =>
    loading
      ? pickMenu({ title, rows: '<p class="muted small" role="status" style="padding: 4px 10px">Loading…</p>', hidden: true })
      : pickMenu({ title, rows, search, hidden: true, scroll: true, ...(multi ? { multi: true, foot: `<div class="hr"></div><div class="u-row mfoot">${btn('Apply', { act: 'po-pick', data: 'apply', id: multi })}${btn('Cancel', { act: 'po-pick', data: 'close', id: multi, cls: 'ghost' })}</div>` } : {}) });
  const one = (f: 'priority' | 'epic', label: string, o: { id: string; key?: string }): string => pickOption(label, { act: 'po-classify', op: f, id: o.id, ...(o.key ? { key: o.key } : {}), on: o.id === (f === 'priority' ? (d.priority ?? '') : epicKey), now: o.id === (f === 'priority' ? (d.priority ?? '') : epicKey) });
  const many = (f: 'labels' | 'components', name: string): string => pickOption(name, { act: 'po-pick', op: 'tick', id: name, tag: true, box: true, on: d[f].includes(name), now: d[f].includes(name) });
  const prios = [...new Set([...(d.priority && lists && !lists.priorities.includes(d.priority) ? [d.priority] : []), ...(lists?.priorities ?? [])])];
  const epics = [...(epicKey && lists && !lists.epics.some((e) => e.key === epicKey) ? [{ key: epicKey, summary: d.epic!.slice(epicKey.length).trim() }] : []), ...(lists?.epics ?? [])];
  const names = (f: 'labels' | 'components'): string[] => [...new Set([...d[f], ...(lists?.[f] ?? [])])].sort((a, b) => a.localeCompare(b));
  return [
    failed ? `<p class="caution tone-yellow" role="status">${esc(`The lists of ${project} could not be read from Jira, so nothing can be picked here yet: ${cl!.error}`)}</p><div class="u-row">${btn('Read the lists again', { act: 'po-classify', data: 'reload', cls: 'ghost' })}</div>` : '',
    ...(lists?.problems ?? []).map((p) => `<p class="caution tone-yellow" role="status">${esc(p)}</p>`),
    '<div class="u-g4">',
    field('priority', 'Priority', d.priority ? `<span class="pv">${esc(d.priority)}</span>` : none, menuOf('Priority', prios.map((p) => one('priority', p, { id: p })).join('') || ROWS_NOTE('No priorities could be read.'), 'Search priorities'), d.priority ?? ''),
    field('epic', 'Epic', d.epic ? `<span class="pv">${esc(d.epic)}</span>` : none, menuOf(`Epics in use in ${project}`, `${one('epic', 'None', { id: '' })}${epics.map((e) => one('epic', e.summary, { id: e.key, key: e.key })).join('')}`, 'Search epics'), d.epic ?? ''),
    field('labels', 'Labels', d.labels.length ? d.labels.map(tagChip).join('') : none, menuOf(`Labels in use in ${project} · choose several`, names('labels').map((l) => many('labels', l)).join('') || ROWS_NOTE(`No labels are in use in ${project} yet.`), 'Search labels', 'labels')),
    field('components', 'Components', d.components.length ? d.components.map(tagChip).join('') : none, menuOf(`Components in use in ${project} · choose several`, names('components').map((c) => many('components', c)).join('') || ROWS_NOTE(`${project} has no components.`), 'Search components', 'components')),
    '</div>',
    '<p class="note2">Click one to change it: you pick from what this project already uses, and J.O.B.S asks before it writes to Jira.</p>',
  ].join('');
}

function tabBody(tab: PoTab, d: PoDetail, step?: string, lists?: ClassifyListsView): string {
  switch (tab) {
    case 'progress': {
      const v = poProgressOf(d, step);
      return v ? renderPoProgress(v) : '<p class="muted">Nothing has run on this ticket yet.</p>';
    }
    case 'what': {
      const c = d.change;
      const diff = c
        ? `<div class="u-row"><span class="lbl">Changed by ${esc(c.by)} · ${esc(c.ago)} ago</span><span class="chip">1 change, not seen</span></div><div class="diff"><div class="d tone-red">− ${esc(c.before)}</div><div class="a tone-green">+ ${esc(c.after)}</div></div>${c.caution ? `<p class="caution tone-yellow">${esc(c.caution)}</p>` : ''}`
        : '';
      return `${diff}${d.what ? `${intentRow(d)}${ticketText(d.what)}${intentFacts(d)}` : diff ? '' : '<p class="muted">Nothing is written under What yet.</p>'}`;
    }
    case 'why':
      return d.why ? `${intentRow(d)}${ticketText(d.why)}${intentFacts(d)}` : '<p class="muted">Nothing is written under Why yet.</p>';
    case 'edge': {
      const open = d.edge.some((e) => e.state === 'inconclusive');
      return [
        open ? '<div class="u-row"><span class="chip tone-yellow">Refine by Devs</span><span class="muted small">Research was inconclusive on an edge case, so developers refine it. The ticket carries the label refine-by-devs.</span></div>' : '',
        d.edge.length ? `<ul class="rows">${d.edge.map((e, n) => `<li><span class="tm mono">${n + 1}</span><span class="rt">${esc(e.text)}</span><span class="pill ${e.state === 'settled' ? 'tone-green' : 'tone-yellow'}">${e.state === 'settled' ? 'Settled' : 'Inconclusive'}</span></li>`).join('')}</ul>` : '<p class="muted">No edge cases are written yet.</p>',
      ].join('');
    }
    case 'accs':
      return [
        '<div class="u-row"><span class="chip tone-green">Jira’s Acceptance Criteria field</span><span class="muted small">These lines are written there, not in the description.</span></div>',
        d.accs.length ? `<ul class="rows">${d.accs.map((a, n) => `<li><span class="tm mono">${n + 1}</span><span class="rt">${esc(a)}</span></li>`).join('')}</ul>` : '<p class="muted">No acceptance criteria are written yet.</p>',
        `<div class="u-row">${btn('Add an ACC', { icon: ICON_PLUS, off: LATER.create })}</div>`,
      ].join('');
    case 'class': {
      if (hasJiraKey({ key: d.key })) return classifyPickers(d, lists);
      const pick = (label: string, inner: string, one = false): string => `<div class="u-col6 u-rel"><span class="lbl">${esc(label)}</span><button type="button" class="pick${one ? ' one' : ''}" disabled aria-disabled="true" title="${esc(LATER.classify)}">${inner}<span class="u-end">${ICON_CHEV_DOWN}</span></button></div>`;
      const none = '<span class="ph">None</span>';
      return [
        '<div class="u-g4">',
        pick('Priority', d.priority ? `<span class="pv">${esc(d.priority)}</span>` : none, true),
        pick('Epic', d.epic ? `<span class="pv">${esc(d.epic)}</span>` : none, true),
        pick('Labels', d.labels.length ? d.labels.map(tagChip).join('') : none),
        pick('Components', d.components.length ? d.components.map(tagChip).join('') : none),
        '</div>',
        '<p class="note2">Priority, epic, labels and components are the ticket’s own in Jira. When you write a new ticket here, each one is a list of what this project already uses, plus None and New.</p>',
      ].join('');
    }
    case 'activity':
      return d.activity.length
        ? `<ul class="rows feed">${d.activity.map(activityRow).join('')}</ul>`
        : '<p class="muted">Nothing has happened on this ticket yet.</p>';
    case 'decisions':
      return d.decisions.length ? `<ul class="rows feed">${d.decisions.map((x) => `<li class="lrow">${logLine({ when: x.when, text: x.text, kinds: ['Decision'] })}</li>`).join('')}</ul>` : '<p class="muted">No decision is recorded on this ticket.</p>';
    case 'evidence':
      return [
        d.evidence.length ? `<ul class="rows feed">${d.evidence.map((e) => `<li class="lrow">${logLine({ when: e.ref, who: 'Research', text: e.text, kinds: ['Evidence'] })}</li>`).join('')}</ul>` : '<p class="muted">No evidence is kept for this ticket yet.</p>',
        d.research?.caution ? `<p class="caution tone-yellow">${esc(d.research.caution)}</p>` : '',
        d.research?.partial ? `<p class="note2">${esc(d.research.partial)}</p>` : '',
        ...(d.research?.notes ?? []).map((n) => `<p class="note2">${esc(n)}</p>`),
        d.research?.findings ? renderFindings(d.research.findings, d.research.droppedLine) : '',
        d.research?.sources ? renderSources(d.research.sources) : '',
      ].join('');
  }
}

/** The question beside a tab's name, the creation page's words where it has the same section. */
const TAB_HINT: Readonly<Record<PoTab, string>> = {
  what: SECTION_HINT.what,
  why: SECTION_HINT.why,
  edge: SECTION_HINT.edgeCases,
  accs: SECTION_HINT.accs,
  class: 'Priority, epic, labels and components',
  activity: 'What happened on this ticket',
  progress: 'What the agent did and is doing',
  decisions: 'What was decided on it',
  evidence: 'What research read and found',
};

/** The tab's state, in the creation page's pill words (To fill / Done), for a part of the ticket. */
function tabPill(tab: PoTab, d: PoDetail): string {
  const has = tab === 'what' ? !!d.what?.trim() : tab === 'why' ? !!d.why?.trim() : tab === 'edge' ? d.edge.length > 0 : tab === 'accs' ? d.accs.length > 0 : tab === 'class' ? !!d.priority : undefined;
  // a log's count is on its tab already
  return has === undefined ? '' : has ? '<span class="pill tone-green">Done</span>' : '<span class="pill tone-grey">To fill</span>';
}

function renderTabs(tab: PoTab, d: PoDetail, step?: string, lists?: ClassifyListsView): string {
  const nav = PO_TABS.filter((t) => t.id !== 'progress' || poProgressOf(d, step)).map((t) => `<button type="button" role="tab" class="tab${t.id === tab ? ' on' : ''}" aria-selected="${t.id === tab}" data-act="po-tab" data-data="${t.id}">${esc(t.label)}${tabCount(t.id, d, step)}</button>`).join('');
  // The tab's content is a section of the creation page (`.csec`: the same card, header line, pills and spacing)
  const label = PO_TABS.find((t) => t.id === tab)?.label ?? '';
  const sec = `<div class="csec" data-tab="${tab}"><div class="csec-h"><span class="gt">${esc(label)}</span><span class="gs gq">${esc(TAB_HINT[tab])}</span>${tabPill(tab, d)}</div><div class="cbody">${tabBody(tab, d, step, lists)}</div></div>`;
  return `<section class="card tabscard"><nav class="tabs" role="tablist">${nav}</nav><div class="tabbody u-col12">${sec}</div></section>`;
}

export interface PoFocusState {
  item: TrackerItem;
  /** Where Back goes ("Overview", "All boards", a board's name). */
  backTo?: string;
  detail?: PoDetail;
  /** The detail is being read. */
  loading?: boolean;
  tab: PoTab;
  /** The Progress chip being viewed (Research or Refinement); the running one when absent. */
  progressStep?: string;
  options: readonly PoOption[];
  /** A line while an action runs, or the plain answer of the last one. */
  busy?: string;
  message?: string;
  filled?: FilledFromChat;
  /** The reply box's text, kept across a redraw. */
  draft?: string;
  /** The clock (a moved-back card says how long ago). */
  now?: number;
  /** A story that moved back with no reason: the reason research found. */
  researchWhy?: string;
  /** The lists the Classification pickers offer (a Jira ticket's project); absent while they are not asked for yet. */
  lists?: ClassifyListsView;
  /** The mechanical estimate of this surface's Refine (research) action, coloured by its share of the budget left; it warns and never blocks. */
  estimate?: { text: string; tone: string; title: string };
}

/**
 * "What's left" on a Jira ticket: the creation page's focus panel (`sidePanel.ts`), here the Definition of Ready. One status line ("2 checks left
 * before it is ready to develop"), each open check as a row with its ONE action (the first one the page's primary unless the decision card holds it);
 * the checks that hold are not listed. When every check holds, the panel's action is the board menu's own "Mark as Ready" (the same act:
 * staged in Pending changes, Apply is the yes), unless the ticket is backlog ready already.
 */
function renderReadyPanel(item: TrackerItem, v: ReadinessView, cardLeads: boolean, stage: number): string {
  const open = v.lines.filter((l) => l.state === 'open');
  const ready = !open.length && hasJiraKey({ key: item.key }) && stage < LIFECYCLE_STAGES.length
    ? `<button type="button" class="act${cardLeads ? '' : ' primary'}" data-act="po-watch" data-data="stage-many:markBacklogReady" data-id="${esc(item.key)}" title="Staged in Pending changes: nothing reaches Jira until Apply. It moves the ticket to the board's Ready column.">Mark as Ready</button>`
    : '';
  const editId = hasJiraKey({ key: item.key }) ? item.id : undefined;
  const rows = open.map((l, n) => checkRow(l, checkAction(l, v, n === 0 && !cardLeads, editId), checkRest(l, v, editId !== undefined))).join('');
  // Research ran on the text as it is: its results go into the ticket's description with one click (the PO Research section), beside Run research again
  const researched = hasJiraKey({ key: item.key }) && v.research === 'rerun' && v.lines.some((l) => l.id === 'research' && l.state === 'ok') && !v.skipped;
  const lead = researched ? `${researchBtn('Write it to the ticket', 'write', { cls: 'toned tone-blue oa', extra: ' title="Puts what research found into the description, as its PO Research section. You are asked first."' })}${researchHeaderButton(v.research)}` : '';
  return sidePanel({
    status: open.length ? `${open.length} check${open.length === 1 ? '' : 's'} left before it is ready to develop` : stage >= LIFECYCLE_STAGES.length ? 'Ready to develop, and in Ready' : 'Ready to develop',
    ok: !open.length,
    ...(lead ? { lead } : {}),
    ...(ready ? { acts: ready } : {}),
    body: open.length ? `<div class="phases">${rows}</div>` : '',
  });
}

/** The focus panel: the header (crumb, ticket, lifecycle bar), then "Ready to develop?" beside the decision card and the tabs. */
export function renderPoFocus(s: PoFocusState): string {
  const { item, detail: d } = s;
  const needs = item.group !== 'watching';
  const filled = s.filled ? filledTag(s.filled) : '';
  const crumb = poCrumb({ back: { label: s.backTo ?? 'Overview' }, here: item.key, ...(filled ? { right: filled } : {}) });
  const chatRows = s.filled ? `<section class="decision tone-blue"><p class="dl"><i class="dot tone-blue" aria-hidden="true"></i><span class="lbl tl">Chat is working here</span></p><ul class="rows"><li><span class="tm mono">${esc(s.filled.area ?? 'Panel')}</span><span class="rt">${esc(s.filled.text)}</span><span class="pill tone-green">Applied</span></li></ul></section>` : '';
  const card = needs ? renderDecisionCard(item, d, s.options, s.draft, s.now ?? Date.now(), s.researchWhy) : renderOnlyActions(item, s.options);
  const main = [chatRows, card, d ? renderTabs(s.tab, d, s.progressStep, s.lists) : `<section class="card">${s.loading ? busyLine('Reading the ticket') : '<p class="caution tone-yellow" role="status">The ticket could not be read. Open it in Jira.</p>'}</section>`].join('');
  // One primary on the page: the card's first resolution leads when it can be pressed
  const cardLeads = /<button type="button" class="act[^"]*\bprimary\b[^"]*"(?![^>]*disabled)/.test(card);
  return [
    `<div class="focus" data-view="focus" data-id="${esc(item.id)}">`,
    crumb,
    renderHeader(item, d, s.estimate, s.options),
    s.busy ? busyLine(s.busy) : '',
    s.message ? `<p class="msg" role="status">${esc(s.message)}</p>` : '',
    withPanel(d?.readiness ? renderReadyPanel(item, d.readiness, cardLeads, d.stage) : '', main),
    '</div>',
  ].join('');
}

/** An item that is not in the tracker any more (resolved elsewhere, or the list was re-read): back to the Overview with one plain line. */
export const renderGone = (key: string): string => `<div class="focus"><p class="empty-focus"><span class="big">${esc(key)} is not on your list any more</span></p></div>`;

export { hasJiraKey };
