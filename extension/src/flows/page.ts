// The Flows page: one table of the person's own flows and one of the basic ones, what handles each tag, and one flow on its canvas with a panel beside it.
// Everything on it comes from the catalogue and from the file, so a new step needs nothing here. Pure: state in, HTML out. The clicks are `flows-…` acts,
// answered by `pageHost.ts`; `client.ts` moves, zooms and drags.

import { esc } from '../cockpit/focus.js';
import { drawCanvas, icon, iconOf, modelName, nameOf, type CanvasView, type InSettings, type Spots } from './draw.js';
import { conditionOf, FIELDS, SPLIT_BY, START_TAGS, tagDef, TAGS, waysOf } from './facts.js';
import { addStep, mayDo, sourcesFor, startId } from './edit.js';
import { literal, refOf } from './file.js';
import { BASIC_IDS, BASICS, DEV_ANSWERS, isBasic, isLocked, isPart } from './lines.js';
import { stepDef } from './steps.js';
import type { Field, FlowFile, Limits, Link, StepDef, Value } from './types.js';

/** One step of a run or of a try, for the drawing and the side panel. */
export interface StepMark {
  state: 'done' | 'failed' | 'asks' | 'runs' | 'out';
  note?: string;
  gave?: string;
}
export interface RunRow {
  run: string;
  when: string;
  about: string;
  state: 'done' | 'failed' | 'stopped' | 'asks' | 'runs' | 'held';
  note?: string;
  credits?: number;
}
/** A ticket or pull request, as small as it is shown in a list. */
export interface Thing {
  key: string;
  title: string;
}
export interface ListRow {
  id: string;
  name: string;
  /** What it does, in one line. */
  says: string;
  /** The kinds of its steps, in order. */
  uses: readonly string[];
  on: boolean;
  problem?: string;
  /** It was changed, and the change waits for a yes. */
  waits?: boolean;
  need: number;
  running: number;
  last: string;
  /** It has no start of its own use: it runs inside this one. */
  inside?: string;
}
export type Side = 'block' | 'details' | 'on' | 'file';
/** What a list beside a field offers. */
export interface Options {
  agents: readonly string[];
  models: readonly string[];
  statuses: readonly string[];
  labels: readonly string[];
  types: readonly string[];
  priorities: readonly string[];
  repos: readonly string[];
  /** What a step uses when the flow names nothing. */
  settings?: InSettings;
}
export interface OneView {
  id: string;
  flow?: FlowFile;
  links: readonly Link[];
  at: Spots;
  problems: readonly string[];
  on: boolean;
  /** A flow of its own can go on and off; one that only runs inside another needs no switch. */
  changed: boolean;
  /** A basic flow: the person's own version works. */
  own: boolean;
  /** The basic flow it was copied from. */
  from?: string;
  undo: boolean;
  redo: boolean;
  trail: readonly Thing[];
  sel: readonly string[];
  side?: Side;
  here: NonNullable<CanvasView['here']>;
  lit?: { thing: Thing; ids: ReadonlySet<string>; why: string };
  tried?: { of: number; go: readonly Thing[] };
  runs: readonly RunRow[];
  /** The result of Try it, or the run that is looked at. */
  marks?: Readonly<Record<string, StepMark>>;
  marksOf?: string;
  costs?: Readonly<Record<string, string>>;
  trying?: boolean;
  /** What would go in now, for the consent: what it takes, and what another flow of the person's takes first. */
  takes: readonly Thing[];
  others: readonly (Thing & { by: string })[];
  /** What a pull request it opens goes without, in the words the pull request says it with. */
  without: readonly string[];
  /** Tickets that are at the chosen step now, or would pass it. */
  atStep: readonly Thing[];
  usedBy: readonly Thing[];
  proposal?: { says: string; fresh: ReadonlySet<string>; changed: ReadonlySet<string> };
  /** "Learn by doing" on this flow: how many of its steps are done. */
  tour?: number;
  by?: string;
  /** Its start is about a ticket or a pull request: how many it could be run on by hand now. */
  fits?: { about: 'ticket' | 'pr'; n: number };
}
export interface PickItem {
  data: string;
  name: string;
  says: string;
  icon: string;
  /** Why it cannot go there. */
  off?: string;
}
export interface MenuItem {
  label: string;
  act?: string;
  data?: string;
  key?: string;
  /** Why it cannot be chosen now. */
  off?: string;
  on?: boolean;
  /** The label is a tag, drawn as one. */
  tag?: string;
}
export interface PageView {
  view: 'list' | 'one' | 'import';
  list: readonly ListRow[];
  /** Words in the search box. */
  q: string;
  marked: readonly string[];
  tags: readonly { id: string; flows: readonly Thing[] }[];
  one?: OneView;
  options: Options;
  imp?: { text: string; flow?: FlowFile; problems: readonly string[] };
  pick?: { title: string; groups: readonly { title: string; items: readonly PickItem[] }[] };
  menu?: { title: string; items: readonly (MenuItem | undefined)[] };
  toast?: { text: string; act?: string; data?: string; label?: string };
  /** Automations made before there were flows; `left` says why one cannot come along. */
  old?: readonly { name: string; left?: string }[];
}

// ------------------------------------------------------------------------------------------------------------------------ pieces

const btn = (act: string, data: string, label: string, cls = '', more = ''): string => `<button type="button" class="act ${cls}" data-act="${act}" data-data="${esc(data)}" data-k="${esc(`${act}:${data}`)}"${more}>${label}</button>`;
const ico = (act: string, data: string, i: string, label: string, more = ''): string => `<button type="button" class="ib" data-act="${act}" data-data="${esc(data)}" data-k="${esc(`${act}:${data}`)}" aria-label="${esc(label)}" title="${esc(label)}"${more}>${icon(i)}</button>`;
const tog = (id: string, on: boolean, label: string, off = ''): string => `<button type="button" class="pg-tgl${on ? ' on' : ''}" role="switch" aria-checked="${on}" data-act="flows-on" data-data="${esc(id)}" data-k="sw-${esc(id)}" aria-label="${esc(label)}"${off ? ` title="${esc(off)}"` : ''}></button>`;
const sec = (t: string, h: string): string => `<section class="ss"><h3 class="lbl">${t}</h3>${h}</section>`;
const field = (label: string, h: string): string => `<label class="ff"><span>${esc(label)}</span>${h}</label>`;
const many = (n: number, one: string, more: string): string => `${n} ${n === 1 ? one : more}`;
const words = (v: Value | undefined): string => (v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v));
const listOf = (v: Value | undefined): string[] => (Array.isArray(v) ? [...v] : []);
export const tagPill = (id: string): string => ((t) => `<span class="pill tone-${t?.tone ?? 'grey'}">${esc(t?.name ?? id)}</span>`)(tagDef(id));
const thing = (t: Thing, act = 'flows-light'): string => `<button type="button" class="tc" data-act="${act}" data-data="${esc(t.key)}" data-t="${esc(t.key)}" data-k="tc-${esc(t.key)}" title="${esc(t.title)}"><span class="mono">${esc(t.key)}</span><span class="tt">${esc(t.title)}</span></button>`;
const select = (act: string, opts: readonly (readonly [string, string])[], v: string, label: string): string => `<select class="pg-inp" data-act-change="${esc(act)}" data-k="${esc(act)}" aria-label="${esc(label)}">${opts.map(([val, t]) => `<option value="${esc(val)}"${val === v ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>`;
const input = (act: string, v: string, label: string, more = ''): string => `<input class="pg-inp" data-act-change="${esc(act)}" data-k="${esc(act)}" aria-label="${esc(label)}" value="${esc(v)}"${more}>`;
/** A typed value with what this PC has seen offered under it. */
const typed = (act: string, v: string, label: string, known: readonly string[], hint = ''): string => {
  const id = `dl-${act.replace(/[^\w]/g, '-')}`;
  return `${input(act, v, label, ` list="${id}" placeholder="${esc(hint)}"`)}<datalist id="${id}">${known.slice(0, 80).map((k) => `<option value="${esc(k)}"></option>`).join('')}</datalist>`;
};
const dot = (tone: string, t: string): string => `<span class="tone-${tone}"><i class="dot" aria-hidden="true"></i>${esc(t)}</span>`;
const isBasicName = (id: string): string => (isBasic(id) ? BASICS[id].name : id);

// ------------------------------------------------------------------------------------------------------------------------ the list

function row(f: ListRow, marked: boolean): string {
  const basic = isBasic(f.id);
  const now = f.problem ? dot('yellow', f.problem) : f.waits ? dot('yellow', 'Your change waits for a yes') : f.need || f.running ? `${f.need ? dot('yellow', `${f.need} ${f.need === 1 ? 'needs' : 'need'} you`) : ''}${f.running ? dot('blue', `${f.running} running`) : ''}` : '<span class="m">Nothing</span>';
  return [
    `<div class="fr${marked ? ' mk' : ''}" data-f="${esc(f.id)}"${basic ? '' : ' data-own'}>`,
    basic ? `<span class="ckb lk0" title="Basic flow">${icon('lock', 11)}</span>` : `<button type="button" class="ckb${marked ? ' on' : ''}" role="checkbox" aria-checked="${marked}" aria-label="Choose ${esc(f.name)}" data-act="flows-mark" data-data="${esc(f.id)}" data-k="mk-${esc(f.id)}">${icon('check', 10)}</button>`,
    `<button type="button" class="fo" data-act="flows-pick" data-data="${esc(f.id)}" data-k="o-${esc(f.id)}"><span class="ft"><b>${esc(f.name)}</b><span>${esc(f.says)}</span></span><span class="cn" aria-hidden="true">${f.uses.slice(0, 12).map((u) => `<i>${icon(iconOf(u), 12)}</i>`).join('')}</span><span class="fs">${now}</span><span class="m lr">${f.inside ? `Inside ${esc(f.inside)}` : esc(f.last)}</span></button>`,
    tog(f.id, f.on, `${f.name}, on or off`),
    `<button type="button" class="ib" data-act="flows-menu" data-data="flow|${esc(f.id)}" data-k="fm-${esc(f.id)}" aria-label="More for ${esc(f.name)}">${icon('more')}</button></div>`,
  ].join('');
}
function list(v: PageView): string {
  const hit = (f: ListRow): boolean => !v.q || `${f.name} ${f.says}`.toLowerCase().includes(v.q.toLowerCase());
  const cols = '<div class="fr fh" aria-hidden="true"><span class="ckb lk0"></span><span class="fo"><span>Flow</span><span class="cn">Steps</span><span>Now</span><span class="lr">Last run</span></span><span class="tg0">On</span><span class="ib"></span></div>';
  const [own, basic] = [v.list.filter((f) => !isBasic(f.id) && hit(f)), v.list.filter((f) => isBasic(f.id) && hit(f))];
  const line = (t: PageView['tags'][number]): string => {
    const d = tagDef(t.id)!;
    return `<div class="tg" data-tag="${t.id}"${t.id === 'blocked' ? ' title="Development solves conflicts and a branch behind its base. A block a person put there comes to you."' : ''}>${tagPill(t.id)}${t.flows.length ? `<span class="tgl">${t.flows.map((f, i) => `<span class="tgn">${i ? '<span class="m">then</span>' : ''}<button type="button" class="tgo" data-act="flows-pick" data-data="${esc(f.key)}" data-k="tg-${t.id}-${esc(f.key)}">${esc(f.title)}</button></span>`).join('')}</span>` : d.alone === 'you' ? `<button type="button" class="tgo add" data-act="flows-when" data-data="${t.id}" data-k="tg-${t.id}"><span>When this happens</span>${icon('plus', 11)}</button>` : '<span class="m">always</span>'}</div>`;
  };
  const none = v.tags.filter((t) => !t.flows.length);
  const alone = (a: 'you' | 'always' | 'wait'): PageView['tags'] => none.filter((t) => tagDef(t.id)!.alone === a);
  const old = v.old?.length ? `<section class="sg"><span class="tx"><b>${many(v.old.length, 'automation', 'automations')} of before.</b> ${v.old.some((o) => !o.left) ? 'They can become flows you open and change. What they do and when stays the same.' : ''}${v.old.filter((o) => o.left).map((o) => ` <b>${esc(o.name)}</b> stays as it is. ${esc(o.left!)}`).join('')}</span>${v.old.some((o) => !o.left) ? btn('flows-old', '', 'Make them flows') : ''}</section>` : '';
  return [
    `<div class="live hm">${old}<div class="cols"><div class="cl"><div class="sh"><h3>Yours</h3><span class="m">They choose a ticket first, from the top down</span><span class="gap"></span>`,
    v.marked.length ? `<span class="bulk"><span>${v.marked.length} chosen</span>${btn('flows-bulk', 'off', 'Switch off', 'small')}${btn('flows-bulk', 'del', 'Delete', 'small')}${btn('flows-bulk', '', 'Clear', 'small ghost')}</span>` : `<input class="pg-inp fq" data-act-change="flows-find" data-live data-k="fw-q" placeholder="Find a flow" aria-label="Find a flow" value="${esc(v.q)}">`,
    `</div><section class="fls" data-own-list>${own.length ? cols : ''}${own.map((f) => row(f, v.marked.includes(f.id))).join('') || `<p class="sub nb0">${v.q ? 'None of yours has that in it.' : 'None yet. Make a copy of a basic one, or start a new one.'}</p>`}</section>`,
    `<div class="sh"><h3>Basic</h3><span class="m">They come with J.O.B.S, and take every ticket yours do not</span></div><section class="fls">${basic.length ? cols : ''}${basic.map((f) => row(f, false)).join('') || '<p class="sub nb0">No basic flow has that in it.</p>'}</section></div>`,
    `<div class="cl"><div class="sh"><h3>What happens at each tag</h3></div><section class="tgs"><div><h4>A flow takes it</h4>${v.tags.filter((t) => t.flows.length).map(line).join('') || '<p class="sub">None does.</p>'}</div><div><h4>It comes to you</h4>${[...alone('you'), ...alone('always')].map(line).join('')}</div><div><h4>Nothing to do, it only waits</h4><div class="tgw">${alone('wait').map((t) => `<span data-tag="${t.id}">${tagPill(t.id)}</span>`).join('')}</div></div></section></div></div></div>`,
  ].join('');
}

// ------------------------------------------------------------------------------------------------------------------------ the panel of one block

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const HINT: Readonly<Record<string, string>> = { pr: 'owner/name#12', ticket: 'ABC-123', zone: 'local, or Europe/Lisbon' };
const WAITS = ['30 minutes', '2 hours', '1 day', '3 days', '7 days'];
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);
/** What this PC has seen for a field of a condition or a Split. */
const known = (id: string, o: Options): readonly string[] => FIELDS.find((x) => x.id === id)?.values ?? { label: o.labels, type: o.types, priority: o.priorities, status: o.statuses, repository: o.repos }[id] ?? [];

function conditions(f: FlowFile, id: string, o: Options): string {
  const w = f.steps[id]!.with ?? {};
  const cs = listOf(w['if']);
  const any = w['match'] === 'any';
  return `<div class="ifs">${cs.map((line, i) => {
    const c = conditionOf(line) ?? { field: 'title', op: 'contains', value: '' };
    const d = FIELDS.find((x) => x.id === c.field)!;
    const a = (k: string): string => `flows-if|${id}|${i}|${k}`;
    const val = d.values ? select(a('value'), d.values.map((x) => [x, cap(x)] as const), d.values.find((x) => x.toLowerCase() === c.value.toLowerCase()) ?? '', 'Value') : typed(a('value'), c.value, 'Value', known(d.id, o), d.id === 'title' ? '[SPIKE]' : 'Choose or write it');
    return `<div class="ifr"><span class="lbl">${i ? (any ? 'or' : 'and') : 'If'}</span>${select(a('field'), FIELDS.map((x) => [x.id, x.name] as const), c.field, 'What to look at')}${select(a('op'), d.ops.map((x) => [x, x] as const), c.op, 'How')}<span class="ifv">${val}</span>${cs.length > 1 ? ico('flows-if-del', `${id}|${i}`, 'x', 'Take this out') : '<span></span>'}</div>`;
  }).join('')}<div class="row-actions">${btn('flows-if-add', id, 'Add a condition', 'small')}${cs.length > 1 ? btn('flows-if-any', id, any ? 'All of them must fit' : 'Any of them is enough', 'small ghost') : ''}</div></div>`;
}
const chips = (act: string, id: string, all: readonly string[], on: readonly string[], draw: (x: string) => string): string => `<div class="tgp">${all.map((x) => `<button type="button" class="tgk${on.includes(x) ? ' on' : ''}" aria-pressed="${on.includes(x)}" data-act="${act}" data-data="${esc(`${id}|${x}`)}" data-k="${esc(`${act}-${x}`)}">${draw(x)}</button>`).join('')}</div>`;
const plain = (x: string): string => `<span class="pill">${esc(x)}</span>`;
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const merged = (own: readonly string[], all: readonly string[]): string[] => [...own, ...all.filter((x) => !own.some((y) => same(x, y)))].slice(0, 24);

/** The first line of a list of agents or models: no pick of its own, and what that means today. */
export const asSet = (now: string | undefined): string => (now ? `${modelName(now)}, your settings` : 'As in your settings');
function oneField(f: FlowFile, id: string, key: string, x: Field, v: PageView): string {
  const o = v.options;
  const val = f.steps[id]!.with?.[key];
  const act = `flows-set|${id}|${key}`;
  const now = words(val === undefined ? undefined : literal(val));
  const choose = (opts: readonly (readonly [string, string])[], none?: string): string => select(act, [...(none !== undefined ? [['', none] as const] : []), ...opts, ...(now && !opts.some(([k]) => k === now) ? [[now, now] as const] : [])], now, x.label);
  switch (x.kind) {
    case 'agent': return field(x.label, choose(o.agents.map((a) => [a, a] as const), asSet(o.settings?.[f.steps[id]!.use]?.agent)));
    case 'model': return field(x.label, choose(o.models.map((a) => [a, a] as const), asSet(o.settings?.[f.steps[id]!.use]?.model)));
    case 'flow': return field('Which', choose(v.list.filter((r) => r.id !== f.id && !r.problem).map((r) => [r.id, r.name] as const)));
    case 'word': return field(x.label, typed(`${act}|t`, now, x.label, key === 'label' || f.steps[id]!.with?.['when'] === 'gets a label' ? o.labels : o.statuses, 'Choose or write it'));
    case 'days': return `<div class="ff"><span>${esc(x.label)}</span></div>${chips('flows-day', id, DAYS, listOf(val), (d) => plain(cap(d)))}`;
    case 'yesno': return field(x.label, choose([['true', 'Yes'], ['false', 'No']]));
  }
  if (x.oneOf) return field(x.label, choose(x.oneOf.map((s) => [s, cap(s.replace(/-/g, ' '))] as const), x.optional ? 'Not chosen' : undefined));
  const from = sourcesFor(f, id, x);
  const ref = refOf(val);
  const hand = !['draft', 'approved', 'run', 'prs', 'tickets'].includes(x.kind);
  const source = from.length ? select(act, [...(hand || !ref ? [['', hand ? 'Written here' : 'Choose'] as const] : []), ...from.map((s) => [`=${s.step}.${s.field}`, s.label] as const)], ref ? `=${ref.step}.${ref.field}` : '', x.label) : '';
  const own = hand && !ref ? input(`${act}|t`, now, x.label, ` type="${x.kind === 'time' ? 'time' : x.kind === 'number' ? 'number' : 'text'}" placeholder="${HINT[x.kind] ?? ''}"`) : '';
  if (!source && !own) return `<p class="sub">No step before it gives "${esc(x.label)}".</p>`;
  return source ? field(x.label, source) + (own ? field('', own) : '') : field(x.label, own);
}

const problemOf = (v: OneView, id: string): string | undefined => {
  const p = v.problems.find((x) => x.includes(`(${id})`));
  return p && cap(p.replace(/^"[^"]*" \([^)]*\):? /, '').replace(/ \([a-z][\w]*\)/g, ''));
};

function blockPanel(v: PageView, o: OneView, f: FlowFile, id: string): string {
  const s = f.steps[id]!;
  const d = stepDef(s.use)!;
  const w = s.with ?? {};
  const locked = isLocked(f, id);
  const out: string[] = [];
  const mark = o.marks?.[id];
  if (mark) out.push(sec(o.marksOf ? 'In this run' : 'In this try', `<p class="bl">${dot(MARK[mark.state][0], MARK[mark.state][1])}</p>${mark.note ? `<p class="sub">${esc(mark.note)}</p>` : ''}${mark.gave ? `<pre class="gave">${esc(mark.gave)}</pre>` : ''}`));
  const bad = problemOf(o, id);
  if (bad && !o.marksOf) {
    const needs = /^Needs "([^"]+)" before it/.exec(bad);
    out.push(`<section class="decision dcompact tone-yellow pb"><p>${esc(bad)}</p>${needs ? `<div class="row-actions">${btn('flows-need', id, `Put ${esc(needs[1]!)} before it`, 'small')}</div>` : ''}</section>`);
  }
  if (!o.marksOf) {
    if (s.use === 'on.tag') {
      const tags = listOf(w['tags']);
      const about = tags.map((t) => tagDef(t)?.about)[0];
      out.push(sec('Tags', chips('flows-tag', id, START_TAGS.map((t) => t.id), tags, tagPill) + (about && START_TAGS.some((t) => t.about !== about) ? `<p class="sub">${about === 'pr' ? 'These are on pull requests.' : 'These are on tickets.'} One of the others starts the choice again.</p>` : '')));
    } else if (s.use === 'if.ticket') out.push(sec('Conditions', conditions(f, id, v.options)));
    else if (s.use === 'if.split') {
      const by = String(w['by'] ?? 'type');
      const vals = listOf(w['values']);
      out.push(sec('Split', field('By', select(`flows-set|${id}|by`, SPLIT_BY.map((b) => [b, cap(b)] as const), by, 'By')) + chips('flows-split', id, merged(vals, known(by, v.options)), vals, plain) + field('Another', input(`flows-split-add|${id}`, '', 'Another value', ' placeholder="Write it"'))));
    } else {
      const rows = Object.entries(d.in).map(([k, x]) => oneField(f, id, k, x, v));
      if (s.use === 'do.flow') rows.push(`<div class="row-actions">${btn('flows-into', id, 'Open it')}</div>`);
      if (d.effect === 'ask' && s.after) rows.push(field('Waits at most', select(`flows-after|${id}`, [...WAITS, ...(WAITS.includes(s.after) ? [] : [s.after])].map((t) => [t, t] as const), s.after, 'Waits at most')), '<p class="sub">No answer is never a yes.</p>');
      if (d.spends && !isPart(d.id) && !d.outside) rows.push(field('Credits, at most', input(`flows-most|${id}`, String(s.atMost?.credits ?? ''), 'Credits, at most', ' type="number" min="1" placeholder="No limit"')));
      if (rows.length) out.push(sec('Settings', rows.join('')));
    }
    if (d.spends && o.costs?.[id]) out.push(sec('What it used before', `<p class="sub">${esc(o.costs[id]!)}</p>`));
    if (['Work', 'Flows'].includes(d.group)) out.push(sec('When it fails', isPart(d.id) ? '<p class="sub">Three different tries, then it asks you. The other tickets go on.</p>' : '<p class="sub">It takes the way "Failed" when there is one. Without one the flow ends here and says why.</p>'));
    if (o.atStep.length) out.push(sec(o.here[id] ? 'Here now' : d.group === 'Decide' ? `${o.atStep.length} say yes now` : `${o.atStep.length} ${o.atStep.length === 1 ? 'fits' : 'fit'} now`, o.atStep.slice(0, 6).map((t) => thing(t)).join('')));
    else if (o.by && (d.effect === 'start' || d.group === 'Decide')) out.push(sec('Now', '<p class="sub">No ticket at the moment.</p>'));
  }
  const foot = o.marksOf ? '' : locked
    ? `<section class="ss lkn"><p class="sub">${icon('lock', 12)} ${'model' in d.in ? `The step stays. ${'agent' in d.in ? 'Who does it, and with which model, is' : 'Its model is'} yours to choose.` : 'This step stays as it is.'} To change the steps themselves, work in a copy.</p><div class="row-actions">${btn('flows-dup', f.id, `Make a copy of ${esc(f.name)}`, 'small')}</div></section>`
    : `<div class="row-actions pe">${d.effect === 'start' ? '' : btn('flows-swap', id, 'Replace', 'small ghost')}${d.effect === 'start' ? '' : btn('flows-twin', id, 'Duplicate', 'small ghost')}${btn('flows-del', id, 'Delete', 'small ghost')}</div>`;
  return panel(locked ? 'Basic step' : d.group === 'Person' ? 'You' : d.group, nameOf(s, (x) => v.list.find((r) => r.id === x)?.name), d.says, out.join('') + foot);
}
const panel = (small: string, title: string, says: string, body: string): string => `<aside class="sd" aria-label="${esc(title)}"><header><span class="tx"><span class="lbl">${esc(small)}</span><h2>${esc(title)}</h2><p>${esc(says)}</p></span>${ico('flows-side', '', 'x', 'Close')}</header><div class="sb" data-keep="sb">${body}</div></aside>`;

const MARK: Readonly<Record<StepMark['state'], [string, string]>> = { done: ['green', 'Done'], failed: ['red', 'Failed'], asks: ['yellow', 'Waits for you'], runs: ['blue', 'Running'], out: ['grey', 'Not reached'] };
const RUN: Readonly<Record<RunRow['state'], [string, string]>> = { done: ['green', 'Done'], failed: ['red', 'Failed'], stopped: ['grey', 'Stopped'], asks: ['yellow', 'Waits for you'], runs: ['blue', 'Running'], held: ['grey', 'Held'] };

/** What it may do by itself, and what it never does: the same words wherever a person agrees to something. */
const KIND: Readonly<Record<ReturnType<typeof mayDo>[number]['kind'], [string, string]>> = { write: ['yellow', 'Writes'], spend: ['blue', 'Uses credits'], ask: ['grey', 'Asks you'], start: ['grey', 'Starts it'], read: ['grey', 'Only reads'], local: ['grey', 'On this PC'] };
const may = (f: FlowFile): string => mayDo(f).map((m) => `<p class="bl"><i class="dot tone-${KIND[m.kind][0]}" aria-hidden="true"></i><span>${esc(m.text)}${m.kind === 'start' || m.kind === 'read' ? '' : ` <span class="m">${KIND[m.kind][1]}</span>`}</span></p>`).join('');
const NEVER = '<p class="bl"><i class="dot" aria-hidden="true"></i><span>merges, deletes, or writes on a ticket that is somebody else\'s</span></p>';

function onPanel(o: OneView, f: FlowFile): string {
  const bad = o.problems;
  return panel('Before it is on', f.name, bad.length ? 'Something is missing first.' : 'This is what you say yes to.', [
    bad.length ? sec('Missing', bad.map((b) => `<p class="bl tone-yellow"><i class="dot" aria-hidden="true"></i><span>${esc(b.replace(/ \([a-z]\w*\)/g, ''))}</span></p>`).join('')) : '',
    o.by ? sec(Object.values(f.steps).some((s) => s.use === 'on.tag') ? 'It takes now' : 'Ones like these start it', o.takes.slice(0, 8).map((t) => thing(t)).join('') || '<p class="sub">No ticket at the moment.</p>') : '',
    o.others.length ? sec('Another flow of yours takes', o.others.slice(0, 5).map((t) => thing(t)).join('')) : '',
    sec('By itself it', may(f)),
    o.without.length ? sec('It goes without', o.without.map((w) => `<p class="bl"><i class="dot tone-yellow" aria-hidden="true"></i><span>${esc(w)}</span></p>`).join('')) : '',
    sec('It never', NEVER),
    `<div class="row-actions pe">${btn('flows-agree', o.id, isBasic(o.id) || o.changed ? 'Agree and use it' : 'Switch it on', 'primary', bad.length ? ' disabled' : '')}</div>`,
  ].join(''));
}

function details(o: OneView, f: FlowFile): string {
  const basic = isBasic(f.id);
  const lim = (k: keyof Limits, label: string, v: number | undefined, more: string): string => field(label, input(`flows-limit|${k}`, String(v ?? ''), label, ` type="number" min="1" ${more}`));
  const runs = o.runs.slice(0, 12).map((r) => `<div class="rn"><button type="button" class="tc" data-act="flows-look" data-data="${esc(r.run)}" data-k="r-${esc(r.run)}" title="${esc([RUN[r.state][1], r.note].filter(Boolean).join('. '))}"><i class="dot tone-${RUN[r.state][0]}" aria-hidden="true"></i><span class="tt">${esc(r.about || r.when)}</span><span class="m">${esc(r.credits ? many(Math.ceil(r.credits), 'credit', 'credits') : r.when)}</span></button>${['asks', 'runs', 'held'].includes(r.state) ? btn('flows-stop', r.run, 'Stop', 'small ghost') : ''}</div>`).join('');
  return panel(basic ? 'Basic flow' : o.from ? `Your copy of ${isBasicName(o.from)}` : 'Your flow', f.name, basic ? 'Its steps are locked. Choose each agent and model, and add steps before or after.' : f.about ?? 'Every step of it is yours to change.', [
    sec('Settings', [
      basic ? '' : field('Name', input('flows-name', f.name, 'Name', ' maxlength="120"')),
      lim('atOnce', 'Tickets at a time', f.limits.atOnce, 'max="10" placeholder="3"'),
      lim('creditsPerDay', 'Credits a day', f.limits.creditsPerDay, 'placeholder="No limit"'),
      lim('runsPerHour', 'Starts an hour', f.limits.runsPerHour, 'max="60"'),
      field('The same one again', select('flows-limit|again', [['skip', 'Leave the new one'], ['replace', 'Replace the old one']], f.limits.again, 'The same one again')),
    ].join('')),
    sec('Lately', runs || '<p class="sub">It has not run yet.</p>'),
    o.usedBy.length ? sec('Runs as a block in', `<div class="row-actions">${o.usedBy.map((x) => btn('flows-pick', x.key, esc(x.title), 'small')).join('')}</div>`) : '',
    `<div class="row-actions pe">${btn('flows-save', '', 'Export', 'small ghost')}${btn('flows-copy', '', 'Copy the text', 'small ghost')}${btn('flows-dup', f.id, 'Make a copy', 'small ghost')}${basic ? (o.own || o.changed ? btn('flows-reset', f.id, 'Back to the original', 'small ghost') : '') : `${o.from ? btn('flows-reset', f.id, `Start again from ${esc(isBasicName(o.from))}`, 'small ghost') : ''}${btn('flows-remove', f.id, 'Delete', 'small ghost')}`}</div>`,
  ].join(''));
}

// ------------------------------------------------------------------------------------------------------------------------ one flow on its canvas

const STARTS = ['on.tag', 'on.ticket', 'on.time', 'on.by-hand'];
const empty = (): string => `<div class="em"><h2>What starts it?</h2><div class="emg">${STARTS.map((u) => `<button type="button" class="emb" data-act="flows-use" data-data="${u}" data-k="e-${u}"><i class="ni">${icon(iconOf(u), 15)}</i><span><b>${esc(stepDef(u)!.name)}</b><span>${esc(stepDef(u)!.says)}</span></span></button>`).join('')}</div><p class="sub">Or begin with one that works</p><div class="row-actions emr">${READY_MADE.map((f) => btn('flows-start-with', f.id, esc(f.name), 'small', ` title="${esc(f.about ?? '')}"`)).join('')}${btn('flows-tour', '', 'Learn by doing', 'small')}</div>${btn('flows-chat', '', `${icon('talk', 13)} Say it in your words instead`, 'ghost')}</div>`;

/** "Learn by doing": four small steps on a flow of one's own. Each is done by doing it; nothing here moves by reading. */
export const TOUR: readonly (readonly [string, string])[] = [
  ['Try it on what is there now', 'Press Try it. It reads your real list, and writes and tells nothing.'],
  ['Change a setting', 'Press the first block and choose another time.'],
  ['Add a step', 'Press the plus after the last block and choose Notify me.'],
  ['Switch it on', 'Use the switch at the top, read what it may do, and agree.'],
];
export const TOUR_FLOW = 'morning-list';

function oneFlow(v: PageView, o: OneView): string {
  const f = o.flow;
  const crumbs = [`<button type="button" class="cr1" data-act="flows-home" data-k="fw-home">${icon('back', 12)}Flows</button>`, ...o.trail.map((t) => `<button type="button" class="cr1" data-act="flows-up" data-data="${esc(t.key)}" data-k="up-${esc(t.key)}">${esc(t.title)}</button>`)].join('<span class="sl">/</span>');
  if (!f) return `<div class="on1"><div class="bar"><nav class="crs" aria-label="Where you are">${crumbs}</nav></div><div class="live"><section class="card"><h2>This file cannot be used as it is</h2>${o.problems.slice(0, 8).map((p) => `<p class="sub">${esc(p)}</p>`).join('')}<div class="row-actions">${btn('flows-open-file', o.id, 'Open the file', 'primary')}${btn(isBasic(o.id) ? 'flows-reset' : 'flows-remove', o.id, isBasic(o.id) ? 'Use the original' : 'Delete this flow', 'ghost')}</div></section></div></div>`;
  const basic = isBasic(f.id);
  const has = Object.keys(f.steps).length > 0;
  const ready = !o.problems.length;
  const id = o.sel.length === 1 ? o.sel[0]! : undefined;
  const side = o.side === 'on' ? onPanel(o, f) : o.side === 'details' ? details(o, f) : id && f.steps[id] && o.side === 'block' ? blockPanel(v, o, f, id) : '';
  const hand = Object.values(f.steps).some((s) => s.use === 'on.time' || (s.use === 'on.by-hand' && (!s.with?.['about'] || s.with['about'] === 'nothing')));
  const P = o.proposal;
  const tour = o.tour !== undefined ? (o.tour >= TOUR.length ? (['Your first flow is on', 'It is yours to keep, change or switch off.'] as const) : TOUR[o.tour]!) : undefined;
  const top = P
    ? `<section class="pp decision tone-yellow" role="region" aria-label="Proposal"><i class="dot" aria-hidden="true"></i><span class="tx"><b>J.O.B.S Flow proposes:</b> ${esc(P.says)}</span>${btn('flows-keep', '', 'Keep it', 'primary')}${btn('flows-discard', '', 'Discard', 'ghost')}</section>`
    : o.marksOf ? `<section class="pp decision tone-blue" role="status"><i class="dot" aria-hidden="true"></i><span class="tx"><b>A run, ${esc(o.marksOf)}</b></span>${btn('flows-look', '', 'Back to the flow')}</section>`
      : tour ? `<section class="pp decision tone-blue" role="status" aria-label="Learn by doing"><i class="dot" aria-hidden="true"></i><span class="tx"><b>${o.tour! >= TOUR.length ? '' : `${o.tour! + 1} of ${TOUR.length}. `}${esc(tour[0])}.</b> ${esc(tour[1])}</span>${o.tour! >= TOUR.length ? btn('flows-tour-end', '', 'Close', 'primary') : btn('flows-tour-skip', '', 'Skip') + btn('flows-tour-end', '', 'Leave', 'ghost')}</section>`
        : o.changed ? `<section class="pp decision tone-yellow" role="status"><i class="dot" aria-hidden="true"></i><span class="tx"><b>You changed it.</b> ${o.on || basic ? 'It works the way it did until you use your version.' : 'It is off until you agree to what it does now.'}</span>${btn('flows-side', 'on', 'Use my version', 'primary', ready ? '' : ' disabled title="Something is missing in it"')}${btn('flows-orig', '', 'Go back', 'ghost')}</section>` : '';
  const dock = o.sel.length > 1 ? `<span class="dt">${o.sel.length} blocks</span>${btn('flows-group', '', 'Make them a flow', 'small')}${btn('flows-del', o.sel.join(','), 'Delete', 'small ghost')}`
    : o.lit ? `<span class="dt">The way of <b class="mono">${esc(o.lit.thing.key)}</b></span><span class="tt">${esc(o.lit.thing.title)}</span><span class="m">${esc(o.lit.why)}</span>${btn('flows-light', '', 'Done', 'small')}`
      : o.tried ? `<span class="dt">Tried on ${o.tried.of}: ${o.tried.go.length ? `${o.tried.go.length} ${o.tried.go.length === 1 ? 'goes' : 'go'} in` : 'none goes in'}. Nothing was changed.</span><span class="dl2">${o.tried.go.slice(0, 6).map((t) => thing(t)).join('')}</span>${btn('flows-clear', '', 'Done', 'small')}`
        : o.marks && !o.marksOf ? `<span class="dt">Tried. Only reading was real, nothing was written.</span>${btn('flows-clear', '', 'Done', 'small')}`
          : Object.keys(o.here).length ? `<span class="dt">On it now</span><span class="dl2">${[...new Set(Object.values(o.here).flatMap((h) => h.keys))].slice(0, 8).map((k) => thing({ key: k, title: '' })).join('')}</span>` : '';
  const bad = Object.fromEntries(Object.keys(f.steps).flatMap((s) => ((p) => (p && !o.marksOf ? [[s, p]] : []))(problemOf(o, s))));
  const loose = o.problems.filter((p) => !Object.keys(f.steps).some((s) => p.includes(`(${s})`)) && has);
  const view: CanvasView = {
    ...(v.options.settings ? { inSettings: v.options.settings } : {}),
    flow: f, links: o.links, at: o.at, sel: o.sel, flowName: (x) => v.list.find((r) => r.id === x)?.name, bad, here: o.here, ro: !!o.marksOf || !!P,
    ...(o.lit ? { lit: o.lit.ids } : {}), ...(P ? { fresh: P.fresh, changed: P.changed } : {}),
    ...(o.marks ? { marks: Object.fromEntries(Object.entries(o.marks).map(([k, m]) => [k, { tone: `mk tone-${MARK[m.state][0]}`, word: MARK[m.state][1] }])) } : {}),
  };
  return [
    `<div class="on1"><div class="bar"><nav class="crs" aria-label="Where you are">${crumbs}<span class="sl">/</span>${basic ? `<b class="nmb">${esc(f.name)}</b><span class="bsc">${icon('lock', 11)}Basic</span>` : `<input class="nmi" data-act-change="flows-name" data-k="fw-nm" aria-label="Name" maxlength="120" size="${Math.max(8, Math.min(40, f.name.length))}" value="${esc(f.name)}">`}</nav>`,
    `<span class="bt"><span class="ud">${ico('flows-undo', '', 'undo', 'Undo, Ctrl+Z', o.undo ? '' : ' disabled')}${ico('flows-redo', '', 'redo', 'Redo, Ctrl+Y', o.redo ? '' : ' disabled')}</span>${btn('flows-side', 'details', 'Details', 'ghost')}${basic ? btn('flows-dup', f.id, 'Make a copy') : ''}${has ? btn('flows-try', '', o.trying ? 'Trying' : 'Try it', '', ready && !o.trying ? ' title="Nothing is written and no credits are used"' : ' disabled title="Something is missing in it"') : ''}${hand ? btn('flows-run', '', 'Run it now', '', ready && !o.changed ? '' : ' disabled') : o.fits && has ? btn('flows-menu', `on|${f.id}`, 'Run it now', '', ready && !o.changed && o.fits.n ? '' : ` disabled title="${!ready ? 'Something is missing in it' : o.changed ? 'Use your version first, or go back' : `No ${o.fits.about === 'pr' ? 'pull request' : 'ticket'} meets its conditions now`}"`) : ''}${has ? `<span class="onw"><span>${o.on ? 'On' : 'Off'}</span>${tog(f.id, o.on, 'On or off')}</span>` : ''}</span></div>`,
    `<div class="cv" data-k="cv" data-flow="${esc(f.id)}" tabindex="-1" aria-label="The flow, drawn">${has ? drawCanvas(view) : ''}<i class="bx"></i>${has ? '' : empty()}${top}`,
    loose.length && !top ? `<section class="pp decision tone-yellow" role="status"><i class="dot" aria-hidden="true"></i><span class="tx">${esc(loose[0]!.replace(/ \([a-z]\w*\)/g, ''))}</span></section>` : '',
    has ? `<div class="cz">${ico('flows-zoom', 'out', 'minus', 'Smaller')}<span class="zn">100%</span>${ico('flows-zoom', 'in', 'plus', 'Larger')}${ico('flows-zoom', 'fit', 'fit', 'Show all of it')}${ico('flows-tidy', '', 'tidy', 'Tidy up')}</div>` : '',
    `${dock ? `<div class="dk">${dock}</div>` : ''}${side}</div></div>`,
  ].join('');
}

// ------------------------------------------------------------------------------------------------------------------------ bring one in

function bringIn(i: NonNullable<PageView['imp']>): string {
  const what = i.flow ? `<section class="ss"><h3 class="lbl">What it is</h3><p><b>${esc(i.flow.name)}</b>${i.flow.about ? ` <span class="sub">${esc(i.flow.about)}</span>` : ''}</p>${may(i.flow)}</section><div class="row-actions">${btn('flows-import-add', '', 'Add it, switched off', 'primary')}</div>` : i.text.trim() ? i.problems.slice(0, 8).map((p) => `<p class="bl tone-red" role="alert"><i class="dot" aria-hidden="true"></i><span>${esc(p)}</span></p>`).join('') : '';
  return `<div class="on1"><div class="bar"><nav class="crs" aria-label="Where you are"><button type="button" class="cr1" data-act="flows-home" data-k="fw-home">${icon('back', 12)}Flows</button><span class="sl">/</span><b class="nmb">Bring in a flow</b></nav></div><div class="live"><section class="card imp"><p class="sub">Paste the text of a flow file, or choose the file. You see what it may do before you add it.</p><textarea class="imt mono" data-act-change="flows-import-text" data-k="fw-imp" aria-label="The flow file" spellcheck="false">${esc(i.text)}</textarea><div class="row-actions">${btn('flows-import-file', '', 'Choose a file')}${btn('flows-import-check', '', 'Check it', 'ghost')}</div>${what}</section></div></div>`;
}

// ------------------------------------------------------------------------------------------------------------------------ what opens above the page

export function overlays(v: Pick<PageView, 'pick' | 'menu' | 'toast'>): string {
  const p = v.pick;
  const m = v.menu;
  return [
    p ? `<div class="pk menu" role="dialog" aria-label="${esc(p.title)}"><input class="pg-inp" data-pick-find data-k="fw-pq" placeholder="${esc(p.title)}" aria-label="Find a block"><div class="pkl" data-keep="pkl">${p.groups.map((g) => `<div class="pkg"><div class="lbl mlbl">${esc(g.title)}</div>${g.items.map((c) => `<button type="button" class="pki" data-act="flows-use" data-data="${esc(c.data)}" data-k="pi-${esc(g.title)}-${esc(c.data)}"${c.off ? ' disabled' : ''}><i class="ni">${icon(c.icon)}</i><span><b>${esc(c.name)}</b><span>${esc(c.off ?? c.says)}</span></span></button>`).join('')}</div>`).join('')}<p class="sub pkn" hidden>Nothing like that. Try another word.</p></div></div>` : '',
    m ? `<div class="menu cm" role="menu" aria-label="${esc(m.title || 'Menu')}">${m.title ? `<div class="lbl mlbl">${esc(m.title)}</div>` : ''}${m.items.map((i) => (i ? `<button type="button" class="mi${i.on ? ' on' : ''}" role="menuitem" data-act="${esc(i.act ?? '')}" data-data="${esc(i.data ?? '')}"${i.off ? ` disabled title="${esc(i.off)}"` : ''}>${i.tag ? tagPill(i.tag) : `<span>${esc(i.label)}</span>`}${i.key ? `<span class="go">${esc(i.key)}</span>` : i.on ? `<span class="ck">${icon('check', 12)}</span>` : ''}</button>` : '<div class="hr"></div>')).join('')}</div>` : '',
    v.toast ? `<div class="tst" role="status"><span>${esc(v.toast.text)}</span>${v.toast.act ? btn(v.toast.act, v.toast.data ?? '', esc(v.toast.label ?? 'Undo'), 'small') : ''}</div>` : '',
  ].join('');
}

export function renderPage(v: PageView): string {
  return `<div class="fx"><div class="fxp">${v.view === 'import' ? bringIn(v.imp ?? { text: '', problems: [] }) : v.view === 'one' && v.one ? oneFlow(v, v.one) : list(v)}</div>${overlays(v)}</div>`;
}

/** The two pages of Flow and its own buttons, in the bar at the top. */
export function renderFlowTabs(flows: boolean): string {
  const tab = (act: string, on: boolean, label: string): string => `<button type="button" role="tab" aria-selected="${on}" class="${on ? 'on' : ''}" data-act="${act}" data-k="${act}">${label}</button>`;
  // in a narrow editor, with the chat beside it, only the icon stays: the name is then in the tooltip
  const top = (act: string, i: string, label: string, cls = ''): string => btn(act, '', `${icon(i, 13)}<span>${label}</span>`, `fxb${cls}`, ` title="${label}" aria-label="${label}"`);
  return `<div class="fxtabs" role="tablist" aria-label="Flow">${tab('flows-close', !flows, 'Work')}${tab('flows-open', flows, 'Flows')}</div>${top('flows-chat', 'talk', 'Ask J.O.B.S Flow', ' ask')}${flows ? top('flows-new', 'plus', 'New flow') + top('flows-import', 'bring', 'Bring one in', ' ghost') : ''}`;
}

/** Flows to begin with: whole, and each shows another part of what a flow can do. */
export const READY_MADE: readonly FlowFile[] = (() => {
  const make = (id: string, name: string, about: string, ...uses: [string, Record<string, Value>?][]): FlowFile => {
    let f: FlowFile = { jobsFlow: 1, id, name, about, steps: {}, links: [], limits: { again: 'skip', runsPerHour: 10 } };
    let last: string | undefined;
    for (const [use, w] of uses) {
      const r = addStep(f, use, last ? { after: last, way: waysOf(f.steps[last]!, stepDef(f.steps[last]!.use)!)[0]! } : undefined);
      f = w ? { ...r.flow, steps: { ...r.flow.steps, [r.id]: { ...r.flow.steps[r.id]!, with: { ...r.flow.steps[r.id]!.with, ...w } } } } : r.flow;
      last = r.id;
    }
    return f;
  };
  return [
    make('morning-list', 'Morning list', 'What waits for you in Jira and GitHub, every weekday at nine. Free.', ['on.time'], ['get.my-work'], ['tell.inbox']),
    make('standup-notes', 'Standup notes', 'What you did since yesterday, ready before the meeting. Free.', ['on.time', { at: '09:15' }], ['get.standup', { period: 'since-yesterday' }], ['tell.notify']),
    make('small-ones', 'Pick up the small ones', 'Takes a low ticket nobody has, moves it on the board and develops it.', ['on.tag', { tags: ['ready'] }], ['if.ticket', { if: ['priority is Low', 'assigned to is nobody'] }], ['write.assign-me'], ['write.move', { to: 'In Progress' }], ['do.flow', { flow: 'development' }]),
    make('spikes', 'Spikes', 'Develops a ticket with [SPIKE] in its title, and tells you.', ['on.tag', { tags: ['ready'] }], ['if.ticket', { if: ['title contains [SPIKE]'] }], ['do.flow', { flow: 'development' }], ['tell.notify', { text: 'A spike is ready to read.' }]),
    make('review-when-opened', 'Review when opened', 'Drafts a review of each new pull request and shows it to you. What you approve is posted, word for word.', ['on.pr-opened'], ['do.review-draft'], ['ask.show-text'], ['write.post-review']),
  ];
})();

/** A question of a flow, as the cockpit's own yellow card. A draft can be changed before the yes: what is approved is what goes on. */
export function renderFlowAsk(a: { run: string; step: string; flow: string; about: string; question: string; draft?: string; again?: boolean }): string {
  const data = (way: string): string => `${a.run}|${a.step}|${way}`;
  const buttons = a.again ? [['yes', 'Run it again'], ['no', 'Leave it']] : a.draft !== undefined ? [['approved', 'Approve this text'], ['notNow', 'Not now']] : [['yes', 'Yes'], ['no', 'No']];
  return [
    `<section class="decision tone-yellow fw-ask" aria-label="A flow asks"><p class="dl"><i class="dot" aria-hidden="true"></i><span class="lbl tl">${esc([a.flow, a.about].filter(Boolean).join(' · '))}</span></p><p class="dq">${esc(a.question)}</p>`,
    a.draft !== undefined ? `<textarea class="fw-draft" data-act-change="flows-words|${esc(`${a.run}|${a.step}`)}" data-k="fw-d-${esc(a.run)}" aria-label="The text">${esc(a.draft)}</textarea>` : '',
    `<p class="row-actions">${buttons.map(([w, label], i) => btn('flows-answer', data(w!), label!, i ? 'ghost' : 'primary')).join('')}</p></section>`,
  ].join('');
}
/** Every tag with the flows that start with it: the person's in their order, and then the basic one. */
export const tagsOf = (flows: readonly { id: string; name: string; on: boolean; flow?: FlowFile }[]): PageView['tags'] => TAGS.map((t) => ({
  id: t.id,
  flows: [...flows.filter((f) => !isBasic(f.id)), ...BASIC_IDS.flatMap((id) => flows.filter((f) => f.id === id))].filter((f) => f.on && f.flow && ((f.id === 'development' && DEV_ANSWERS.includes(t.id)) || Object.values(f.flow.steps).some((s) => s.use === 'on.tag' && listOf(s.with?.['tags']).includes(t.id)))).map((f) => ({ key: f.id, title: f.name })),
}));
/** The defs a chosen step may be replaced with or followed by are worked out in edit.ts; this only names one. */
export const pickItem = (d: StepDef, data = d.id): PickItem => ({ data, name: d.name, says: d.says, icon: iconOf(d.id) });
