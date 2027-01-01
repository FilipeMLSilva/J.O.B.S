// What the buttons of the Flows page do, and what it shows. A flow that is off is changed in its own file; one that is ON, and each basic one, keeps working
// as it was, and the person's version waits beside it until they agree to it. Nothing goes on without the consent, and the consent is for exactly what it listed.
// Free of `vscode`.

import type { Recipe } from '../automations/model.js';
import { addStep, connect, copyOf, flowId, removeStep, setLimits, setStep, setValue, startId, stays, stepsFor, swap, toFlow, twin, whyNot, type Place } from './edit.js';
import { conditionLine, conditionOf, FIELDS, mainOf, SPLIT_BY, START_TAGS, startFits, startsWith, tagDef, walk, wayName, waysOf, type Facts } from './facts.js';
import { iconOf, layout, nameOf } from './draw.js';
import { checkFlow, consentMark, DEFAULT_LIMITS, FLOW_VERSION, parseFlow, writeFlow } from './file.js';
import { added, BASIC_IDS, BASICS, isBasic, isLocked, isPart, leftOut, type BasicId, type DevExtra } from './lines.js';
import { recipeToFlow } from './migrate.js';
import { asSet, overlays, pickItem, READY_MADE, renderFlowAsk, renderPage, tagsOf, TOUR_FLOW, type MenuItem, type OneView, type Options, type PageView, type RunRow, type Side, type StepMark, type Thing } from './page.js';
import type { SeenFlow } from './agentTools.js';
import { develops, placeKey, placesOf, type Drawn, type WorkRow } from './places.js';
import type { FlowRunner } from './runner.js';
import { startOf, type KeptRun, type RunStore } from './runs.js';
import type { FlowShelf, ShelfFlow } from './shelf.js';
import { ended, stateOf, valuesFor, type RunState } from './state.js';
import { stepDef } from './steps.js';
import { tryOut, type TryPorts } from './tryOut.js';
import type { Field, FlowFile, FlowStep, Value, StepDef } from './types.js';

/** The flows of this window, as the automations start them: the cockpit only looks and presses. */
export interface FlowsDesk {
  shelf: FlowShelf;
  runs: RunStore;
  runner: Pick<FlowRunner, 'runNow' | 'answer' | 'stop' | 'heldBecause' | 'carryOn' | 'onTags' | 'startOn' | 'onEvent' | 'byHand'>;
  tryOut: TryPorts;
  notYet: ReadonlySet<string>;
  /** A notice or a feed line of a development, between two of its steps. */
  tell?(x: DevExtra, key: string, run: string): Promise<void>;
  /** What a step that uses credits cost in the person's own past runs, in words. Absent: nothing of its kind is recorded. */
  cost?(def: StepDef): string | undefined;
  /** A flow went on or off, or may have: what runs with VS Code closed follows at once. */
  changed?(): void;
  /** The automations of before, while there are any. */
  old?: { list(): readonly Recipe[]; setPaused(id: string, paused: boolean): Promise<void>; remove(id: string): Promise<void> };
}

/** A ticket or a pull request J.O.B.S knows now, with the tags it has and what a condition may ask of it. */
export interface Known extends Thing {
  about: 'ticket' | 'pr';
  /** The ticket a pull request belongs to. */
  ticket?: string;
  tags: readonly string[];
  facts: Facts;
}
/** What the queue knows, as far as the page needs it. */
export interface World {
  things: readonly Known[];
  rows: readonly WorkRow[];
  options: Options;
}
const NO_WORLD: World = { things: [], rows: [], options: { agents: [], models: [], statuses: [], labels: [], types: [], priorities: [], repos: [] } };

export interface PagePorts {
  desk(): FlowsDesk | undefined;
  /** The person started a flow of theirs on it, which has these tags: Flow gives it to no other. */
  handed?(key: string, tags: readonly string[], flow: string): Promise<void>;
  /** Undefined: this window has not read Jira and GitHub yet. */
  world?(): World | undefined;
  /** Opens the chat of J.O.B.S Flow, about this flow when there is one. */
  chat?(flow: string | undefined): Promise<void>;
  copy(text: string): Promise<void>;
  /** Saves it where the person says; the path, or undefined when they did not. */
  saveAs(name: string, text: string): Promise<string | undefined>;
  /** The text of a file the person chooses. */
  choose(): Promise<string | undefined>;
  openFile(path: string): Promise<void>;
  changed(): void;
  now(): number;
}

const MAX_UNDO = 50;
const text = (v: Value | undefined): string => (v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v));
const listOf = (v: Value | undefined): string[] => (Array.isArray(v) ? [...v] : []);
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();
const toggled = (l: readonly string[], x: string): string[] => (l.some((y) => same(x, y)) ? l.filter((y) => !same(x, y)) : [...l, x]);
/** What usually comes after a step, first in the list of blocks. */
const NEXT: Readonly<Record<string, readonly string[]>> = {
  'on.ticket': ['if.ticket', 'write.label', 'tell.notify'], 'on.ticket-assigned': ['if.ticket', 'do.check-ticket', 'do.flow|development'],
  'on.pr-opened': ['do.review-draft', 'tell.notify'], 'on.time': ['get.my-work', 'get.standup'], 'if.ticket': ['do.flow|development', 'write.assign-me', 'write.label'], 'if.split': ['do.flow|development', 'write.label', 'tell.notify'],
  'get.my-work': ['tell.inbox', 'tell.notify'], 'get.standup': ['tell.notify', 'tell.report'], 'do.review-draft': ['ask.show-text'], 'ask.show-text': ['write.post-review', 'write.comment'],
  'write.assign-me': ['write.move', 'do.flow|development'], 'write.move': ['do.flow|development', 'tell.notify'], 'do.flow': ['tell.notify', 'write.label', 'write.move'],
};
/** After a start with a tag: a condition, and the basic flow that answers this tag when no other one does. */
const afterTags = (tags: readonly string[]): string[] => {
  const own = BASIC_IDS.filter((id) => listOf(BASICS[id].steps['start']!.with?.['tags']).some((t) => tags.includes(t)));
  return ['if.ticket', ...(own.length ? own : tags.some((t) => tagDef(t)?.about === 'pr') ? [] : (['development'] as const)).map((id) => `do.flow|${id}`)];
};
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What a person typed or chose, as the field keeps it. `typed` text that begins with "=" is a text, not a connection. */
export function valueOf(f: Field | undefined, raw: string, typed: boolean): Value | undefined {
  const s = raw.trim();
  if (!s) return undefined;
  if (!typed) return f?.kind === 'yesno' && !s.startsWith('=') ? s === 'true' : s;
  if (f?.kind === 'number') return Number.isFinite(Number(s)) ? Number(s) : s;
  if (f?.kind === 'days') return s.toLowerCase().split(/[\s,;]+/).filter(Boolean).map((d) => d.slice(0, 3));
  return s.startsWith('=') ? `=${s}` : s;
}

const when = (at: number, now: number): string => {
  const d = new Date(at);
  const clock = d.toTimeString().slice(0, 5);
  return d.toDateString() === new Date(now).toDateString() ? clock : `${d.getDate()} ${d.toLocaleString('en', { month: 'short' })} ${clock}`;
};

/** The tags that may stand beside the ones a start has: of tickets, or of pull requests. */
const tagsFor = (s: FlowStep): readonly { id: string; name: string }[] => ((first) => START_TAGS.filter((t) => !first || t.about === first.about))(tagDef(listOf(s.with?.['tags'])[0] ?? ''));

type Spot = Place | { loose: readonly [number, number] } | { swap: string };
type Open = { kind: string; data: string };
interface Gone {
  flow: FlowFile;
  on: boolean;
}

export class FlowsPage {
  private isOpen = false;
  private rows: ShelfFlow[] = [];
  private mine = new Map<string, FlowFile>();
  private kept: KeptRun[] = [];
  private view: PageView['view'] = 'list';
  private id: string | undefined;
  /** The flows it was opened from, one inside the other. */
  private trail: string[] = [];
  private sel: string[] = [];
  private side: Side | undefined;
  private add: Spot | undefined;
  private menu: Open | undefined;
  private lit: string | undefined;
  private tried: { of: number; go: Thing[] } | undefined;
  private looked: string | undefined;
  private marks: { of: string; marks: Record<string, StepMark> } | undefined;
  private trying = false;
  private q = '';
  private marked: string[] = [];
  private width = 1400;
  /** "Learn by doing": the flow it is done on, and how far. It lives as long as the window. */
  private tour: { id: string; at: number } | undefined;
  /** The mark of what the consent on the page lists. */
  private consent: string | undefined;
  private past = new Map<string, { back: FlowFile[]; on: FlowFile[] }>();
  private imp: PageView['imp'];
  private toast: PageView['toast'];
  private gone: Gone[] = [];
  /** What J.O.B.S Flow proposes, and what stood there before. Nothing of it counts until the person keeps it. */
  private offer: { id: string; says: string; flow: FlowFile } | undefined;
  private words = new Map<string, string>();
  private reading: Promise<void> | undefined;
  private doing: Promise<unknown> = Promise.resolve();

  constructor(private readonly p: PagePorts) {}

  get open(): boolean {
    return this.isOpen;
  }

  /** Reads the flows and their runs again; the page is drawn from what was read last. */
  refresh(): Promise<void> {
    this.reading ??= (async () => {
      const d = this.p.desk();
      if (!d) return;
      const rows: ShelfFlow[] = [...(await d.shelf.all()), ...(await d.shelf.basics())];
      const mine = new Map<string, FlowFile>();
      for (const r of rows) {
        const f = await d.shelf.draft(r.id);
        if (f) mine.set(r.id, f);
      }
      this.kept = await d.runs.all();
      [this.rows, this.mine] = [rows, mine];
      this.marked = this.marked.filter((id) => rows.some((r) => r.id === id));
      if (this.view === 'one' && !rows.some((r) => r.id === this.id)) this.home();
    })().finally(() => (this.reading = undefined));
    return this.reading;
  }

  private row(id = this.id): ShelfFlow | undefined {
    return this.rows.find((r) => r.id === id);
  }
  /** What is on the page for this flow. */
  private shown(r: ShelfFlow): FlowFile | undefined {
    return this.mine.get(r.id) ?? r.draft;
  }
  private check(f: FlowFile): { links: ShelfFlow['links']; problems: string[] } {
    const c = checkFlow(f, stepDef);
    const no = this.p.desk()?.notYet ?? new Set<string>();
    return {
      links: c.links,
      problems: [...c.problems, ...Object.entries(f.steps).flatMap(([id, s]) => {
        if (no.has(s.use)) return [`"${stepDef(s.use)!.name}" (${id}) cannot run in a flow yet.`];
        const inner = s.use === 'do.flow' ? String(s.with?.['flow'] ?? '') : '';
        return inner && !this.row(inner) ? [`"Run a flow" (${id}): that flow is not here any more.`] : inner === f.id ? [`"Run a flow" (${id}): a flow cannot run itself.`] : [];
      })],
    };
  }
  private nameOf(id: string): string | undefined {
    const r = this.row(id);
    return r && (this.shown(r)?.name ?? r.id);
  }
  private usedBy(id: string): ShelfFlow[] {
    return this.rows.filter((r) => r.id !== id && Object.values(this.shown(r)?.steps ?? {}).some((s) => s.use === 'do.flow' && s.with?.['flow'] === id));
  }
  /** The flow that works, or the one that is drawn when it does not. */
  readonly find = (id: string): Drawn | undefined => {
    const r = this.row(id);
    const flow = r?.flow ?? r?.draft;
    return flow && { flow, links: checkFlow(flow, stepDef).links };
  };
  /** The flows by name and order, as the Work page groups by them. */
  get flows(): readonly ShelfFlow[] {
    return this.rows;
  }
  get keptRuns(): readonly KeptRun[] {
    return this.kept;
  }

  // ------------------------------------------------------------------------------------------------------------------------ runs

  private stateOfRun(r: KeptRun): RunState | undefined {
    const c = checkFlow(r.flow, stepDef);
    return c.flow ? stateOf(c.flow, c.links, r.lines, stepDef) : undefined;
  }
  private runRow(r: KeptRun): RunRow {
    const s = this.stateOfRun(r);
    const start = startOf(r);
    const held = this.p.desk()?.runner.heldBecause(r.run);
    const over = s?.over;
    const bad = [...r.lines].reverse().find((l) => l.t === 'end' && l.way === 'failed');
    const credits = r.lines.reduce((n, l) => n + (l.t === 'end' ? (l.credits ?? 0) : 0), 0);
    const title = text(start.given['title']);
    const note = over ? (bad?.t === 'end' && over.how !== 'done' && bad.note) || over.note : held;
    return {
      run: r.run, when: when(start.at, this.p.now()),
      about: [start.subject, title].filter(Boolean).join(' · ') || { time: 'Started by its time', late: 'Started late: this PC was off', event: 'Started by what happened', hand: 'You ran it', flow: 'Started by another flow' }[start.why],
      state: over ? over.how : s && Object.keys(s.asks).length ? 'asks' : held ? 'held' : 'runs',
      ...(note ? { note } : {}), ...(credits ? { credits } : {}),
    };
  }
  private marksOfRun(r: KeptRun): Record<string, StepMark> {
    const s = this.stateOfRun(r);
    if (!s) return {};
    return Object.fromEntries(Object.keys(r.flow.steps).map((id): [string, StepMark] => {
      const end = [...r.lines].reverse().find((l) => l.t === 'end' && l.step === id);
      const gave = text(Object.values(s.given[id] ?? {})[0]);
      const st = s.steps[id]!;
      const state: StepMark['state'] = s.ways[id] === 'failed' ? 'failed' : st === 'done' ? 'done' : s.over ? 'out' : st === 'asks' ? 'asks' : st === 'runs' ? 'runs' : 'out';
      return [id, { state, ...(end?.t === 'end' && end.note ? { note: end.note } : {}), ...(gave ? { gave: gave.slice(0, 4000) } : {}) }];
    }));
  }

  /** The questions that wait, the oldest first. They are shown above everything else, in whatever mode the cockpit is. */
  private questions(): { run: string; step: string; flow: string; about: string; question: string; draft?: string; again?: boolean }[] {
    return [...this.kept].sort((a, b) => startOf(a).at - startOf(b).at).flatMap((r) => {
      const s = this.stateOfRun(r);
      if (!s || s.over || ended(s)) return [];
      const at = { run: r.run, flow: r.flow.name, about: startOf(r).subject ?? '' };
      return Object.values(s.asks).filter((a) => a.again || a.until === undefined || a.until > this.p.now()).map((a) => {
        const def = stepDef(r.flow.steps[a.step]!.use)!;
        const v = valuesFor(r.flow, a.step, s.given);
        if (a.again) return { ...at, step: a.step, question: `Run "${def.name}" again? ${a.note ?? ''}`.trim(), again: true };
        if (def.id === 'ask.show-text') return { ...at, step: a.step, question: 'Is this text right?', draft: this.words.get(`${r.run}|${a.step}`) ?? text(v['text']) };
        return { ...at, step: a.step, question: text(v['question']) || def.name };
      });
    });
  }
  get asks(): number {
    return this.questions().length;
  }
  asksHtml(): string {
    return this.questions().slice(0, 3).map(renderFlowAsk).join('');
  }


  // ------------------------------------------------------------------------------------------------------------------------ the page

  private world(): World {
    return this.p.world?.() ?? NO_WORLD;
  }
  /** Which block of this flow a ticket stands on. Inside another flow it is the block that runs that one. */
  private blockAt(f: FlowFile, place: string): string | undefined {
    const ids = Object.keys(f.steps);
    if (place === 'start') return startId(f);
    return ids.find((id) => placeKey(f, id) === place) ?? ids.find((id) => f.steps[id]!.use === 'do.flow' && ((d) => d && placesOf(d, this.find, [f.id]).some((p) => p.key === place))(this.find(String(f.steps[id]!.with?.['flow']))));
  }
  /** What this flow would start on now, whatever another flow does with it. */
  private startsOn(f: FlowFile): Known[] {
    const s = f.steps[startId(f) ?? ''];
    if (!s) return [];
    const all = this.world().things;
    if (s.use === 'on.tag') return all.filter((t) => t.tags.some((x) => startsWith(f, x)));
    return s.use === 'on.pr-opened' ? all.filter((t) => t.about === 'pr') : s.use === 'on.ticket' || s.use === 'on.ticket-assigned' ? all.filter((t) => t.about === 'ticket') : [];
  }
  private goesIn(f: FlowFile): Known[] {
    const { links } = this.check(f);
    return this.startsOn(f).filter((t) => walk(f, links, t.facts, stepDef).does);
  }
  /**
   * What is missing for this flow to be run on it by hand. Undefined: nothing. The same conditions that start it alone, looked at when the list is shown and again at
   * the click. A flow of the person's has to be on, or open on the page (`here`): what it does was agreed to there, or is in front of them.
   */
  private notOn(r: ShelfFlow, t: Known, here = false): string | undefined {
    const f = r.flow;
    const name = this.nameOf(r.id) ?? r.id;
    const s = f?.steps[startId(f) ?? ''];
    const c = f && this.check(f);
    if (!f || !s || c!.problems.length) return `Something is missing in "${name}".`;
    if (!r.on && !isBasic(r.id) && !here) return `"${name}" is off.`;
    const need = mainOf(s, stepDef(s.use)!);
    if (!need || !startFits(s, stepDef(s.use)!, t) || (need === 'ticket' && t.about === 'pr' && !t.ticket)) return `"${name}" does not start on ${t.key} as it is now.`;
    if (this.kept.some((k) => k.flow.id === r.id && startOf(k).subject === t.key && !k.lines.some((l) => l.t === 'over'))) return `"${name}" is at work on it already.`;
    if (t.about === 'ticket' && develops(f, this.find) && this.world().rows.some((x) => x.key === t.key)) return `${t.key} is being worked on already.`;
    return walk(f, c!.links, t.facts, stepDef).does ? undefined : `${t.key} does not meet the conditions of "${name}".`;
  }
  /** The flows a ticket could go through now, with those for its pull requests. */
  private flowsFor(key: string): { r: ShelfFlow; t: Known }[] {
    const all = this.world().things;
    const on = [...all.filter((t) => t.key === key), ...all.filter((t) => t.about === 'pr' && t.ticket === key)];
    return on.flatMap((t) => this.rows.filter((r) => !this.notOn(r, t)).map((r) => ({ r, t })));
  }
  private async runOn(d: FlowsDesk, id: string, key: string): Promise<void> {
    const r = this.row(id);
    const t = this.world().things.find((x) => x.key === key);
    if (!r?.flow) return;
    if (!t) return this.say(`It did not start. J.O.B.S does not see ${key} in your lists now.`);
    const ticket = t.about === 'ticket' ? t.key : t.ticket;
    const no = this.notOn(r, t, this.view === 'one' && this.row()?.id === id) ?? (await d.runner.runNow(id, { ...(ticket ? { ticket } : {}), ...(t.about === 'pr' ? { pr: t.key } : {}), title: t.title }));
    if (no) return this.say(`It did not start. ${no}`);
    if (!isBasic(id)) await this.p.handed?.(t.key, t.tags, id);
    this.say(`"${this.nameOf(id)}" has ${t.key}. It goes before new tickets.`, { act: 'flows-show', data: `${id}|${t.key}`, label: 'Show it' });
  }
  /** Of those, the ones a flow of the person's above this one takes first. */
  private takenBefore(f: FlowFile): Map<string, string> {
    const out = new Map<string, string>();
    if (!f.steps[startId(f) ?? '']?.use.startsWith('on.tag')) return out;
    const here = this.goesIn(f);
    for (const r of this.rows) {
      if (r.id === f.id) break;
      if (isBasic(r.id) || !r.on || !r.flow) continue;
      for (const t of this.goesIn(r.flow)) if (!out.has(t.key) && here.some((x) => x.key === t.key)) out.set(t.key, r.flow.name);
    }
    return out;
  }

  private listView(): Pick<PageView, 'list' | 'tags'> {
    const rows = this.world().rows;
    return {
      list: this.rows.map((r) => {
        const f = this.shown(r);
        const runs = this.kept.filter((k) => k.flow.id === r.id);
        const at = Math.max(0, ...runs.map((k) => startOf(k).at));
        const mine = rows.filter((x) => x.flow === r.id);
        const c = f ? this.check(f) : { links: [], problems: r.problems };
        const inside = f && !startId(f) ? this.usedBy(r.id)[0] : undefined;
        return {
          id: r.id, name: f?.name ?? r.id, on: r.on, uses: f ? Object.values(f.steps).map((s) => s.use) : [],
          says: f?.about ?? (f ? placesOf({ flow: f, links: c.links }, this.find).slice(1, 6).map((p) => p.name).join(', ') || 'Nothing in it yet' : 'This file cannot be read'),
          need: mine.filter((x) => x.state === 'need' || x.state === 'merge').length, running: mine.filter((x) => x.state === 'run').length,
          last: at ? when(at, this.p.now()) : mine.length ? 'Now' : isBasic(r.id) ? '' : 'Not yet',
          ...(c.problems.length ? { problem: f && !Object.keys(f.steps).length ? 'Empty' : `${c.problems.length} missing` } : {}),
          ...(f && this.isChanged(r, f) ? { waits: true } : {}), ...(inside ? { inside: this.nameOf(inside.id)! } : {}),
        };
      }),
      tags: tagsOf(this.rows.map((r) => ({ id: r.id, name: this.nameOf(r.id)!, on: r.on, ...(r.flow ? { flow: r.flow } : {}) }))),
    };
  }
  /** The person's version differs from the one that works. */
  private isChanged(r: ShelfFlow, f: FlowFile): boolean {
    return ((r.on || isBasic(r.id)) && this.mine.has(r.id) && !!r.flow && consentMark(f) !== consentMark(r.flow)) || r.changed;
  }

  private oneView(r: ShelfFlow): OneView {
    const own = this.shown(r);
    const look = this.kept.find((k) => k.run === this.looked);
    const offer = this.offer?.id === r.id && !look ? this.offer : undefined;
    const f = look?.flow ?? offer?.flow ?? own;
    const c = f ? this.check(f) : { links: [], problems: r.problems };
    const past = this.past.get(r.id);
    const w = this.world();
    const runs = this.kept.filter((k) => k.flow.id === r.id).sort((a, b) => startOf(b).at - startOf(a).at);
    const here: Record<string, { keys: string[]; need: boolean }> = {};
    if (f && !look && !offer)
      for (const x of w.rows.filter((q) => q.flow === r.id)) {
        const at = this.blockAt(f, x.place);
        if (!at) continue;
        const h = (here[at] ??= { keys: [], need: false });
        h.keys.push(x.key);
        h.need ||= x.state === 'need' || x.state === 'merge';
      }
    const known = new Map(w.things.map((t) => [t.key, t]));
    const named = (k: string): Thing => known.get(k) ?? { key: k, title: w.rows.find((x) => x.key === k)?.title ?? '' };
    const before = f ? this.takenBefore(f) : new Map<string, string>();
    const sel = this.sel.filter((id) => f?.steps[id]);
    const step = sel.length === 1 ? f!.steps[sel[0]!]! : undefined;
    const decides = step && ((d) => d.effect === 'start' || d.group === 'Decide')(stepDef(step.use)!);
    const atStep = !f || !step || look ? [] : decides ? this.startsOn(f).filter((t) => ((p) => p.ids.includes(sel[0]!) && (stepDef(step.use)!.effect === 'start' || p.ids.some((id) => c.links.some((l) => l.from === sel[0] && l.way === 'yes' && l.to === id))))(walk(f, c.links, t.facts, stepDef))) : (here[sel[0]!]?.keys ?? []).map(named);
    const lit = this.lit && f ? this.way(f, c.links, this.lit) : undefined;
    const names = f && step?.use === 'on.tag';
    this.learn();
    const marks = look ? this.marksOfRun(look) : this.marks?.of === r.id ? this.marks.marks : undefined;
    const first = f?.steps[startId(f) ?? ''];
    const main = first && mainOf(first, stepDef(first.use)!);
    return {
      id: r.id, ...(f ? { flow: f } : {}), ...(main ? { fits: { about: main, n: w.things.filter((t) => !this.notOn(r, t, true)).length } } : {}), links: c.links, at: f ? layout(f, c.links, this.width) : {}, problems: look ? [] : c.problems, on: r.on,
      changed: !!own && !offer && this.isChanged(r, own), own: r.own === true, ...(f?.from ? { from: f.from } : {}),
      undo: !!past?.back.length, redo: !!past?.on.length, trail: this.trail.map((id) => ({ key: id, title: this.nameOf(id) ?? id })),
      sel, ...(this.side && !offer && (this.side !== 'block' || sel.length === 1) ? { side: this.side } : {}), here,
      ...(lit ? { lit } : {}), ...(this.tried ? { tried: this.tried } : {}), runs: runs.slice(0, 40).map((k) => this.runRow(k)),
      ...(marks ? { marks } : {}), ...(look ? { marksOf: [startOf(look).subject, when(startOf(look).at, this.p.now())].filter(Boolean).join(', ') } : {}),
      ...(f && !look ? { costs: this.costs(f) } : {}), ...(this.trying ? { trying: true } : {}),
      takes: f ? this.goesIn(f).filter((t) => !before.has(t.key)) : [], others: [...before].map(([k, by]) => ({ ...named(k), by })), without: f ? leftOut(f, c.links) : [],
      atStep, usedBy: this.usedBy(r.id).map((x) => ({ key: x.id, title: this.nameOf(x.id)! })),
      ...(offer && own ? { proposal: { says: offer.says, fresh: new Set(Object.keys(offer.flow.steps).filter((id) => !own.steps[id])), changed: new Set(Object.keys(offer.flow.steps).filter((id) => own.steps[id] && JSON.stringify(own.steps[id]) !== JSON.stringify(offer.flow.steps[id]))) } } : {}),
      ...(this.tour?.id === r.id ? { tour: this.tour.at } : {}), ...(names || (f && Object.values(f.steps).some((s) => s.use.startsWith('on.') && !['on.time', 'on.by-hand', 'on.editor-opened'].includes(s.use))) ? { by: 'thing' } : {}),
    };
  }
  /** The way one ticket goes through a flow, and why it ends where it ends. */
  private way(f: FlowFile, links: ShelfFlow['links'], key: string): OneView['lit'] {
    const row = this.world().rows.find((x) => x.key === key && x.flow === f.id);
    const t = this.world().things.find((x) => x.key === key);
    const thing = t ?? { key, title: row?.title ?? '' };
    const all = t ? walk(f, links, t.facts, stepDef) : { ids: Object.keys(f.steps), does: true };
    const at = row && this.blockAt(f, row.place);
    if (at) return { thing, ids: new Set(all.ids.includes(at) ? all.ids.slice(0, all.ids.indexOf(at) + 1) : [...all.ids, at]), why: row.caption };
    if (t && !this.startsOn(f).some((x) => x.key === key)) return { thing, ids: new Set(), why: 'It does not start this flow: it has none of its tags now' };
    const first = this.takenBefore(f).get(key);
    const stops = all.ids.find((id) => stepDef(f.steps[id]!.use)!.group === 'Decide');
    return { thing, ids: new Set(all.ids), why: !all.does ? `Not taken: "${stops ? nameOf(f.steps[stops]!, (x) => this.nameOf(x)) : 'its start'}" lets it go` : first ? `"${first}" takes it first` : 'It would go this way' };
  }

  private pageView(): PageView {
    const r = this.view === 'one' ? this.row() : undefined;
    const was = this.p.desk()?.old?.list().map((o) => ((m) => ({ name: o.name, ...('left' in m ? { left: m.left } : {}) }))(recipeToFlow(o)));
    return {
      view: this.view === 'one' && !r ? 'list' : this.view, ...this.listView(), q: this.q, marked: this.marked, options: this.world().options,
      ...(r ? { one: this.oneView(r) } : {}), ...(this.imp ? { imp: this.imp } : {}), ...this.above(), ...(was?.length ? { old: was } : {}),
    };
  }
  /** What opens above the page: the list of blocks, a menu, the line that says what happened. */
  private above(): Pick<PageView, 'pick' | 'menu' | 'toast'> {
    const pick = this.add && this.pickView();
    const menu = this.menu && this.menuView(this.menu);
    return { ...(pick ? { pick } : {}), ...(menu ? { menu } : {}), ...(this.toast ? { toast: this.toast } : {}) };
  }
  html(): string {
    return renderPage(this.pageView());
  }
  /** The same, above the Work page. */
  over(): string {
    const h = this.isOpen ? '' : overlays(this.above());
    return h && `<div class="fx">${h}</div>`;
  }

  /** The blocks that may go here; one that cannot says why. */
  private pickView(): PageView['pick'] {
    const r = this.row();
    const f = r && this.shown(r);
    const at = this.add;
    if (!f || !at) return undefined;
    const place = 'after' in at ? at : undefined;
    const swapped = 'swap' in at ? f.steps[at.swap] : undefined;
    const start = !startId(f);
    const others = this.rows.filter((x) => x.id !== f.id && x.flow && startId(x.flow));
    const no = (d: StepDef): string | undefined => (place ? whyNot(f, d, place) : undefined);
    const offered = stepsFor(f).filter((d) => d.id !== 'do.flow' && d.id !== swapped?.use && (d.effect === 'start') === start && !(swapped && isPart(d.id)) && !(isPart(d.id) && no(d)));
    const item = (d: StepDef): NonNullable<PageView['pick']>['groups'][number]['items'][number] => ((why) => ({ ...pickItem(d), ...(why ? { off: why } : {}) }))(no(d));
    const flow = (x: ShelfFlow): ReturnType<typeof pickItem> => ({ data: `do.flow|${x.id}`, name: x.flow!.name, says: x.flow!.about ?? 'One of your flows, as one block', icon: 'flow' });
    const groups = start ? [] : [{ title: 'Flows', items: others.map(flow) }];
    for (const d of offered) ((g) => (g ? g.items.push(item(d)) : groups.push({ title: d.group, items: [item(d)] })))(groups.find((g) => g.title === d.group));
    const all = groups.flatMap((g) => g.items);
    const before = place ? f.steps[place.after] : undefined;
    const next = (before?.use === 'on.tag' ? afterTags(listOf(before.with?.['tags'])) : (NEXT[before?.use ?? ''] ?? [])).flatMap((id) => all.find((i) => i.data === id && !('off' in i && i.off)) ?? []);
    return { title: swapped ? 'Replace with' : start ? 'What starts it' : 'Add a block', groups: [...(next.length ? [{ title: 'Often next', items: next }] : []), ...groups.filter((g) => g.items.length)] };
  }

  private menuView(m: Open): PageView['menu'] {
    const [a = '', b = '', c = ''] = m.data.split('|');
    const r = this.row();
    const f = r && this.shown(r);
    const go = (label: string, act: string, data = '', more: Partial<MenuItem> = {}): MenuItem => ({ label, act, data, ...more });
    switch (m.kind) {
      case 'flow': {
        const x = this.row(a);
        if (!x) return undefined;
        const ups = this.usedBy(a);
        return { title: this.nameOf(a)!, items: [go('Open', 'flows-pick', a), go(x.on ? 'Switch off' : 'Switch on', 'flows-on', a), go('Make a copy', 'flows-dup', a), undefined, isBasic(a) ? go('Back to the original', 'flows-reset', a, x.own || this.mine.has(a) ? {} : { off: 'It is the original' }) : go('Delete', 'flows-remove', a, { key: 'Del', ...(ups.length ? { off: `It runs inside ${this.nameOf(ups[0]!.id)}` } : {}) })] };
      }
      case 'tag': {
        const t = tagDef(a);
        return t && { title: t.name, items: [go('When this happens', 'flows-when', a, t.alone === 'always' ? { off: 'This one always comes to you' } : {}), ...this.rows.filter((x) => x.flow && startsWith(x.flow, a)).map((x) => go(`Open ${this.nameOf(x.id)}`, 'flows-pick', x.id))] };
      }
      case 'ticket': {
        const t = this.world().things.find((x) => x.key === a);
        const row = this.world().rows.find((x) => x.key === a);
        const by = row?.flow ?? (t && this.rows.find((x) => x.on && x.flow && this.goesIn(x.flow).some((q) => q.key === a))?.id);
        return { title: a, items: [go('Run a flow', 'flows-menu', `run|${a}`, this.flowsFor(a).length ? {} : { off: t ? 'It meets the conditions of no flow now' : 'J.O.B.S does not see it in your lists now' }), undefined, ...(by ? [go(`Show it in ${this.nameOf(by) ?? by}`, 'flows-show', `${by}|${a}`)] : []), go('Make a flow for ones like this', 'flows-like', a, t ? {} : { off: 'J.O.B.S does not see it in your lists now' })] };
      }
      case 'run':
        return { title: `Run on ${a}`, items: this.flowsFor(a).map(({ r: x, t }) => go(`${this.nameOf(x.id)}${t.key === a ? '' : `, on #${t.key.split('#').pop()}`}`, 'flows-run-on', `${x.id}|${t.key}`)) };
      case 'on': {
        const x = this.row(a);
        return x && { title: 'Run it on', items: this.world().things.filter((t) => !this.notOn(x, t, true)).slice(0, 30).map((t) => go(`${t.key} ${t.title.length > 48 ? `${t.title.slice(0, 47).trimEnd()}…` : t.title}`, 'flows-run-on', `${a}|${t.key}`)) };
      }
      case 'block': {
        const s = f?.steps[a];
        if (!f || !s) return undefined;
        if (this.sel.length > 1 && this.sel.includes(a)) return { title: `${this.sel.length} blocks`, items: [go('Make them a flow of their own', 'flows-group'), undefined, go('Delete', 'flows-del', this.sel.join(','), { key: 'Del' })] };
        const no = stays(f, a);
        const off = no ? { off: 'A basic step. Make a copy to change it' } : {};
        const start = stepDef(s.use)!.effect === 'start';
        return { title: nameOf(s, (x) => this.nameOf(x)), items: [go('Edit', 'flows-sel', a, { key: 'Enter' }), ...(s.use === 'do.flow' ? [go('Open it', 'flows-into', a)] : []), ...(start ? [] : [go('Replace with', 'flows-swap', a, off), go('Duplicate', 'flows-twin', a, { key: 'Ctrl D', ...off })]), undefined, go('Delete', 'flows-del', a, { key: 'Del', ...off })] };
      }
      case 'line': {
        const off = f && isLocked(f, a) && isLocked(f, c) && stepDef(f.steps[a]!.use)!.effect !== 'start' ? { off: 'Between basic steps. Make a copy to change it' } : {};
        return { title: '', items: [go('Add a block here', 'flows-add', m.data, off), go('Delete the line', 'flows-unlink', m.data, f && isLocked(f, a) && isLocked(f, c) ? { off: 'Between basic steps. Make a copy to change it' } : {})] };
      }
      case 'space':
        return { title: '', items: [go('Add a block', 'flows-loose', m.data, { key: 'A' }), undefined, go('Choose all', 'flows-sel', Object.keys(f?.steps ?? {}).join(','), { key: 'Ctrl A' }), go('Tidy up', 'flows-tidy'), go('Show all of it', 'flows-zoom', 'fit')] };
      case 'quick': {
        const s = f?.steps[a];
        const x = s && stepDef(s.use)?.in[b];
        if (!s || !x) return undefined;
        const now = text(s.with?.[b]);
        const o = this.world().options;
        if (b === 'tags') return { title: 'Starts at any of these', items: [...tagsFor(s)].map((t) => go(t.name, 'flows-tag', `${a}|${t.id}`, { tag: t.id, on: listOf(s.with?.['tags']).includes(t.id) })) };
        const opts: readonly (readonly [string, string])[] = b === 'flow' ? this.rows.filter((q) => q.id !== f!.id && q.flow).map((q) => [q.id, this.nameOf(q.id)!]) : x.kind === 'model' ? [['', asSet(o.settings?.[s.use]?.model)], ...o.models.map((v) => [v, v] as const)] : x.oneOf ? x.oneOf.map((v) => [v, v.charAt(0).toUpperCase() + v.slice(1)]) : (b === 'label' ? o.labels : o.statuses).slice(0, 14).map((v) => [v, v]);
        return { title: x.label, items: [...opts.map(([v, label]) => go(label, 'flows-choose', `${a}|${b}|${v}`, { on: v === now })), ...(x.kind === 'word' ? [undefined, go('Write another', 'flows-sel', a)] : [])] };
      }
    }
    return undefined;
  }

  /** A step of the tutorial is done when the flow shows it: tried, set otherwise, longer, on. */
  private learn(): void {
    const t = this.tour;
    const r = t && this.row(t.id);
    const f = r && this.shown(r);
    const first = READY_MADE.find((x) => x.id === TOUR_FLOW)!;
    if (!t || !r || !f) return;
    const did = [
      this.marks?.of === t.id,
      Object.entries(first.steps).some(([id, s]) => f.steps[id] && JSON.stringify(f.steps[id]!.with ?? {}) !== JSON.stringify(s.with ?? {})),
      Object.keys(f.steps).length > Object.keys(first.steps).length,
      r.on,
    ];
    while (t.at < did.length && did[t.at]) t.at++;
  }
  private costs(f: FlowFile): Record<string, string> {
    return Object.fromEntries(Object.entries(f.steps).flatMap(([id, s]) => {
      const d = stepDef(s.use);
      const words = d?.spends ? this.p.desk()?.cost?.(d) : undefined;
      return words ? [[id, words]] : [];
    }));
  }


  // ------------------------------------------------------------------------------------------------------------------------ the clicks

  private say(text: string, more: Omit<NonNullable<PageView['toast']>, 'text'> = {}): void {
    this.toast = { text, ...more };
  }

  /** One after another: two quick clicks must not both start from the same flow. */
  act(act: string, data = ''): Promise<boolean> {
    if (!act.startsWith('flows-')) return Promise.resolve(false);
    const run = this.doing.then(async () => {
      if (act === 'flows-words' || act === 'flows-zoom') return;
      const quiet = act === 'flows-wide';
      if (!quiet) {
        this.toast = undefined;
        if (act !== 'flows-back') this.gone = [];
        // a menu and the list of blocks close with the next click, whatever it is; the one for several tags stays
        if (!(act === 'flows-tag' && this.menu?.kind === 'quick')) this.menu = undefined;
        if (act !== 'flows-use') this.add = undefined;
      }
      try {
        if ((await this.press(act, data)) === 'same') return;
        if (!quiet) this.p.desk()?.changed?.();
      } catch (e) {
        this.say(`That did not work: ${msg(e)}`);
      }
      await this.refresh().catch((e: unknown) => this.say(`The flows could not be read: ${msg(e)}`));
      this.p.changed();
    });
    // the words of a draft are kept at once: the yes that follows them must find them
    if (act.startsWith('flows-words|')) this.words.set(act.slice('flows-words|'.length), data);
    this.doing = run;
    return run.then(() => true);
  }

  private clear(): void {
    this.sel = [];
    this.side = this.lit = this.tried = this.looked = this.marks = this.consent = this.offer = undefined;
  }
  private home(): void {
    this.clear();
    [this.view, this.id, this.trail] = ['list', undefined, []];
  }
  private pick(id: string, trail: string[] = []): void {
    this.clear();
    [this.isOpen, this.view, this.id, this.trail] = [true, 'one', id, trail];
  }
  /** A flow that was begun and left with nothing in it is not kept. */
  private async leave(d: FlowsDesk): Promise<void> {
    const r = this.view === 'one' ? this.row() : undefined;
    const f = r && this.shown(r);
    if (r && f && !isBasic(r.id) && !Object.keys(f.steps).length && /^New flow( \d+)?$/.test(f.name)) await d.shelf.remove(r.id);
  }

  /** A change on the page: kept at once. In the flow's own file when it is off, beside it when it is on or a basic one. */
  private async keep(d: FlowsDesk, next: FlowFile, past = true): Promise<void> {
    const r = this.row();
    const now = r && this.shown(r);
    if (!r || !now || writeFlow(next) === writeFlow(now)) return;
    if (past) {
      const p = this.past.get(r.id) ?? { back: [], on: [] };
      this.past.set(r.id, { back: [...p.back, now].slice(-MAX_UNDO), on: [] });
    }
    this.marks = this.consent = this.tried = undefined;
    if (this.side === 'on') this.side = undefined;
    const fresh = await d.shelf.find(r.id); // it may have been switched off by now, here or in another window
    if (isBasic(r.id)) return fresh?.flow && writeFlow(next) === writeFlow(fresh.flow) ? d.shelf.dropDraft(r.id) : d.shelf.saveDraft(next);
    if (fresh?.on && fresh.flow && consentMark(next) !== consentMark(fresh.flow)) return d.shelf.saveDraft(next);
    await d.shelf.save(next); // off, or only its name or a block's place changed: what was agreed to stays as it is
    return d.shelf.dropDraft(r.id);
  }

  private async bring(d: FlowsDesk, f: FlowFile, trail: string[] = []): Promise<string> {
    const taken = this.rows.map((r) => r.id);
    const names = new Set(this.rows.map((r) => this.nameOf(r.id)));
    let name = f.name;
    for (let n = 2; names.has(name); n++) name = `${f.name} ${n}`;
    const id = flowId(name, [...taken, ...BASIC_IDS]);
    await d.shelf.save({ ...f, id, name }, true);
    await d.shelf.arrange([...this.rows.filter((r) => !isBasic(r.id)).map((r) => r.id), id]); // the last to be asked, until the person moves it up
    await this.refresh();
    this.pick(id, trail);
    return id;
  }

  private async press(act: string, data: string): Promise<void | 'same'> {
    const d = this.p.desk();
    if (act === 'flows-open' || act === 'flows-close') {
      if (d) await this.leave(d);
      this.home();
      this.isOpen = act === 'flows-open';
      return;
    }
    if (act === 'flows-wide') {
      const n = Math.round(Number(data));
      const was = this.width;
      if (n >= 300 && n <= 10_000) this.width = n;
      return this.width === was ? 'same' : undefined;
    }
    if (!d) return this.say('J.O.B.S is still starting.');
    const [name, ...at] = act.split('|') as [string, ...string[]];
    const [d1 = '', d2 = '', d3] = data.split('|');
    if (!this.rows.length) await this.refresh();
    switch (name) {
      case 'flows-shut': // a click beside a menu: it is closed already
        return;
      case 'flows-home':
        await this.leave(d);
        return this.home();
      case 'flows-pick':
        await this.leave(d);
        return this.row(data) ? this.pick(data) : this.home();
      case 'flows-up':
        return this.pick(data, this.trail.slice(0, Math.max(0, this.trail.indexOf(data))));
      case 'flows-show':
        if (!this.row(d1)) return;
        this.pick(d1);
        this.lit = d2;
        return;
      case 'flows-menu':
        this.menu = { kind: d1, data: data.slice(d1.length + 1) };
        if (d1 === 'block' && !this.sel.includes(d2)) [this.sel, this.side] = [[d2], undefined];
        return;
      case 'flows-run-on':
        return this.runOn(d, d1, d2);
      case 'flows-find':
        this.q = data.slice(0, 80);
        return;
      case 'flows-mark':
        this.marked = toggled(this.marked, data);
        return;
      case 'flows-bulk': {
        const ids = this.marked.filter((id) => !isBasic(id));
        this.marked = [];
        if (data === 'del') return this.remove(d, ids);
        if (data !== 'off') return;
        for (const id of ids) await this.off(d, id);
        return this.say(ids.length === 1 ? 'It is off.' : `${ids.length} flows are off.`);
      }
      case 'flows-order': {
        const ids = this.rows.filter((r) => !isBasic(r.id) && r.id !== d1).map((r) => r.id);
        if (!this.row(d1) || isBasic(d1)) return;
        const i = ids.indexOf(d2);
        ids.splice(i < 0 ? ids.length : d3 === 'after' ? i + 1 : i, 0, d1);
        return d.shelf.arrange(ids);
      }
      case 'flows-new':
        await this.leave(d);
        return void (await this.bring(d, { jobsFlow: FLOW_VERSION, id: 'new-flow', name: 'New flow', steps: {}, links: [], limits: { ...DEFAULT_LIMITS } }));
      case 'flows-start-with': {
        const made = READY_MADE.find((x) => x.id === data);
        if (!made) return;
        await this.leave(d);
        await this.refresh();
        return void (await this.bring(d, made));
      }
      case 'flows-tour':
        await this.leave(d);
        await this.refresh();
        this.tour = { id: await this.bring(d, READY_MADE.find((x) => x.id === TOUR_FLOW)!), at: 0 };
        return;
      case 'flows-tour-skip':
        if (this.tour) this.tour.at++;
        return;
      case 'flows-tour-end':
        this.tour = undefined;
        return;
      case 'flows-when': {
        const t = tagDef(data);
        if (!t || t.alone === 'always') return;
        const a = addStep({ jobsFlow: FLOW_VERSION, id: 'new', name: t.name, steps: {}, links: [], limits: { ...DEFAULT_LIMITS } }, 'on.tag');
        await this.bring(d, setValue(a.flow, a.id, 'tags', [t.id]));
        this.add = { after: a.id, way: 'then' };
        return;
      }
      case 'flows-like': {
        const t = this.world().things.find((x) => x.key === data);
        if (!t) return;
        const label = t.facts.labels?.[0];
        const like = label ? { field: 'label', op: 'is', value: label } : t.about === 'ticket' && t.facts.type ? { field: 'type', op: 'is', value: t.facts.type } : t.facts.repo ? { field: 'repository', op: 'is', value: t.facts.repo } : undefined;
        const tags = t.tags.filter((x) => tagDef(x)?.alone !== 'always').slice(0, 1);
        const a = addStep({ jobsFlow: FLOW_VERSION, id: 'new', name: like ? `${like.value.split('/').at(-1)!.charAt(0).toUpperCase()}${like.value.split('/').at(-1)!.slice(1)} ${t.about === 'pr' ? 'pull requests' : 'tickets'}` : 'New flow', steps: {}, links: [], limits: { ...DEFAULT_LIMITS } }, 'on.tag');
        let f = setValue(a.flow, a.id, 'tags', tags.length ? tags : [t.about === 'pr' ? 'needs-review' : 'ready']);
        let last: Place = { after: a.id, way: 'then' };
        if (like) {
          const i = addStep(f, 'if.ticket', last);
          f = setValue(i.flow, i.id, 'if', [conditionLine(like)]);
          last = { after: i.id, way: 'yes' };
        }
        await this.bring(d, f);
        this.add = last;
        return;
      }
      case 'flows-chat':
        if (!this.p.chat) return this.say('The chat of J.O.B.S Flow is not ready yet.');
        return this.p.chat(this.isOpen && this.view === 'one' ? this.id : undefined);
      case 'flows-import':
        await this.leave(d);
        this.home();
        [this.isOpen, this.view, this.imp] = [true, 'import', { text: '', problems: [] }];
        return;
      case 'flows-import-text':
        return this.read(data);
      case 'flows-import-file': {
        const t = await this.p.choose();
        return t === undefined ? undefined : this.read(t);
      }
      case 'flows-import-check':
        return this.read(this.imp?.text ?? '');
      case 'flows-import-add':
        if (this.imp?.flow) {
          const { from: _f, ...f } = this.imp.flow;
          await this.bring(d, this.imp.flow.from ? { ...f, from: this.imp.flow.from } : f);
        }
        this.imp = undefined;
        return;
      case 'flows-back': {
        const back = this.gone;
        this.gone = [];
        for (const g of back) {
          await d.shelf.save(g.flow, !isBasic(g.flow.id));
          if (g.on || isBasic(g.flow.id)) await d.shelf.turnOn(g.flow); // it was agreed to, for exactly this
        }
        return;
      }
      case 'flows-old':
        return this.turnOver(d);
      case 'flows-answer':
        return this.answer(d, data);
      case 'flows-stop':
        if (!(await d.runner.stop(data))) this.say('Another window carries this run. Stop it there, or switch the flow off.');
        return;
      case 'flows-on': {
        const x = this.row(data);
        if (!x) return;
        if (isBasic(x.id)) {
          await d.shelf.setBasic(x.id as BasicId, !x.on);
          return this.say(x.on ? `${this.nameOf(x.id)} takes no new ones. What runs goes on.` : `${this.nameOf(x.id)} is on again.`);
        }
        if (x.on) return this.off(d, x.id);
        if (this.id !== x.id || this.view !== 'one') this.pick(x.id);
        return this.ask(x);
      }
      case 'flows-dup': {
        const x = this.row(data);
        const f = x && this.shown(x);
        if (!x || !f) return;
        const c = copyOf(f, isBasic(x.id) ? `My ${f.name.toLowerCase()}` : `${f.name}, copy`, this.rows.map((r) => r.id));
        await this.bring(d, isBasic(x.id) ? { ...c, from: x.id as BasicId } : c);
        return this.say('This one is yours. It is off until you switch it on.');
      }
      case 'flows-remove':
        return this.remove(d, [data || this.id!]);
      case 'flows-reset': {
        const x = this.row(data);
        const f = x && this.shown(x);
        if (!x) return;
        if (isBasic(x.id)) {
          if (x.own && x.flow) this.gone = [{ flow: x.flow, on: true }];
          const off = !x.on;
          await d.shelf.remove(x.id);
          if (off) await d.shelf.setBasic(x.id as BasicId, false);
          this.past.delete(x.id);
          this.clear();
          return this.say(`${BASICS[x.id as BasicId].name} is as it came.`, this.gone.length ? { act: 'flows-back' } : {});
        }
        if (!f?.from || this.id !== x.id) return;
        const { at: _at, ...b } = structuredClone(BASICS[f.from]);
        await this.keep(d, { ...b, id: f.id, name: f.name, from: f.from, limits: f.limits });
        this.sel = [];
        this.side = undefined;
        return this.say(`It starts again from ${BASICS[f.from].name}.`, { act: 'flows-undo' });
      }
    }
    return this.onFlow(d, name, at, data);
  }

  /** What a button does to the flow that is open. */
  private async onFlow(d: FlowsDesk, name: string, at: string[], data: string): Promise<void> {
    const r = this.view === 'one' ? this.row() : undefined;
    if (!r) return;
    if (name === 'flows-open-file') return this.p.openFile(d.shelf.file(r.id));
    const f = this.shown(r);
    if (!f) return;
    const [d1 = '', d2 = '', d3] = data.split('|');
    const here = (id: string): FlowStep | undefined => (Object.hasOwn(f.steps, id) ? f.steps[id] : undefined);
    const fixed = (id: string): boolean => ((no) => (no ? (this.say(no, { act: 'flows-dup', data: f.id, label: 'Make a copy' }), true) : false))(stays(f, id));
    switch (name) {
      case 'flows-sel': {
        const ids = data.split(',').filter((id) => here(id) || (this.looked && this.kept.find((k) => k.run === this.looked)?.flow.steps[id]));
        this.sel = ids;
        this.side = ids.length === 1 ? 'block' : undefined;
        if (ids.length) this.lit = this.tried = undefined;
        return;
      }
      case 'flows-side':
        if (data === 'on') return this.ask(r);
        this.side = (['details'] as const).find((s) => s === data && this.side !== s);
        this.sel = [];
        return;
      case 'flows-esc':
        if (this.lit || this.tried || (this.marks && !this.sel.length)) this.lit = this.tried = this.marks = undefined;
        else if (this.side || this.sel.length) [this.side, this.sel] = [undefined, []];
        else this.looked = undefined;
        return;
      case 'flows-light':
        this.lit = data && this.lit !== data ? data : undefined;
        this.tried = undefined;
        [this.sel, this.side] = [[], undefined];
        return;
      case 'flows-clear':
        this.marks = this.tried = undefined;
        return;
      case 'flows-into': {
        const inner = String(here(data)?.with?.['flow'] ?? '');
        return this.row(inner) ? this.pick(inner, [...this.trail, r.id]) : undefined;
      }
      case 'flows-at': {
        const moved = JSON.parse(data) as Record<string, [number, number]>;
        const shown = layout(f, this.check(f).links, this.width);
        // once one block has a place of its own all of them do: the rest must not jump when the window gets narrower
        const all = Object.fromEntries(Object.keys(f.steps).map((id) => [id, moved[id] ?? [shown[id]!.x, shown[id]!.y]]));
        return this.keep(d, { ...f, at: Object.fromEntries(Object.entries(all).map(([id, p]) => [id, [Math.round(Number(p[0])), Math.round(Number(p[1]))] as const])) });
      }
      case 'flows-tidy': {
        const { at: _at, ...rest } = f;
        return this.keep(d, rest);
      }
      case 'flows-link': {
        const s = here(d1);
        if (!s || !d3 || !here(d3) || d1 === d3) return;
        if (isLocked(f, d1) && isLocked(f, d3)) return void fixed(d1);
        if (stepDef(here(d3)!.use)!.effect === 'start') return this.say('Nothing leads to the start.');
        // a way leads to one block: the new line takes the place of the old one
        const old = this.check(f).links.find((l) => l.from === d1 && l.way === d2);
        if (old && isLocked(f, old.from) && isLocked(f, old.to)) return void fixed(d1);
        const next = connect(old ? connect(f, old, false) : f, { from: d1, way: d2, to: d3 }, true);
        if (checkFlow(next, stepDef).problems.some((p) => /circle|again and again|never end/i.test(p))) return this.say('That line would lead back to itself.');
        return this.keep(d, next);
      }
      case 'flows-unlink': {
        if (!d3 || (isLocked(f, d1) && isLocked(f, d3))) return void (d3 && fixed(d1));
        await this.keep(d, connect(f, { from: d1, way: d2, to: d3 }, false));
        return this.say('Line deleted.', { act: 'flows-undo' });
      }
      case 'flows-add':
        if (!here(d1)) return;
        this.add = { after: d1, way: d2, ...(d3 ? { to: d3 } : {}) };
        this.side = undefined;
        return;
      case 'flows-loose':
        this.add = { loose: [Math.round(Number(d1)) || 0, Math.round(Number(d2)) || 0] };
        return;
      case 'flows-swap':
        if (here(data) && !fixed(data)) this.add = { swap: data };
        return;
      case 'flows-use':
        return this.use(d, f, d1, d2);
      case 'flows-need': {
        const p = this.check(f).problems.find((x) => x.includes(`(${data})`) && /needs "/i.test(x));
        const need = p && /needs "([^"]+)" before it/i.exec(p)?.[1];
        const def = need && stepsFor(f).find((s) => s.name === need);
        const into = this.check(f).links.find((l) => l.to === data);
        if (!def || !into) return;
        const a = addStep(f, def.id, { after: into.from, way: into.way, to: data });
        return this.keep(d, this.unpinned(a.flow));
      }
      case 'flows-del': {
        const ids = data.split(',').filter((id) => here(id));
        const free = ids.filter((id) => !isLocked(f, id));
        if (!free.length) return void (ids[0] && fixed(ids[0]));
        let next = f;
        for (const id of free) next = removeStep(next, id);
        await this.keep(d, next);
        [this.sel, this.side] = [[], undefined];
        return this.say(free.length === 1 ? 'Deleted.' : `${free.length} blocks deleted.`, { act: 'flows-undo' });
      }
      case 'flows-twin': {
        if (!here(data) || fixed(data)) return;
        const t = twin(f, data);
        if ('no' in t) return this.say(t.no);
        await this.keep(d, this.unpinned(t.flow));
        [this.sel, this.side] = [[t.id], 'block'];
        return;
      }
      case 'flows-group': {
        const m = toFlow(f, this.sel, 'New flow', this.rows.map((x) => x.id));
        if ('no' in m) return this.say(m.no);
        await d.shelf.save(m.inner, true);
        await this.refresh();
        await this.keep(d, this.unpinned(m.outer));
        [this.sel, this.side] = [[m.id], undefined];
        return this.say('They are one block now.', { act: 'flows-into', data: m.id, label: 'Open it' });
      }
      case 'flows-choose':
        return this.set(d, f, d1, d2, data.slice(d1.length + d2.length + 2), false);
      case 'flows-set':
        return this.set(d, f, at[0] ?? '', at[1] ?? '', data, at[2] === 't');
      case 'flows-tag': {
        const s = here(d1);
        if (s?.use !== 'on.tag' || !tagDef(d2)) return;
        if (isLocked(f, d1)) return void fixed(d1);
        const had = listOf(s.with?.['tags']);
        const other = had.length > 0 && tagDef(had[0]!)?.about !== tagDef(d2)!.about;
        return this.keep(d, setValue(f, d1, 'tags', other ? [d2] : toggled(had, d2)));
      }
      case 'flows-day': {
        const s = here(d1);
        const week = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
        const days = s && toggled(listOf(s.with?.['days']), d2);
        return days && this.keep(d, setValue(f, d1, 'days', days.length ? week.filter((x) => days.includes(x)) : undefined));
      }
      case 'flows-if':
      case 'flows-if-add':
      case 'flows-if-del':
      case 'flows-if-any':
        return this.condition(d, f, name, name === 'flows-if' ? at : [d1, d2], data);
      case 'flows-split':
      case 'flows-split-add': {
        const id = name === 'flows-split' ? d1 : (at[0] ?? '');
        const v = (name === 'flows-split' ? d2 : data).trim().slice(0, 80);
        const s = here(id);
        if (s?.use !== 'if.split' || !v) return;
        const had = listOf(s.with?.['values']);
        return this.split(d, f, id, name === 'flows-split' ? toggled(had, v) : had.some((x) => same(x, v)) ? had : [...had, v]);
      }
      case 'flows-after':
        return here(at[0]!) ? this.keep(d, setStep(f, at[0]!, { after: data })) : undefined;
      case 'flows-most': {
        const n = Math.floor(Number(data));
        return here(at[0]!) ? this.keep(d, setStep(f, at[0]!, { atMost: n >= 1 ? { credits: n } : {} })) : undefined;
      }
      case 'flows-name':
        return data.trim() && !isBasic(f.id) ? this.keep(d, { ...f, name: data.trim().slice(0, 120) }) : undefined;
      case 'flows-limit': {
        const n = Math.floor(Number(data));
        if (at[0] === 'again') return this.keep(d, setLimits(f, { again: data === 'replace' ? 'replace' : 'skip' }));
        if (at[0] === 'runsPerHour') return this.keep(d, setLimits(f, { runsPerHour: Math.min(60, Math.max(1, n || DEFAULT_LIMITS.runsPerHour)) }));
        const key = at[0] === 'atOnce' ? 'atOnce' : 'creditsPerDay';
        const { [key]: _old, ...rest } = f.limits;
        return this.keep(d, { ...f, limits: n >= 1 ? { ...rest, [key]: key === 'atOnce' ? Math.min(10, n) : n } : rest });
      }
      case 'flows-undo':
      case 'flows-redo': {
        const p = this.past.get(r.id);
        const [from, to] = name === 'flows-undo' ? (['back', 'on'] as const) : (['on', 'back'] as const);
        const next = p?.[from].at(-1);
        if (!p || !next) return;
        await this.keep(d, next, false);
        this.past.set(r.id, { ...p, [from]: p[from].slice(0, -1), [to]: [...p[to], f] });
        [this.sel, this.side] = [[], undefined];
        return;
      }
      case 'flows-agree':
        return this.agree(d, r, f);
      case 'flows-orig':
        [this.sel, this.side] = [[], undefined];
        this.past.delete(r.id);
        if (!this.mine.has(r.id) && isBasic(r.id)) return d.shelf.remove(r.id); // its file was changed by another hand and never agreed to
        return d.shelf.dropDraft(r.id);
      case 'flows-try':
        return this.try(d, r, f);
      case 'flows-run': {
        const no = await d.runner.runNow(r.id);
        if (no) this.say(`It did not start. ${no}`);
        else this.side = 'details';
        return;
      }
      case 'flows-look':
        this.clear();
        this.looked = data || undefined;
        return;
      case 'flows-copy':
        await this.p.copy(writeFlow(f));
        return this.say('Copied.');
      case 'flows-save': {
        const where = await this.p.saveAs(`${f.id}.jobs-flow.json`, writeFlow(f));
        return where ? this.say(`Saved in ${where}`) : undefined;
      }
      case 'flows-keep': {
        const o = this.offer;
        this.offer = undefined;
        if (o?.id !== r.id) return;
        await this.keep(d, o.flow);
        return this.say('Kept.', { act: 'flows-undo' });
      }
      case 'flows-discard':
        this.offer = undefined;
        return;
    }
  }

  /** The flows as J.O.B.S Flow reads them: what is on the canvas, and a proposal that waits in the place of what it would change. */
  async seen(): Promise<SeenFlow[]> {
    await this.refresh();
    return this.rows.map((r): SeenFlow => {
      const own = this.shown(r);
      const offer = this.offer?.id === r.id ? this.offer : undefined;
      const flow = offer?.flow ?? own;
      return {
        id: r.id, name: this.nameOf(r.id) ?? r.id, on: r.on, ...(flow ? { flow } : {}), problems: flow ? this.check(flow).problems : r.problems,
        changed: !!own && this.isChanged(r, own), open: this.isOpen && this.view === 'one' && this.id === r.id, ...(offer ? { proposed: offer.says } : {}),
        runs: this.kept.filter((k) => k.flow.id === r.id).sort((a, b) => startOf(b).at - startOf(a).at).slice(0, 6).map((k) => this.runRow(k)),
      };
    });
  }
  options(): Options {
    return this.world().options;
  }

  /** What J.O.B.S Flow would change, shown on the canvas. Nothing is written until the person keeps it. `fresh`: a flow that is not there yet; it is made, switched off. */
  propose(flow: FlowFile, says: string, fresh = false): Promise<string | undefined> {
    const run = this.doing.then(() => this.show(flow, says, fresh)); // in the line of the person's own clicks
    this.doing = run.catch(() => undefined);
    return run;
  }
  private async show(flow: FlowFile, says: string, fresh: boolean): Promise<string | undefined> {
    const d = this.p.desk();
    if (!d) return 'J.O.B.S is still starting.';
    await this.refresh();
    const r = this.row(flow.id);
    const now = r && this.shown(r);
    if (fresh && !r) {
      await this.leave(d);
      const { at: _at, ...rest } = flow;
      await this.bring(d, rest);
      this.say(`J.O.B.S Flow made this: ${says.slice(0, 200)} It is off until you switch it on.`);
      this.p.changed();
      return undefined;
    }
    if (!r || !now) return `There is no flow "${flow.id}".`;
    const core = Object.keys(now.steps).find((id) => isLocked(now, id) && (!flow.steps[id] || flow.steps[id]!.use !== now.steps[id]!.use));
    if (core) return stays(now, core);
    this.pick(r.id);
    // the blocks that stay keep their places, whatever the agent wrote; the new ones find theirs
    const { at: _places, ...rest } = flow;
    const at = Object.fromEntries(Object.entries(now.at ?? {}).filter(([id]) => flow.steps[id]));
    this.offer = { id: r.id, says: says.slice(0, 300), flow: { ...rest, id: now.id, name: isBasic(now.id) ? now.name : flow.name, ...(Object.keys(at).length ? { at } : {}) } };
    this.p.changed();
    return undefined;
  }

  private unpinned(f: FlowFile): FlowFile {
    const { at: _at, ...rest } = f;
    return rest;
  }

  private async use(d: FlowsDesk, f: FlowFile, use: string, flow: string): Promise<void> {
    const at = this.add;
    this.add = undefined;
    const def = stepDef(use);
    const first = !Object.keys(f.steps).length;
    if (!def || (!at && !first)) return this.say('That block is not here any more.');
    const given = (x: FlowFile, id: string): FlowFile => (flow && use === 'do.flow' ? setValue(x, id, 'flow', flow) : x);
    if (at && 'swap' in at) {
      if (!f.steps[at.swap] || isLocked(f, at.swap)) return;
      await this.keep(d, given(swap(f, at.swap, use), at.swap));
      [this.sel, this.side] = [[at.swap], 'block'];
      return;
    }
    const place = at && 'after' in at ? at : undefined;
    const no = place || (def.effect === 'start' && startId(f)) ? whyNot(f, def, place) : undefined;
    if (no) return this.say(no);
    const out = addStep(f, use, place);
    const made = given(out.flow, out.id);
    // a block put on an empty place stands where the person pointed; one put between others lets them make room
    await this.keep(d, at && 'loose' in at && !first ? { ...made, at: { ...Object.fromEntries(Object.entries(layout(f, this.check(f).links, this.width)).map(([id, p]) => [id, [p.x, p.y] as const])), [out.id]: at.loose } } : this.unpinned(made));
    [this.sel, this.side] = [[out.id], 'block'];
  }

  private set(d: FlowsDesk, f: FlowFile, id: string, key: string, raw: string, isTyped: boolean): Promise<void> | undefined {
    const s = Object.hasOwn(f.steps, id) ? f.steps[id]! : undefined;
    const field = s && stepDef(s.use)?.in[key];
    if (!field || (isLocked(f, id) && key !== 'agent' && key !== 'model')) return undefined;
    if (s.use === 'if.split' && key === 'by') return (SPLIT_BY as readonly string[]).includes(raw) && raw !== s.with?.['by'] ? this.split(d, setValue(f, id, 'by', raw), id, this.valuesSeen(raw)) : undefined;
    return this.keep(d, setValue(f, id, key, valueOf(field, raw, isTyped)));
  }
  private valuesSeen(by: string): string[] {
    const o = this.world().options;
    return ({ type: o.types, priority: o.priorities, status: o.statuses, repository: o.repos, 'assigned to': ['me', 'nobody'] }[by] ?? []).slice(0, 2);
  }
  /** The values of a Split changed: what hung on a value that is gone is loose again, the others keep their block. */
  private split(d: FlowsDesk, f: FlowFile, id: string, values: string[]): Promise<void> {
    const was = f.steps[id]!;
    const next = setValue(f, id, 'values', values.slice(0, 6));
    const now = next.steps[id]!;
    const def = stepDef(was.use)!;
    const links = this.check(f).links;
    let out: FlowFile = { ...next, links: next.links.filter((l) => !l.startsWith(`${id}.`) && !l.startsWith(`${id} `)) };
    for (const l of links.filter((x) => x.from === id)) {
      const way = waysOf(now, def).find((w) => wayName(now, w) === wayName(was, l.way));
      if (way) out = connect(out, { ...l, way }, true);
    }
    return this.keep(d, out);
  }
  private condition(d: FlowsDesk, f: FlowFile, name: string, at: string[], data: string): Promise<void> | undefined {
    const [id = '', n = '', part] = at;
    const s = Object.hasOwn(f.steps, id) ? f.steps[id]! : undefined;
    if (s?.use !== 'if.ticket') return undefined;
    const cs = listOf(s.with?.['if']);
    const keep = (l: string[]): Promise<void> => this.keep(d, setValue(f, id, 'if', l));
    if (name === 'flows-if-any') return this.keep(d, setValue(f, id, 'match', s.with?.['match'] === 'any' ? undefined : 'any'));
    if (name === 'flows-if-del') return cs.length > 1 ? keep(cs.filter((_, i) => i !== Number(n))) : undefined;
    if (name === 'flows-if-add') {
      const has = cs.map((c) => conditionOf(c)?.field);
      const next = FIELDS.find((x) => ['priority', 'assigned to', 'type', 'label', 'title'].includes(x.id) && !has.includes(x.id)) ?? FIELDS[1]!;
      return keep([...cs, conditionLine({ field: next.id, op: next.ops[0]!, value: next.values?.[0] ?? '' })]);
    }
    const c = conditionOf(cs[Number(n)] ?? '');
    if (!c) return undefined;
    const field = FIELDS.find((x) => x.id === (part === 'field' ? data : c.field));
    if (!field) return undefined;
    const now = part === 'field' ? { field: field.id, op: field.ops[0]!, value: field.values?.[0] ?? '' } : part === 'op' ? { ...c, op: field.ops.includes(data) ? data : c.op } : { ...c, value: data.trim().slice(0, 120) };
    return keep(cs.map((x, i) => (i === Number(n) ? conditionLine(now) : x)));
  }

  // ------------------------------------------------------------------------------------------------------------------------ on and off

  /** Shows what the person would say yes to. */
  private ask(r: ShelfFlow): void {
    const f = this.shown(r);
    if (!f) return;
    [this.side, this.sel] = ['on', []];
    this.lit = this.tried = undefined;
    this.consent = this.markWith(f);
  }
  /** What the yes is for: this flow, and the flows inside it that go on with it. */
  private markWith(f: FlowFile): string {
    return [consentMark(f), ...this.inner(f).map((x) => `${x.id}:${consentMark(x.flow!)}`)].join(' ');
  }
  /** The flows of the person's that run inside this one and are off: the yes to this one is for them too. */
  private inner(f: FlowFile, seen: Set<string> = new Set([f.id])): ShelfFlow[] {
    return Object.values(f.steps).flatMap((s) => {
      const id = s.use === 'do.flow' ? String(s.with?.['flow'] ?? '') : '';
      const r = id && !seen.has(id) && !isBasic(id) ? this.row(id) : undefined;
      if (!r?.flow) return [];
      seen.add(id);
      return [...(r.on ? [] : [r]), ...this.inner(r.flow, seen)];
    });
  }
  private async agree(d: FlowsDesk, r: ShelfFlow, f: FlowFile): Promise<void> {
    const yes = this.consent;
    this.consent = undefined;
    if (yes !== this.markWith(f) || this.check(f).problems.length) return this.say('It changed while you read. Look at it again before you agree.');
    this.side = undefined;
    for (const x of this.inner(f)) await d.shelf.turnOn(x.flow!);
    if (isBasic(r.id) && consentMark(f) === consentMark(BASICS[r.id])) {
      await d.shelf.remove(r.id); // it is the original again
      if (!r.on) await d.shelf.setBasic(r.id, false);
      return;
    }
    await d.shelf.save(f);
    await d.shelf.turnOn(f);
    await d.shelf.dropDraft(r.id);
    this.say(isBasic(r.id) ? 'Your version works from the next one on.' : `${f.name} is on.`);
  }
  private async off(d: FlowsDesk, id: string): Promise<void> {
    const r = this.row(id);
    const f = r && this.shown(r);
    if (!r) return;
    await d.shelf.turnOff(id);
    if (f) await d.shelf.save(f); // off: there is one version again, the one on the page
    await d.shelf.dropDraft(id);
  }
  private async remove(d: FlowsDesk, ids: readonly string[]): Promise<void> {
    const mine = ids.filter((id) => !isBasic(id) && this.row(id));
    const busy = mine.map((id) => [id, this.usedBy(id).find((u) => !mine.includes(u.id))] as const).find(([, u]) => u);
    if (busy) return this.say(`${this.nameOf(busy[0])} runs inside ${this.nameOf(busy[1]!.id)}. Take it out of there first.`);
    if (!mine.length) return;
    const gone = mine.map((id) => this.row(id)!);
    const say = gone.length === 1 ? `${this.nameOf(mine[0]!)} deleted.` : `${gone.length} flows deleted.`;
    this.gone = gone.flatMap((r) => ((f) => (f ? [{ flow: f, on: r.on && !this.mine.has(r.id) }] : []))(this.shown(r)));
    for (const id of mine) {
      await d.shelf.remove(id);
      this.past.delete(id);
    }
    this.home();
    this.say(say, this.gone.length ? { act: 'flows-back' } : {});
  }

  /** On what is there now when it starts from a ticket or a pull request, and once through when it starts otherwise. Nothing is written. */
  private async try(d: FlowsDesk, r: ShelfFlow, f: FlowFile): Promise<void> {
    const c = this.check(f);
    if (c.problems.length || this.trying) return;
    this.clear();
    const s = f.steps[startId(f)!]!;
    if (!['on.time', 'on.by-hand', 'on.editor-opened'].includes(s.use) && this.p.world?.()) {
      const all = this.startsOn(f);
      this.tried = { of: all.length, go: this.goesIn(f) };
      return;
    }
    this.trying = true;
    this.p.changed();
    try {
      this.marks = { of: r.id, marks: await tryOut(f, c.links, d.tryOut) };
    } finally {
      this.trying = false;
    }
  }

  /**
   * The automations of before, one after another. The old one rests before the new one goes on, and is taken out last: a window that dies in between leaves one
   * that rests and can be started again, never two that do the same.
   */
  private async turnOver(d: FlowsDesk): Promise<void> {
    let n = 0;
    for (const o of d.old?.list() ?? []) {
      const m = recipeToFlow(o);
      if ('left' in m) continue;
      const f = { ...m.flow, id: flowId(m.flow.name, (await d.shelf.all()).map((r) => r.id)) };
      await d.shelf.save(f, true);
      if (!o.paused) {
        await d.old!.setPaused(o.id, true);
        await d.shelf.turnOn(f); // the yes was given when it was made, for exactly this
      }
      await d.old!.remove(o.id);
      n++;
    }
    this.say(n === 1 ? 'It is a flow now.' : `${n} are flows now.`);
  }

  private read(t: string): void {
    const c = t.trim() ? parseFlow(t, stepDef) : { problems: [], flow: undefined };
    this.imp = { text: t.slice(0, 64_000), problems: c.problems, ...(c.flow ? { flow: c.flow } : {}) };
  }

  private async answer(d: FlowsDesk, data: string): Promise<void> {
    const [run, step, way] = data.split('|') as [string, string, string];
    const q = this.questions().find((x) => x.run === run && x.step === step);
    const ok = q && (await d.runner.answer(run, step, way, way === 'approved' && q.draft !== undefined ? { text: q.draft } : undefined));
    this.words.delete(`${run}|${step}`);
    if (!ok) this.say('That question was answered already, or its time ran out.');
  }
}

