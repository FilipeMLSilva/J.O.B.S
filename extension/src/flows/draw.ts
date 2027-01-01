// A flow as blocks and wires (the canvas the person approved on 1 January 2027). Where each block stands, how each wire runs and what is drawn on them.
// Pure: it gives HTML for the page script (client.ts), which only moves, zooms and drags what stands here. A block a person moved stays where they put it.

import { esc } from '../cockpit/focus.js';
import { conditionOf, tagDef, wayName, waysOf } from './facts.js';
import { refOf } from './file.js';
import { ICONS } from './icons.js';
import { isBasic, isLocked, isPart } from './lines.js';
import { stepDef } from './steps.js';
import type { FlowFile, FlowStep, Link, StepDef, Value } from './types.js';

export const W = 172;
export const H = 62;
const GX = 52;
const GY = 50;
type Point = readonly [number, number];
export type Spots = Readonly<Record<string, { x: number; y: number }>>;

export const svg = (d: string, s = 14): string => `<svg width="${s}" height="${s}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const icon = (name: string, s = 14): string => svg(ICONS[name] ?? '', s);
const ICON_OF: Readonly<Record<string, string>> = {
  'on.tag': 'tag', 'on.ticket': 'ticket', 'on.ticket-assigned': 'ticket', 'on.pr-opened': 'pr', 'on.time': 'clock', 'on.by-hand': 'hand', 'on.editor-opened': 'page',
  'if.ticket': 'if', 'if.split': 'split', 'do.flow': 'flow', 'do.fix': 'fix', 'do.review-draft': 'eye', 'do.check-ticket': 'check',
  'get.my-work': 'list', 'get.standup': 'page', 'get.docs': 'book', 'get.archive': 'search',
  'write.assign-me': 'person', 'write.move': 'move', 'write.label': 'label', 'write.unlabel': 'label', 'write.flag': 'flag', 'write.comment': 'talk', 'write.post-review': 'talk',
  'tell.notify': 'bell', 'tell.inbox': 'list', 'tell.report': 'page', 'ask.go-on': 'talk', 'ask.show-text': 'page',
  'dev.research': 'search', 'dev.planning': 'list', 'dev.development': 'code', 'dev.tests': 'test', 'dev.self-review': 'eye', 'dev.checks': 'check', 'dev.docs': 'book', 'dev.commit-push': 'up', 'dev.pr': 'pr', 'dev.people': 'people', 'dev.merge': 'pr',
  'review.read': 'eye', 'review.verdict': 'talk', 'address.research': 'search', 'address.weigh': 'split', 'address.change': 'code', 'address.checks': 'check', 'address.push': 'up', 'address.reply': 'talk', 'refine.research': 'search', 'refine.write': 'pen', 'refine.stage': 'list',
};
export const iconOf = (use: string): string => ICON_OF[use] ?? 'flow';
const GROUP_CLASS: Readonly<Record<string, string>> = { 'Look up': 'Look' };
const words = (v: Value | undefined): string => (v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v));
const list = (v: Value | undefined): string[] => (Array.isArray(v) ? [...v] : []);
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** The agent and the model a step uses when the flow names none, by step: what the Agents page and the settings say. */
export type InSettings = Readonly<Record<string, { agent?: string; model: string }>>;
/** "claude-sonnet-5.5" and "Claude Sonnet 5.5" are both "Sonnet 5.5". */
export const modelName = (m: string): string => m.replace(/^claude[- ]/i, '').split(/[- ]/).map(cap).join(' ');

/** What a block shows under its name, and the setting a press on it changes right there. */
export function briefOf(s: FlowStep, flowName: (id: string) => string | undefined, set?: InSettings): string {
  const w = s.with ?? {};
  const fixed = (k: string): string => (refOf(w[k]) ? '' : words(w[k]));
  switch (s.use) {
    case 'on.tag': return list(w['tags']).map((t) => tagDef(t)?.name ?? t).join(', ') || 'Choose a tag';
    case 'on.ticket': return cap([words(w['when']).replace(/^is /, ''), words(w['value'])].filter(Boolean).join(' ')) || 'Choose what changes';
    case 'on.time': return `${words(w['at']) || 'Choose a time'}${list(w['days']).join() === 'mon,tue,wed,thu,fri' ? ', weekdays' : list(w['days']).length ? `, ${words(w['days'])}` : ', every day'}`;
    case 'on.by-hand': return w['about'] && w['about'] !== 'nothing' ? `With ${words(w['about'])}` : 'When you press Run';
    case 'if.ticket': return cap(list(w['if']).map((l) => ((c) => (c ? `${c.field === 'title' ? 'has' : `${c.field} ${c.op}`} ${c.value || '…'}` : l))(conditionOf(l))).join(w['match'] === 'any' ? ' or ' : ', ')) || 'Add a condition';
    case 'if.split': return words(w['by']) ? `By ${words(w['by'])}` : 'Choose what it goes by';
    case 'do.flow': return 'A flow as one block';
    case 'write.move': return fixed('to') ? `To ${fixed('to')}` : 'Choose a status';
    case 'write.label': return fixed('label') ? `Put on ${fixed('label')}` : 'Choose a label';
    case 'write.unlabel': return fixed('label') ? `Take off ${fixed('label')}` : 'Choose a label';
    case 'write.assign-me': return 'If it is nobody\'s';
    case 'ask.go-on': return fixed('question') || 'Your question';
    case 'dev.merge': return 'Always you';
  }
  const d = stepDef(s.use);
  if (d && ('agent' in d.in || 'model' in d.in)) return [words(w['agent']) || (set?.[s.use]?.agent ?? ''), modelName(words(w['model']) || (set?.[s.use]?.model ?? ''))].filter(Boolean).join(', ') || 'As in your settings';
  return { 'write.post-review': 'On GitHub', 'dev.research': 'Ticket, code, docs', 'dev.checks': 'Build, lint, criteria', 'dev.docs': 'What it touches', 'dev.commit-push': 'Its own branch', 'dev.pr': 'Asks the reviewers', 'dev.people': 'Waits, repairs', 'review.verdict': 'Comment or approve', 'address.research': 'Comments, code, ticket', 'address.weigh': 'Change or answer', 'address.change': 'Only what holds up', 'address.checks': 'Before it leaves', 'address.push': 'Same pull request', 'address.reply': 'What, or why not', 'refine.research': 'Ticket and code', 'refine.write': 'As a comment', 'refine.stage': 'Label off' }[s.use]
    ?? (d?.effect === 'start' ? 'Starts it' : d?.effect === 'write' ? 'In Jira' : d?.group === 'Tell' ? 'On this PC' : d?.spends ? 'Uses credits' : 'Only reads');
}
export const nameOf = (s: FlowStep, flowName: (id: string) => string | undefined): string => (s.use === 'do.flow' ? flowName(words(s.with?.['flow'])) ?? 'Run a flow' : stepDef(s.use)?.name ?? s.use);

const defOf = (f: FlowFile, id: string): StepDef => stepDef(f.steps[id]!.use)!;
/** The ways a person draws a wire from. That a part of a line failed is the run's own matter: it tries again and then asks. */
export const openWays = (f: FlowFile, id: string): readonly string[] => {
  const d = defOf(f, id);
  const all = waysOf(f.steps[id]!, d);
  return isPart(d.id) ? all.filter((w) => w === 'then') : all;
};

// ----------------------------------------------------------------------------------------------------------------------- where they stand

/** Columns follow the longest way from the start, rows follow the ways apart; one long line folds to the width. */
export function layout(f: FlowFile, links: readonly Link[], width = 1400): Spots {
  const ids = Object.keys(f.steps);
  const col: Record<string, number> = {};
  const row: Record<string, number> = {};
  const depth = (id: string, seen: readonly string[] = []): number => (col[id] ??= Math.max(0, ...links.filter((l) => l.to === id && !seen.includes(l.from)).map((l) => depth(l.from, [...seen, id]) + 1)));
  ids.forEach((id) => depth(id));
  let max = -1;
  const place = (id: string, r: number): void => {
    if (row[id] !== undefined) return;
    row[id] = r;
    max = Math.max(max, r);
    let first = true;
    for (const way of waysOf(f.steps[id]!, defOf(f, id))) {
      for (const l of links.filter((x) => x.from === id && x.way === way)) {
        if (row[l.to] === undefined) place(l.to, first ? r : max + 1);
        first = false;
      }
      first = false;
    }
  };
  for (const id of [...ids.filter((i) => defOf(f, i).effect === 'start'), ...ids.filter((i) => !links.some((l) => l.to === i)), ...ids]) if (row[id] === undefined) place(id, max + 1);
  const n = Math.max(0, ...Object.values(col)) + 1;
  const fit = Math.max(3, Math.floor((width - 60) / (W + GX)));
  const lines = n > fit ? Math.ceil(n / fit) : 1;
  const per = Math.ceil(n / lines);
  const at: Record<string, { x: number; y: number }> = {};
  let y = 0;
  for (let k = 0; k < lines; k++) {
    const mine = ids.filter((i) => Math.floor(col[i]! / per) === k);
    const rows = [...new Set(mine.map((i) => row[i]!))].sort((a, b) => a - b);
    for (const id of mine) {
      const own = f.at?.[id];
      at[id] = own ? { x: own[0], y: own[1] } : { x: (col[id]! % per) * (W + GX), y: y + rows.indexOf(row[id]!) * (H + GY) };
    }
    y += rows.length * (H + GY) + 20;
  }
  // where a person moved blocks, one without a place of its own stands after the one it comes from, and never on another
  const free = ids.filter((id) => !f.at?.[id]).sort((a, b) => col[a]! - col[b]!);
  if (free.length < ids.length) {
    const put = ids.filter((id) => f.at?.[id]);
    for (const id of free) {
      const from = links.find((l) => l.to === id && put.includes(l.from));
      if (from) at[id] = { x: at[from.from]!.x + W + GX, y: at[from.from]!.y };
      const spot = at[id]!;
      while (put.some((o) => Math.abs(at[o]!.x - spot.x) < W + 8 && Math.abs(at[o]!.y - spot.y) < H + 8)) spot.y += H + GY;
      put.push(id);
    }
  }
  return at;
}

const portY = (f: FlowFile, id: string, way: string): number => {
  const w = openWays(f, id);
  return (H * (Math.max(0, w.indexOf(way)) + 1)) / (w.length + 1);
};
function bend(pts: readonly Point[], r = 12): string {
  const near = (a: Point, b: Point): Point => {
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const k = Math.min(r, l / 2) / l;
    return [Math.round((a[0] + (b[0] - a[0]) * k) * 10) / 10, Math.round((a[1] + (b[1] - a[1]) * k) * 10) / 10];
  };
  const mid = pts.slice(1, -1).map((c, i) => `L${near(c, pts[i]!)}Q${c} ${near(c, pts[i + 2]!)}`);
  return `M${pts[0]}${mid.join('')}L${pts.at(-1)}`;
}
/** A wire: its path, where its plus stands, and where its word stands. */
export function wire(f: FlowFile, at: Spots, l: Link): { d: string; mid: Point; word: Point } {
  const [a, b] = [at[l.from]!, at[l.to]!];
  const [x1, y1, x2, y2] = [a.x + W, Math.round(a.y + portY(f, l.from, l.way)), b.x, b.y + H / 2];
  if (x2 < x1 + 8) {
    const ym = b.y > a.y + H ? a.y + H + (b.y - a.y - H) / 2 : b.y + H + 24;
    return { d: bend([[x1, y1], [x1 + 20, y1], [x1 + 20, ym], [x2 - 20, ym], [x2 - 20, y2], [x2, y2]]), mid: [(x1 + x2) / 2, ym], word: [x1 + 14, y1 - 10] };
  }
  if (Math.abs(y1 - y2) < 1) return { d: `M${x1},${y1}L${x2},${y2}`, mid: [(x1 + x2) / 2, y1], word: [x1 + 5, y1 - 11] };
  const xm = x1 + Math.min(30, (x2 - x1) / 2);
  return { d: bend([[x1, y1], [xm, y1], [xm, y2], [x2, y2]]), mid: [x2 - x1 > W ? xm + 30 : (x1 + x2) / 2 + 5, y2], word: [x1 + 5, Math.min(y1, y2) - 11] };
}

// ------------------------------------------------------------------------------------------------------------------------------ the drawing

export interface CanvasView {
  inSettings?: InSettings;
  flow: FlowFile;
  links: readonly Link[];
  at: Spots;
  sel: readonly string[];
  flowName(id: string): string | undefined;
  /** Why a block is not finished, by block. */
  bad?: Readonly<Record<string, string>>;
  /** Tickets and pull requests on each block now. */
  here?: Readonly<Record<string, { keys: readonly string[]; need: boolean }>>;
  /** One ticket's way through it, or a try's: everything else steps back. */
  lit?: ReadonlySet<string>;
  /** What a proposal adds or changes. */
  fresh?: ReadonlySet<string>;
  changed?: ReadonlySet<string>;
  /** A run or a try: how each block ended. */
  marks?: Readonly<Record<string, { tone: string; word: string }>>;
  /** Nothing can be changed on it now. */
  ro?: boolean;
}

/** Behind the steps that came with a basic flow: one band for each line of them, so it shows at a glance what stays. */
function bands(f: FlowFile, at: Spots): string {
  if (!isBasic(f.id)) return '';
  const by = new Map<number, number[]>();
  for (const id of Object.keys(f.steps)) if (isLocked(f, id)) by.set(at[id]!.y, [...(by.get(at[id]!.y) ?? []), at[id]!.x]);
  return [...by].map(([y, x], i) => `<i class="bd" style="left:${Math.min(...x) - 14}px;top:${y - 14}px;width:${Math.max(...x) - Math.min(...x) + W + 28}px;height:${H + 28}px">${i ? '' : `<span>${icon('lock', 11)}The basic steps</span>`}</i>`).join('');
}

/** May something go here? A basic flow takes steps only before its first and after its last. */
const room = (f: FlowFile, l: Link): boolean => !(isLocked(f, l.from) && isLocked(f, l.to)) || defOf(f, l.from).effect === 'start';

export function drawCanvas(v: CanvasView): string {
  const { flow: f, links, at } = v;
  const ids = Object.keys(f.steps);
  const wayOf = (id: string, w: string): string => (w === 'then' || w === 'done' ? '' : wayName(f.steps[id]!, w));
  const taken = (id: string, w: string): boolean => links.some((l) => l.from === id && l.way === w);
  const wires = links.map((l) => ({ l, w: wire(f, at, l), on: v.lit?.has(l.from) && v.lit.has(l.to), fresh: v.fresh?.has(l.from) || v.fresh?.has(l.to) }));
  const loose = v.ro ? [] : ids.flatMap((id) => {
    const ways = openWays(f, id);
    return ways.flatMap((w, i) => {
      if (taken(id, w) || (v.lit && i > 0) || (isPart(f.steps[id]!.use) && isBasic(f.id) && f.steps[id]!.use !== f.steps[lastPart(f)]?.use)) return [];
      const [x, y] = [at[id]!.x + W, Math.round(at[id]!.y + portY(f, id, w))];
      const low = at[id]!.y + H + 6 + 22 * i;
      return [i ? { id, w, d: bend([[x, y], [x + 10 + 6 * (ways.length - i), y], [x + 10 + 6 * (ways.length - i), low], [x + 34, low]]), px: x + 44, py: low, wx: x + 58, wy: low } : { id, w, d: `M${x},${y}L${x + 26},${y}`, px: x + 36, py: y, wx: x + 5, wy: y - 11 }];
    });
  });
  const node = (id: string): string => {
    const s = f.steps[id]!;
    const d = defOf(f, id);
    const here = v.here?.[id];
    const bad = v.bad?.[id];
    const mark = v.marks?.[id];
    const name = nameOf(s, v.flowName);
    const brief = mark?.word ?? briefOf(s, v.flowName, v.inSettings);
    const cls = ['nd', `g-${GROUP_CLASS[d.group] ?? d.group}`, v.sel.includes(id) && 'sel', isLocked(f, id) && 'lk', bad && 'bad', v.lit && (v.lit.has(id) ? 'lit' : 'dim'), (v.fresh?.has(id) || v.changed?.has(id)) && 'fresh', mark?.tone].filter(Boolean).join(' ');
    const set = !v.ro && !v.lit && quickField(s);
    return [
      `<div class="${cls}" data-n="${esc(id)}" data-k="n-${esc(id)}" tabindex="0" role="button" aria-pressed="${v.sel.includes(id)}" aria-label="${esc(`${name}, ${brief}${bad ? `. ${bad}` : ''}${here ? `. ${here.keys.length === 1 ? '1 ticket' : `${here.keys.length} tickets`} here` : ''}`)}" style="left:${at[id]!.x}px;top:${at[id]!.y}px">`,
      `<i class="ni">${icon(iconOf(s.use), 15)}</i><span class="nt"><b>${esc(name)}</b>${set ? `<button type="button" class="np" tabindex="-1" data-act="flows-menu" data-data="${esc(`quick|${id}|${set}`)}" data-k="q-${esc(id)}" title="Change it here">${esc(brief)}</button>` : `<span class="nb">${esc(brief)}</span>`}</span>`,
      v.fresh?.has(id) ? '<em class="nw">New</em>' : v.changed?.has(id) ? '<em class="nw">Changed</em>' : '',
      bad ? `<em class="nx tone-yellow" title="${esc(bad)}">!</em>` : '',
      here && !v.lit ? `<em class="nc ${here.need ? 'tone-yellow' : 'tone-blue'}" title="${esc(here.keys.join(', '))}">${here.keys.length}</em>` : '',
      v.ro ? '' : openWays(f, id).map((w) => `<i class="po"${isLocked(f, id) && taken(id, w) ? ' hidden' : ''} data-port="${esc(`${id}|${w}`)}" style="top:${Math.round(portY(f, id, w))}px" title="Drag to connect"></i>`).join(''),
      '</div>',
    ].join('');
  };
  const [xs, ys] = [ids.map((i) => at[i]!.x), ids.map((i) => at[i]!.y)];
  const box = ids.length ? [Math.min(...xs) - 30, Math.min(...ys) - 40, Math.max(...xs) + W + 110, Math.max(...ys) + H + 110] : [0, 0, 400, 200];
  const size = `style="left:${box[0]}px;top:${box[1]}px" width="${box[2]! - box[0]!}" height="${box[3]! - box[1]!}" viewBox="${box[0]} ${box[1]} ${box[2]! - box[0]!} ${box[3]! - box[1]!}"`;
  return [
    `<div class="wd" data-box="${box.join(' ')}">${bands(f, at)}<svg class="ws" ${size} aria-hidden="true">`,
    wires.map(({ l, w, on, fresh }) => `<path class="hit" data-l="${esc(`${l.from}|${l.way}|${l.to}`)}" d="${w.d}"/><path class="wr${on ? ' on' : v.lit ? ' dim' : ''}${fresh ? ' fresh' : ''}" data-w="${esc(`${l.from}|${l.way}|${l.to}`)}" d="${w.d}"/>`).join(''),
    loose.map((o) => `<path class="wr stub" d="${o.d}"/>`).join(''),
    '</svg>',
    ids.map(node).join(''),
    wires.map(({ l, w }) => {
      const word = wayOf(l.from, l.way);
      const more = v.ro || v.lit || !room(f, l) ? '' : `<button type="button" class="pl" style="left:${w.mid[0]}px;top:${w.mid[1]}px" data-act="flows-add" data-data="${esc(`${l.from}|${l.way}|${l.to}`)}" data-k="p-${esc(`${l.from}-${l.way}-${l.to}`)}" aria-label="Put a block between ${esc(nameOf(f.steps[l.from]!, v.flowName))} and ${esc(nameOf(f.steps[l.to]!, v.flowName))}">${icon('plus', 10)}</button>`;
      return `${word ? `<span class="wy" style="left:${w.word[0]}px;top:${w.word[1]}px">${esc(word)}</span>` : ''}${more}`;
    }).join(''),
    v.lit ? '' : loose.map((o) => `${wayOf(o.id, o.w) ? `<span class="wy" style="left:${o.wx}px;top:${o.wy}px">${esc(wayOf(o.id, o.w))}</span>` : ''}<button type="button" class="pl end" style="left:${o.px}px;top:${o.py}px" data-act="flows-add" data-data="${esc(`${o.id}|${o.w}`)}" data-k="p-${esc(`${o.id}-${o.w}`)}" aria-label="Add a block after ${esc(nameOf(f.steps[o.id]!, v.flowName))}${wayOf(o.id, o.w) ? `, on ${esc(wayOf(o.id, o.w))}` : ''}">${icon('plus', 10)}</button>`).join(''),
    '<svg class="ws tmp" aria-hidden="true"><path class="wr on"/></svg></div>',
  ].join('');
}
const lastPart = (f: FlowFile): string => Object.keys(f.steps).filter((id) => isLocked(f, id)).at(-1) ?? '';

/** The setting that matters most, changed on the block itself: one with a list to choose from. */
export function quickField(s: FlowStep): string | undefined {
  const d = stepDef(s.use);
  if (!d) return undefined;
  for (const k of ['model', 'tags', 'flow']) if (k in d.in) return k;
  return Object.entries(d.in).find(([, x]) => x.oneOf && !x.optional)?.[0] ?? (s.use === 'on.time' ? undefined : Object.entries(d.in).find(([, x]) => x.kind === 'word')?.[0]);
}
