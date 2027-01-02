// Flow mode: the screen a person looks on from (the prototype they approved on 1 January 2027). One line per ticket on eleven places, the one
// question that is really theirs at the top, the pull requests that wait for their merge, and under it what comes next, what was decided and what was
// merged. It draws what it is given (wiring.ts reads it); the question itself is the cockpit's own decision card, so an answer here is the same answer.
// Colour says state only: blue moves, yellow is the person's, green is done, grey waits for somebody else. `vscode`-free.

import { icon } from '../flows/draw.js';
import { checkFlow } from '../flows/file.js';
import { BASIC_IDS, BASICS, isBasic } from '../flows/lines.js';
import { tagPill } from '../flows/page.js';
import { placeKey, placesOf, PLACE_USE, type Find, type Place, type WorkRow } from '../flows/places.js';
import { stepDef } from '../flows/steps.js';
import { PLACES, AT_ONCE_MAX, type FlowSettings, type Lane, type NextTicket } from './core.js';
import { rowsOf } from './world.js';
import { esc } from '../cockpit/focus.js';

export interface FlowView {
  /** Stop all is on. */
  stopped?: boolean;
  /** The queue was not read yet: nothing is known, which is not "nothing to do". */
  reading?: boolean;
  /** Questions that stand open above the page: they need the person too. */
  asked?: number;
  lanes: readonly Lane[];
  /** "3 of 4 criteria proved", by ticket. */
  proved?: Readonly<Record<string, { done: number; of: number }>>;
  /** Places a ticket went past because the person left the step out, by ticket: never shown as done. */
  without?: Readonly<Record<string, readonly number[]>>;
  /** The pull requests of others that J.O.B.S reviews. */
  reviews?: readonly Lane[];
  /** The question on top (one at a time) and how many wait. `card` is the cockpit's decision card; absent: this ticket waits for a reason the card does not draw. */
  ask?: { lane: Lane; of: number; card?: string; why?: string };
  merges: readonly { lane: Lane; pr: string; title: string; facts: string; /** "owner/repo#12@sha": what a merge click carries. */ token: string; busy?: boolean; error?: string }[];
  next: readonly NextTicket[];
  /** Why nothing new is taken. */
  paused?: string;
  settings: FlowSettings;
  book?: WorkBook;
  /** Show all of it, or only what needs the person. */
  only?: 'need';
  /** Flows whose rows are folded away. */
  shut?: readonly string[];
  decided: readonly { id: string; key: string; what: string; why: string }[];
  merged: readonly { key: string; title: string; at: string; credits?: number }[];
  creditsToday?: number;
  pane?: FlowPane;
  /** A line about the last thing the person pressed. */
  message?: string;
}

/** The flows and the work in them, for the rows. Absent: the basic ones, and what the lanes say. */
export interface WorkBook {
  /** In the order they are asked. */
  flows: readonly { id: string; name: string; on: boolean; atOnce?: number }[];
  find: Find;
  rows: readonly WorkRow[];
  now: number;
  /** Who asked for quiet, until when, and how much waits for it. */
  slow?: readonly { name: string; until: string; waits: number }[];
}

export interface FlowPane {
  lane: Lane;
  credits?: number;
  criteria: readonly { text: string; done: boolean }[];
  did: readonly string[];
}

// ------------------------------------------------------------------------------------------------------------------------ icons

const svg = (d: string, s = 14): string => `<svg width="${s}" height="${s}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"></path></svg>`;
const PEOPLE = 'M7.8 5.5a2.2 2.2 0 1 1-4.4 0 2.2 2.2 0 0 1 4.4 0M1.8 13c.4-2.3 1.9-3.5 3.8-3.5S9 10.7 9.4 13M10.4 3.5a2.2 2.2 0 0 1 0 4M11.4 9.7c1.5.3 2.5 1.4 2.8 3.3';
const FLOW = 'M2.2 8a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0M10.2 3.8a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0M10.2 12.2a1.8 1.8 0 1 0 3.6 0 1.8 1.8 0 1 0-3.6 0M5.6 7.2l4.8-2.6M5.6 8.8l4.8 2.6';
/** One per place, in the order of PLACES. The Flows page draws its milestones with the same ones. */
export const PLACE_ICON: readonly string[] = [
  'M4 11V7a4 4 0 0 1 8 0v4l1 1H3zM6.5 13.5a1.6 1.6 0 0 0 3 0',
  'M10.4 10.4 14 14M11.5 7a4.5 4.5 0 1 1-9 0 4.5 4.5 0 0 1 9 0',
  'M3 4h.01M6 4h7M3 8h.01M6 8h7M3 12h.01M6 12h7',
  'M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5',
  'M6.5 2.5h3M7 2.5v4l-3.5 6a.7.7 0 0 0 .6 1h7.8a.7.7 0 0 0 .6-1L9 6.5v-4M5.3 10h5.4',
  'M1.8 8S4 3.8 8 3.8 14.2 8 14.2 8 12 12.2 8 12.2 1.8 8 1.8 8M9.8 8a1.8 1.8 0 1 1-3.6 0 1.8 1.8 0 0 1 3.6 0',
  'M3 8.5 6.5 12 13 4.5',
  'M4 2.5h5.5L12 5v8.5H4zM6 7h4M6 10h4',
  'M8 13V3.5M4 7.5l4-4 4 4',
  PEOPLE,
  'M4.5 5.5v5M4.5 5.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3M4.5 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3M11.5 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3M11.5 10.5V7a2 2 0 0 0-2-2H8',
];
const CLOSE = 'M4 4l8 8M12 4l-8 8';
export const flowIcon = (size = 13): string => svg(FLOW, size);

// ------------------------------------------------------------------------------------------------------------------------ pieces

const TONE: Readonly<Record<Lane['state'], string>> = { run: 'tone-blue', need: 'tone-yellow', merge: 'tone-yellow', people: 'tone-grey' };
const many = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`;
const count = (v: FlowView, s: Lane['state']): number => v.lanes.filter((l) => l.state === s).length;
const reviews = (v: FlowView, s: Lane['state']): Lane[] => (v.reviews ?? []).filter((l) => l.state === s);

/** The two lines at the top. What needs the person comes first; with nothing for them it says so, which is the state this mode is for. */
export function headline(v: FlowView): { big: string; small: string } {
  if (v.stopped) return { big: 'Everything is stopped', small: 'Nothing moves until you resume.' };
  if (v.reading) return { big: 'Reading your tickets', small: 'The first look at Jira and GitHub is under way.' };
  const [asks, merges, moving, people] = [count(v, 'need') + reviews(v, 'need').length + (v.asked ?? 0), v.merges.length, count(v, 'run'), count(v, 'people')];
  const big = asks ? (asks === 1 ? 'One question for you' : `${asks} questions for you`) : merges ? many(merges, 'pull request to merge', 'pull requests to merge') : 'Nothing needs you';
  const small = [moving ? `${many(moving, 'ticket moves by itself', 'tickets move by themselves')}` : 'No ticket moves now', people ? `${people} with reviewers` : '', reviews(v, 'run').length ? many(reviews(v, 'run').length, 'review under way', 'reviews under way') : ''].filter(Boolean).join(', ');
  return { big: merges === 1 && !asks ? 'One pull request to merge' : big, small };
}

function head(v: FlowView): string {
  const h = headline(v);
  const num = (n: number, label: string): string => `<span><b>${n}</b><span>${label}</span></span>`;
  const slow = (v.book?.slow ?? []).map((s) => `<section class="sg" role="status"><span class="tx"><b>${esc(s.name)} asked J.O.B.S to slow down.</b> ${s.waits ? `${many(s.waits, 'piece of work waits', 'pieces of work wait')} and ${s.waits === 1 ? 'goes' : 'go'} on by ${s.waits === 1 ? 'itself' : 'themselves'} at ${esc(s.until)}.` : `It asks again at ${esc(s.until)}.`}</span></section>`).join('');
  return `<header class="ph"><div><h2>${esc(h.big)}</h2><p>${esc(h.small)}</p></div><div class="sm">${num(v.merged.length, 'merged today')}${num(v.decided.length, 'decided by itself')}${v.creditsToday !== undefined ? num(Math.ceil(v.creditsToday), 'credits today') : ''}</div></header>${slow}`;
}

/** The card's small line: which ticket asks, and how many more wait behind it. */
export const askLabel = (l: Pick<Lane, 'key' | 'title'>, of: number): string => `${l.key} · ${l.title}${of > 1 ? ` · 1 of ${of}` : ''}`;

function needs(v: FlowView): string {
  const out: string[] = [];
  if (v.ask) {
    const l = v.ask.lane;
    const card =
      v.ask.card ??
      [
        '<section class="decision tone-yellow"><p class="dl"><i class="dot" aria-hidden="true"></i>',
        `<span class="lbl tl">${esc(askLabel(l, v.ask.of))}</span></p><p class="dq">${esc(l.caption)}</p>${v.ask.why ? `<p class="fl-why">${esc(v.ask.why)}</p>` : ''}`,
        `<p class="row-actions"><button type="button" class="act primary" data-act="flow-retry" data-data="${esc(l.key)}">Try again</button><button type="button" class="act ghost" data-act="chat-open">Open the chat</button></p></section>`,
      ].join('');
    out.push(`<div class="fl-ask" role="region" aria-label="Needs you" data-flow-item="${esc(l.itemId)}">${card}</div>`);
  }
  if (v.merges.length) {
    const row = (m: FlowView['merges'][number]): string =>
      `<div class="fl-mr"><span class="mono">${esc(m.pr)}</span><span class="b"><span>${esc(m.title)}</span><span class="m${m.error ? ' tone-red err' : ''}">${esc(m.error ?? m.facts)}</span></span><button type="button" class="act${v.merges.length === 1 ? ' primary' : ''}" data-act="flow-merge" data-data="${esc(m.token)}" aria-label="Merge ${esc(m.pr)}, ${esc(m.title)}"${m.busy ? ' disabled aria-busy="true"' : ''}>${m.busy ? 'Merging' : 'Merge'}</button></div>`;
    const free = v.merges.filter((m) => !m.busy);
    out.push(
      v.merges.length === 1 ? `<section class="decision tone-yellow fl-merge one" aria-label="Ready to merge"><i class="dot" aria-hidden="true"></i>${row(v.merges[0]!)}</section>` : `<section class="decision tone-yellow fl-merge" aria-label="Ready to merge"><div class="fl-mh"><p class="dl"><i class="dot" aria-hidden="true"></i><span class="lbl tl">Only you merge</span></p>${free.length > 1 ? `<button type="button" class="act primary" data-act="flow-merge" data-data="${esc(free.map((m) => m.token).join(' '))}">Merge all ${free.length}</button>` : ''}</div>${v.merges.map(row).join('')}</section>`,
    );
  }
  return out.join('');
}

/** "4 min", "3 h", "2 days". */
const span = (ms: number): string => ((m) => (m < 1 ? 'now' : m < 60 ? `${m} min` : m < 48 * 60 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} days`))(Math.floor(ms / 60_000));
const defaultBook = (v: FlowView): WorkBook => ({
  flows: BASIC_IDS.map((id) => ({ id, name: BASICS[id].name, on: true })), now: 0, rows: rowsOf(v, [], { sub: (_k, repo) => (repo ? [repo.split('/').pop()!] : []), since: () => undefined, credits: () => undefined }),
  find: (id) => (isBasic(id) ? { flow: BASICS[id], links: checkFlow(BASICS[id], stepDef).links } : undefined),
});
/** Left where the step that has no more room on the right begins. */
const EDGE = 93;

/** One ticket or pull request: its words, its line over the steps of its flow, how long it is there and what it used. */
function lane(r: WorkRow, places: readonly Place[], most: number, v: FlowView, now: number): string {
  const x = (i: number): number => Math.round(((i + 0.5) / most) * 10_000) / 100;
  const n = places.length;
  const at = Math.max(0, places.findIndex((p) => p.key === r.place));
  const out = (i: number): boolean => i !== at && (r.out?.includes(places[i]!.key) ?? false);
  const left = places.filter((_, i) => out(i)).map((p) => p.name);
  const proved = v.proved?.[r.key];
  const sub = [...r.sub, ...(proved ? [`${proved.done} of ${proved.of} criteria proved`] : [])];
  const edge = x(at) > EDGE - 4 ? 'r' : at === 0 ? 'l' : 'c';
  const time = r.since !== undefined ? span(now - r.since) : '';
  const credits = r.credits ? String(Math.ceil(r.credits)) : '';
  const moving = r.state === 'run' && !r.waits && !v.stopped;
  const [act, data] = r.place.startsWith('review.') && r.itemId ? ['flow-all', r.itemId] : r.itemId ? ['flow-lane', r.key] : ['flows-pick', r.flow];
  return [
    `<button type="button" class="lane ${r.waits ? 'tone-grey' : TONE[r.state]}${v.pane?.lane.key === r.key ? ' sel' : ''}" data-act="${act}" data-data="${esc(data!)}" data-t="${esc(r.key)}" data-k="lane-${esc(r.key)}" aria-label="${esc(`${r.key}, ${r.title}. ${places[at]?.name ?? ''}: ${r.caption}${time && time !== 'now' ? `, for ${time}` : ''}${left.length ? `. Left out: ${left.join(', ')}` : ''}`)}">`,
    `<span class="lt"><span class="t">${esc(r.title)}</span><span class="m"><span class="mono">${esc(r.key)}</span>${sub.map((s) => `<span>${esc(s)}</span>`).join('')}</span></span>`,
    `<span class="trk"><i class="w0" style="left:${x(0)}%;width:${x(n - 1) - x(0)}%"></i><i class="w1" style="left:${x(0)}%;width:${Math.round((x(at) - x(0)) * 100) / 100}%"></i>${moving && at < n - 1 ? `<i class="w2" style="left:${x(at)}%;width:${Math.round(10_000 / most) / 100}%"></i>` : ''}`,
    places.map((p, i) => `<i class="nn${out(i) ? ' out' : i < at ? ' done' : i === at ? ' now' : ''}" style="left:${x(i)}%" title="${esc(out(i) ? `${p.name} is left out in your flow` : p.name)}">${icon(p.icon, i === at ? 16 : 12)}</i>`).join(''),
    `<span class="cap ${edge}" style="${edge === 'r' ? `right:${Math.round((100 - x(at) - 1.6) * 100) / 100}%` : `left:${edge === 'c' ? x(at) : Math.round((x(at) - 1.6) * 100) / 100}%`}">${esc(r.caption)}</span></span><span class="qty">${time}</span><span class="qty crd">${credits}</span></button>`,
  ].join('');
}

/** One flow and everything in it: the same steps stand under each other, and what comes next is at its foot. */
function group(f: WorkBook['flows'][number], rows: readonly WorkRow[], v: FlowView, b: WorkBook, most: number): string {
  const d = b.find(f.id);
  const places = d ? placesOf(d, b.find) : [];
  const dev = f.id === 'development';
  const next = v.next.filter((n) => n.flow === f.id);
  const shut = v.shut?.includes(f.id) === true;
  const need = rows.filter((r) => r.state === 'need' || r.state === 'merge').length;
  const run = rows.filter((r) => r.state === 'run' && !r.waits).length;
  const people = rows.length - need - run;
  const shown = rows.filter((r) => v.only !== 'need' || r.state === 'need' || r.state === 'merge');
  const s = (tone: string, n: number, words: string): string => (n ? `<span class="tone-${tone}"><i class="dot" aria-hidden="true"></i>${n} ${words}</span>` : '');
  const x = (i: number): number => Math.round(((i + 0.5) / most) * 10_000) / 100;
  const limit = dev
    ? `<label class="m lim"><span>At a time</span> <select class="pg-inp" data-act-change="flow-at-once" data-k="flow-par" aria-label="Tickets at a time">${Array.from({ length: AT_ONCE_MAX }, (_, i) => `<option value="${i + 1}"${i + 1 === v.settings.atOnce ? ' selected' : ''}>${i + 1}</option>`).join('')}</select></label>`
    : f.atOnce ? `<span class="m lim">At most ${f.atOnce} at a time</span>` : '';
  const chip = (n: NextTicket): string => {
    const why = n.hold === 'failed' ? 'Three starts failed' : n.hold === 'held' ? 'You said not now' : n.why;
    return `<span class="nxw"><button type="button" class="nxt" data-act="flows-show" data-data="${esc(`${f.id}|${n.key}`)}" data-t="${esc(n.key)}" data-k="nx-${esc(n.key)}" title="${esc(`${n.title}. ${why}`)}"><span class="mono">${esc(n.key)}</span><span class="tt">${esc(n.title)}</span>${n.hold ? `<span class="m">${esc(why)}</span>` : tagPill('ready')}</button>${n.hold ? `<button type="button" class="act small ghost" data-act="flow-take" data-data="${esc(n.key)}" aria-label="Take ${esc(n.key)}">Take it</button>` : `<button type="button" class="ib" data-act="flow-hold" data-data="${esc(n.key)}" aria-label="Not ${esc(n.key)} now" title="Not now">${icon('x', 11)}</button>`}</span>`;
  };
  const line = next.length ? `<div class="nxl"><span>Next</span>${next.slice(0, 3).map(chip).join('')}${next.length > 3 ? `<span class="m">and ${next.length - 3} more</span>` : ''}</div>` : '';
  const free = dev ? `<div class="nxl fre"><span class="frx">Also ready tickets nobody has</span><button type="button" class="pg-tgl${v.settings.free ? ' on' : ''}" role="switch" aria-checked="${v.settings.free}" aria-label="Also ready tickets nobody has" data-act="flow-free" data-k="flow-free"></button></div>` : '';
  const empty = v.reading ? 'The lines appear when your tickets are read.' : v.stopped ? 'No ticket is under way.' : 'No ticket is under way. It takes the next one that is ready by itself.';
  return [
    `<section class="gr${shut ? ' shut' : ''}" aria-label="${esc(f.name)}"><header class="gh" data-f="${esc(f.id)}"><button type="button" class="gn" data-act="flow-fold" data-data="${esc(f.id)}" data-k="gf-${esc(f.id)}" aria-expanded="${!shut}">${icon('down', 12)}<b>${esc(f.name)}</b></button><span class="bsc">${isBasic(f.id) ? `${icon('lock', 11)}Basic` : 'Yours'}</span>`,
    `<span class="gs">${s('yellow', need, need === 1 ? 'needs you' : 'need you')}${s('blue', run, 'running')}${s('grey', people, 'with reviewers')}${s('grey', next.filter((n) => !n.hold).length, 'next')}</span>${limit}<button type="button" class="act small" data-act="flows-pick" data-data="${esc(f.id)}" data-k="go-${esc(f.id)}">Open the flow</button></header>`,
    shut ? '' : [
      shown.length
        ? `<div class="heads" aria-hidden="true"><span>${f.id === 'review' ? 'Pull request' : 'Ticket'}</span><span class="hs">${places.map((p, i) => `<span style="left:${x(i)}%">${esc(p.name === 'Pull request' ? 'PR' : p.name)}</span>`).join('')}</span><span class="qty">In this step</span><span class="qty crd">Credits</span></div><div class="ls">${shown.map((r) => lane(r, places, most, v, b.now)).join('')}</div>`
        : dev && v.only !== 'need' ? `<p class="sub nb0">${empty}</p>` : '',
      dev && v.paused ? `<p class="sub nbp">${esc(v.paused)}</p>` : '', v.only === 'need' ? '' : line + free,
    ].join(''),
    '</section>',
  ].join('');
}

function board(v: FlowView): string {
  const b = v.book ?? defaultBook(v);
  const known = new Set(b.flows.map((f) => f.id));
  // work of a flow that is gone stays on screen: it stands with the basic one that carries its kind of work
  const rows = b.rows.map((r) => (known.has(r.flow) ? r : { ...r, flow: r.place.startsWith('review.') ? 'review' : 'development' }));
  const of = (id: string): WorkRow[] => rows.filter((r) => r.flow === id).sort((a, c) => ORDER[a.state] - ORDER[c.state]);
  const needs = rows.filter((r) => r.state === 'need' || r.state === 'merge').length;
  const all = b.flows.filter((f) => of(f.id).length || v.next.some((n) => n.flow === f.id) || (f.id === 'development' && f.on));
  const shown = all.filter((f) => v.only !== 'need' || of(f.id).some((r) => r.state === 'need' || r.state === 'merge')).sort((a, c) => Number(of(c.id).some((r) => r.state === 'need')) - Number(of(a.id).some((r) => r.state === 'need')));
  const most = Math.max(6, ...shown.map((f) => ((d) => (d ? placesOf(d, b.find).length : 0))(b.find(f.id))));
  const only = (id: string, label: string, on: boolean): string => `<button type="button" class="${on ? 'on' : ''}" aria-pressed="${on}" data-act="flow-only" data-data="${id}" data-k="only-${id}">${label}</button>`;
  const folded = shown.length > 0 && shown.every((f) => v.shut?.includes(f.id));
  return [
    `<div class="sh"><h3>Under way</h3><span class="gap"></span><span class="seg2" role="group" aria-label="Show">${only('all', `All ${rows.length}`, v.only !== 'need')}${only('need', `Needs you ${needs}`, v.only === 'need')}</span>${shown.length > 1 ? `<button type="button" class="act small ghost" data-act="flow-fold" data-data="*" data-k="fold-all">${folded ? 'Unfold all' : 'Fold all'}</button>` : ''}</div>`,
    shown.map((f) => group(f, of(f.id), v, b, most)).join('') || '<p class="sub nb0">Nothing here needs you.</p>',
  ].join('');
}
const ORDER: Readonly<Record<Lane['state'], number>> = { need: 0, merge: 1, run: 2, people: 3 };

function today(v: FlowView): string {
  const row = (key: string, what: string, why: string, end: string): string => `<div class="nxr"><span class="mono">${esc(key)}</span><span class="b">${esc(what)}<span class="m">${esc(why)}</span></span>${end}</div>`;
  const card = (title: string, rows: string, none: string): string => `<section class="card"><div class="ch"><h3>${title}</h3></div>${rows || `<p class="sub nb0">${none}</p>`}</section>`;
  return `<h3 class="sh">Today</h3><div class="two">${card('Decided by itself', v.decided.slice(0, 6).map((d) => row(d.key, d.what, d.why, `<button type="button" class="act small ghost" data-act="flow-change" data-data="${esc(d.id)}" aria-label="Change: ${esc(d.what)}">Change</button>`)).join(''), 'Nothing today. What it decides is written here, and you can change it.')}${card('Merged', v.merged.map((m) => row(m.key, m.title, m.at, m.credits !== undefined ? `<span class="m">${many(Math.ceil(m.credits), 'credit', 'credits')}</span>` : '')).join(''), 'Nothing yet today.')}</div>`;
}

function pane(p: FlowPane): string {
  const l = p.lane;
  const facts = [l.repo?.split('/').pop(), l.pr, p.credits !== undefined ? many(Math.ceil(p.credits), 'credit', 'credits') : ''].filter(Boolean).join(' · ');
  return [
    `<aside class="fl-pane" aria-label="${esc(l.key)}" data-flow-item="${esc(l.itemId)}"><div class="fl-ph"><span class="tx"><b>${esc(l.title)}</b><span class="m"><span class="mono">${esc(l.key)}</span>${facts ? ` · ${esc(facts)}` : ''}</span></span><button type="button" class="quiet" data-act="flow-lane" data-data="" data-k="flow-close" aria-label="Close">${svg(CLOSE, 13)}</button></div>`,
    `<div class="fl-pb"><section><h3 class="lbl">Now</h3><p>${esc(`${PLACES[l.at]}: ${l.caption}`)}</p></section>`,
    `<section><h3 class="lbl">Criteria</h3>${p.criteria.map((c) => `<p class="cr ${c.done ? 'tone-green' : 'tone-grey'}"><i class="dot" aria-hidden="true"></i><span>${esc(c.text)}${c.done ? '<span class="sr"> (proved)</span>' : ''}</span></p>`).join('') || '<p class="fl-sub">The ticket has none written.</p>'}</section>`,
    `<section><h3 class="lbl">What it did</h3>${p.did.map((d) => `<p class="fl-sub">${esc(d)}</p>`).join('') || '<p class="fl-sub">Nothing written down yet.</p>'}</section>`,
    `<p class="row-actions"><button type="button" class="act" data-act="chat-open">Open the chat</button><button type="button" class="act ghost" data-act="flow-all" data-data="${esc(l.itemId)}">See everything</button></p></div></aside>`,
  ].join('');
}

/** The whole mode. */
export function renderFlow(v: FlowView): string {
  const asks = needs(v);
  return `<div class="fx"><div class="fxp"><div class="live wk fl${v.pane ? ' has-pane' : ''}" data-keep="work">${head(v)}${v.message ? `<p class="fl-msg" role="status">${esc(v.message)}</p>` : ''}${asks ? `<h3 class="sh">Needs you</h3>${asks}` : ''}${board(v)}${today(v)}</div></div></div>${v.pane ? pane(v.pane) : ''}`;
}

/** "See everything" of one ticket: the cockpit's own focus, with the way back. */
export const flowItemPage = (focus: string, key: string): string => `<div class="crumb fl-crumb"><button type="button" class="quiet" data-act="flow-all" data-data="">← Flow</button><span>/</span><span class="here mono">${esc(key)}</span></div>${focus}`;

/** In Dev mode, once, when the last switch goes on: what Flow is and the way in. */
export function renderFlowOffer(): string {
  return [
    '<section class="decision tone-blue fl-offer" aria-label="Flow is open"><p class="dl"><i class="dot" aria-hidden="true"></i><span class="lbl tl">All the switches are on</span></p><p class="dq">It can run by itself now</p>',
    '<div class="fl-og"><p>In Flow, J.O.B.S takes your ready tickets one after another and brings each one to a pull request that was reviewed. It also reviews the pull requests of others that wait for you, and posts its verdict. You look on. There is no Start to press and no code to touch.</p>',
    '<dl><dt class="lbl">It stops for you only when</dt><dd>something cannot be undone, or only you can know it</dd><dd>an access is missing</dd><dd>three tries failed, or a review goes round in circles</dd><dd>a pull request is ready: only you merge</dd></dl></div>',
    '<p class="row-actions"><button type="button" class="act primary" data-act="mode" data-data="flow">Switch to Flow</button><button type="button" class="act ghost" data-act="flow-later">Not now</button></p></section>',
  ].join('');
}

// -------------------------------------------------------------------------------------------------------------------------- style

export const FLOW_CSS = `
/* Flow mode (flow/render.ts) */
.segmode .fm { display: inline-flex; align-items: center; gap: 6px; }
.segmode .fm.on { background: color-mix(in srgb, var(--queue-blue) 24%, var(--bg)); color: var(--fg); }
.segmode .fm.on svg { color: var(--queue-blue); }
.segmode .fm.lock { color: var(--muted); }
.fl-msg { margin: 0; color: var(--dim); }
.fl-ask .dchoice { grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }
.fl-ask .dsec:has(> .dchoice) { order: 1; }
.fl-ask .dsec:has(> .dchoice) > .dsec-h { display: none; }
.fl-ask .decision > :is(.dl, .dq, .dsub) { order: 0; }
.fl-ask .decision > * { order: 2; }
.fl-why { margin: 0; color: var(--dim); }
.fl-merge.decision { gap: 4px; padding: 14px 20px; }
.fl-merge.decision.one { flex-direction: row; align-items: center; gap: 12px; padding: 8px 20px; }
.fl-merge.one .fl-mr { flex: 1; }
.fl-merge.one .fl-mr > .mono { width: auto; }
.fl-mh { display: flex; align-items: center; justify-content: space-between; gap: 12px; min-height: 30px; }
.fl-mh .dl { margin: 0; }
.fl-mr, .fl-ln { display: flex; align-items: center; gap: 12px; padding: 6px 0; min-width: 0; }
.fl-mr > .mono, .fl-ln > .mono { flex: none; width: 66px; font-size: 11px; color: var(--dim); }
.fl-mr .b, .fl-ln .b { flex: 1; min-width: 0; display: flex; flex-direction: column; }
.fl-mr .b > span, .fl-ln .b > span { overflow-wrap: anywhere; }
.fl-mr .m, .fl-ln .m { font-size: 12px; color: var(--muted); }
.fl-mr .m.err { color: var(--tone); }
.fl h3.lbl, .fl-pane h3.lbl { margin: 0; }
.fl-sub { margin: 0; color: var(--dim); line-height: 1.5; }
.fl-pane { position: fixed; right: 12px; top: 62px; bottom: 22px; width: 340px; z-index: 12; background: var(--s1); border-radius: 12px; box-shadow: 0 10px 32px var(--vscode-widget-shadow, transparent); display: flex; flex-direction: column; overflow: hidden; }
.fl-ph { display: flex; align-items: flex-start; gap: 10px; padding: 16px 12px 8px 18px; }
.fl-ph .tx { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.fl-ph b { font-weight: 400; font-size: 15px; }
.fl-ph .m { font-size: 12px; color: var(--dim); }
.fl-pb { flex: 1; overflow-y: auto; padding: 8px 18px 18px; display: flex; flex-direction: column; gap: 18px; }
.fl-pb section { display: flex; flex-direction: column; gap: 6px; }
.fl-pb p { margin: 0; line-height: 1.5; }
.fl-pb .cr { display: flex; gap: 10px; align-items: baseline; }
.fl .sr, .fl-pane .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
.fl-crumb { margin: 0 0 12px; }
.fl-og { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px 28px; }
.fl-og p, .fl-og dl, .fl-og dd { margin: 0; line-height: 1.5; }
.fl-og dt { margin-bottom: 4px; }
@media (prefers-reduced-motion: no-preference) {
  @keyframes fl-go { to { background-position: 12px 0; } }
  @keyframes fl-br { to { box-shadow: 0 0 0 7px color-mix(in srgb, var(--tone) 5%, transparent); } }
}
@media (max-width: 760px) {
  .fl .act, .fl-pane .act { min-height: 44px; }
  .fl-pane { left: 0; right: 0; top: 0; bottom: 0; width: auto; border-radius: 0; }
}
`;
