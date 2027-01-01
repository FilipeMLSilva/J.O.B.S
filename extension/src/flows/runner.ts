// Starts the flows that are on and carries their runs, in every window of this PC at once without doing anything twice. Each `tick` starts what is due,
// gives the questions whose time ran out their "no answer", and goes on with every run nobody carries: after a reload, a crash or a stop that was lifted, with
// nobody pressing anything. Free of `vscode`.

import { background, clock, SERVICE_NAME, StoppedWaiting, type Waiting } from '../pace/pace.js';
import type { Day } from '../automations/model.js';
import { dueRun } from '../automations/schedule.js';
import { FlowEngine, type EnginePorts, type Going, type StepResult } from './engine.js';
import { checkFlow, consentMark } from './file.js';
import { Lost, inLine, startOf, type Held, type KeptRun, type RunStore, type StartLine } from './runs.js';
import { decide, mainOf, startsWith, walk, type Facts } from './facts.js';
import { folded, isBasic } from './lines.js';
import type { FlowShelf, ShelfFlow } from './shelf.js';
import { ended, stateOf, type Given, type RunState } from './state.js';
import type { FlowFile, StepDef, Value } from './types.js';

export interface RunnerPorts {
  catalogue(id: string): StepDef | undefined;
  shelf: FlowShelf;
  runs: RunStore;
  /** True for exactly one window per key. */
  claim(key: string): Promise<boolean>;
  act(def: StepDef, values: Record<string, Value>, at: { run: string; step: string; flow: FlowFile; about: Given; credits?: number }): Promise<StepResult>;
  /** How the work an outside step began stands (engine.ts). Another flow is looked at here. */
  settled?(def: StepDef, values: Record<string, Value>, at: { run: string; step: string; since: number; flow: FlowFile; about: Given }): Promise<StepResult | 'gone' | undefined>;
  /** What is known now of the ticket or pull request a run is about, for its conditions. */
  facts?(about: Given): Promise<Facts | undefined>;
  there: EnginePorts['there'];
  /** Why no step may run now (Stop all, no connection to what it needs); the flow's own limit is looked at here. */
  hold(def: StepDef, about: Given): Promise<string | undefined>;
  now(): number;
  /** Calls `fn` every so often while a run is carried, to say it is alive; gives what ends it. */
  beat(fn: () => void): () => void;
  /** One line for the person: a run that failed, a flow that was paused. */
  notice(text: string, flow: string): void;
  log(line: string): void;
  /** Everything is stopped: what waits for a service keeps waiting. */
  paused?(): boolean;
}

export const AT_ONCE = 2;
export const FAILS = 3;
/** Reasons after which a run has nothing to wait for: it ends there. */
const STOPPED = 'You stopped it.';
const OFF = 'The flow was switched off or changed.';
const NEWER = 'A newer start took its place.';
const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export type FlowEvent = { use: 'on.editor-opened' } | { use: 'on.pr-opened'; given: { pr: string; title: string } } | { use: 'on.ticket-assigned'; given: { ticket: string; title: string } } | { use: 'on.ticket'; change: TicketChange; given: { ticket: string; title: string } };
export interface TicketChange {
  when: string;
  /** The status it moved to, the label it got. */
  value?: string;
  /** What makes this change a new one, so that it counts once. */
  mark: string;
}

/** What one event is for one flow, once: a window, another window and the background process all ask for the same one. */
export const eventKey = (use: string, flow: string, subject: string): string => `flow|${use}|${flow}|${subject}`;

export class FlowRunner {
  /** What this window carries. One that waits for a service that said to slow down gives its place to the next. */
  private readonly going = new Map<string, { work: Promise<void>; waits?: Waiting; stop?: true }>();
  /** Runs known to be over: their files are not read for work again. */
  private readonly over = new Set<string>();
  private busy = false;
  private looking: Promise<void> = Promise.resolve();
  /** Why the last carried run stopped before its next step, by run. */
  readonly held = new Map<string, string>();

  constructor(private readonly p: RunnerPorts) {}

  private async onFlows(use: string): Promise<(ShelfFlow & { flow: FlowFile })[]> {
    return (await this.p.shelf.all()).filter((f): f is ShelfFlow & { flow: FlowFile } => f.on && !!f.flow && Object.values(f.flow.steps).some((s) => s.use === use));
  }

  /** Starts a run of a flow. The refusal in words, or undefined when it began. */
  private async begin(flow: FlowFile, start: Pick<StartLine, 'why' | 'given'> & { subject?: string; parent?: string }): Promise<string | undefined> {
    const r = await this.p.runs.begin(flow, { mark: consentMark(flow), ...start }, async (old) => {
      const h = await this.p.runs.take(old.run);
      // another window carries it: that one sees the new run at its next step and ends the old
      if (h) await this.with(h, (e, g) => e.stop(g, NEWER));
    });
    if ('not' in r) this.p.log(`"${flow.name}" did not start: ${r.not}`);
    return 'not' in r ? r.not : undefined;
  }

  /** Does any flow that is on wait for a pull request or a ticket? Only then is the inbox read for them. */
  async listens(): Promise<boolean> {
    return (await this.onFlows('on.pr-opened')).length > 0 || (await this.onFlows('on.ticket-assigned')).length > 0;
  }

  async onEvent(ev: FlowEvent): Promise<void> {
    for (const f of await this.onFlows(ev.use)) {
      const subject = ev.use === 'on.pr-opened' ? ev.given.pr : 'given' in ev ? ev.given.ticket : undefined;
      if (ev.use === 'on.ticket') {
        const w = Object.values(f.flow.steps).find((s) => s.use === 'on.ticket')!.with ?? {};
        if (w['when'] !== ev.change.when || (ev.change.value !== undefined && String(w['value'] ?? '').trim().toLowerCase() !== ev.change.value.trim().toLowerCase())) continue;
      }
      // "VS Code opens" is this window's own; a pull request or a ticket is the same one for all of them
      if (subject && !(await this.p.claim(eventKey(ev.use, f.id, ev.use === 'on.ticket' ? `${subject}|${ev.change.mark}` : subject)))) continue;
      await this.begin(f.flow, { why: 'event', given: 'given' in ev ? ev.given : {}, ...(subject ? { subject } : {}) });
    }
    await this.carryOn();
  }

  /** The flows that are on and start with a tag, in the order they are asked. Flow gives each ticket to the first that has something to do for it. */
  async onTags(): Promise<(ShelfFlow & { flow: FlowFile })[]> {
    return this.onFlows('on.tag');
  }

  /**
   * Starts a flow on a ticket or a pull request: Flow gave it one (`event`), or it is a step of another flow (`parent`). A basic flow runs here only for the steps
   * a person added to it, or as a step. The refusal in words.
   */
  async startOn(id: string, about: Given, o: { parent?: string } = {}): Promise<string | undefined> {
    const f = await this.p.shelf.find(id);
    if (!f?.flow) return f?.problems[0] ?? 'This flow is not here any more.';
    if (!isBasic(id) && !f.on) return `"${f.flow.name}" is not switched on.`;
    const subject = about['ticket'] ?? about['pr'];
    const no = await this.begin(f.flow, { why: o.parent ? 'flow' : 'event', given: about, ...(typeof subject === 'string' ? { subject } : {}), ...(o.parent ? { parent: o.parent } : {}) });
    if (!no && !o.parent) await this.carryOn();
    return no;
  }

  /** A flow as a step of this one: it must not lead back to itself, and it must work on what this one is about. */
  private async runInside(parent: FlowFile, id: string, about: Given, at: { run: string; step: string }): Promise<StepResult> {
    const seen = new Set<string>();
    const leads = async (x: string): Promise<boolean> => {
      if (x === parent.id) return true;
      if (seen.has(x)) return false;
      seen.add(x);
      const f = await this.p.shelf.find(x);
      for (const s of Object.values(f?.flow?.steps ?? {})) if (s.use === 'do.flow' && (await leads(String(s.with?.['flow'])))) return true;
      return false;
    };
    if (await leads(id)) return { way: 'failed', note: 'That flow runs this one: it would never end.' };
    const f = await this.p.shelf.find(id);
    const start = f?.flow && Object.values(f.flow.steps).find((s) => this.p.catalogue(s.use)?.effect === 'start');
    const needs = start && mainOf(start, this.p.catalogue(start.use)!);
    if (needs && about[needs] === undefined) return { way: 'failed', note: `"${f!.flow!.name}" works on ${needs === 'pr' ? 'a pull request' : 'a ticket'}, and this run has none.` };
    const parentMark = `${at.run}|${at.step}`;
    if (!(await this.childOf(parentMark))) {
      const no = await this.startOn(id, about, { parent: parentMark });
      if (no) return { way: 'failed', note: no };
    }
    return { way: 'done', under: true };
  }
  private async childOf(parent: string): Promise<KeptRun | undefined> {
    return (await this.p.runs.all()).find((r) => startOf(r).parent === parent);
  }
  private async insideStands(parent: string): Promise<StepResult | 'gone' | undefined> {
    const r = await this.childOf(parent);
    if (!r) return 'gone';
    const over = [...r.lines].reverse().find((l) => l.t === 'over');
    if (over?.t !== 'over') return undefined;
    const credits = r.lines.reduce((n, l) => n + (l.t === 'end' ? (l.credits ?? 0) : 0), 0);
    return { way: over.how === 'done' ? 'done' : 'failed', ...(over.note ? { note: over.note } : {}), ...(credits ? { credits } : {}) };
  }

  /** The person pressed Run: also for a flow that is off, and for one with another start when `given` says what it is about. */
  async runNow(id: string, given: Given = {}): Promise<string | undefined> {
    const f = await this.p.shelf.find(id);
    if (!f?.flow) return f?.problems[0] ?? 'This flow is not here any more.';
    const first = Object.values(f.flow.steps).find((s) => this.p.catalogue(s.use)?.effect === 'start')!;
    const need = mainOf(first, this.p.catalogue(first.use)!);
    if (need && given[need] === undefined) return `Say first which one: the ${need === 'pr' ? 'pull request' : 'ticket'}.`;
    const subject = given['pr'] ?? given['ticket'];
    const no = await this.begin(f.flow, { why: 'hand', given, ...(typeof subject === 'string' ? { subject } : {}) });
    if (!no) await this.carryOn();
    return no;
  }

  /** The runs a person started on a ticket or a pull request that did not end yet. */
  async byHand(): Promise<KeptRun[]> {
    return (await this.p.runs.all(this.over)).filter((r) => startOf(r).why === 'hand' && startOf(r).subject !== undefined && !r.lines.some((l) => l.t === 'over'));
  }

  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      for (const f of await this.onFlows('on.time')) await this.time(f).catch((e: unknown) => this.p.log(`"${f.flow.name}" could not be started: ${msg(e)}`));
      await this.carryOn();
    } finally {
      this.busy = false;
    }
  }

  private async time(f: ShelfFlow & { flow: FlowFile }): Promise<void> {
    const w = Object.values(f.flow.steps).find((s) => s.use === 'on.time')!.with!;
    const days = (Array.isArray(w['days']) ? w['days'] : ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) as Day[];
    const now = this.p.now();
    const due = dueRun({ id: f.id, name: f.flow.name, paused: false, trigger: { type: 'time', at: String(w['at']), days, timezone: String(w['zone'] ?? 'local') }, action: { behaviour: '', params: {} }, output: { type: 'inbox' } }, f.sw.upTo, now);
    if (!due) return;
    // the switch is moved on under the lock, by the one window that finds the time not yet accounted for: this is the claim
    let mine = false;
    await this.p.shelf.change(f.id, (s) => ((mine = s.mark === f.sw.mark && s.upTo < due.slotMs), mine ? { ...s, upTo: now } : s));
    if (mine) await this.begin(f.flow, { why: due.catchUp ? 'late' : 'time', given: { day: new Date(due.slotMs).toISOString().slice(0, 10) } });
  }

  private stateOfRun(r: KeptRun): { g: Going; s: RunState } | undefined {
    const c = checkFlow(r.flow, (id) => this.p.catalogue(id));
    if (!c.flow) return undefined;
    const f = folded(c.flow, c.links); // each line of work is one step of the engine
    const g: Going = { run: r.run, flow: f.flow, links: f.links, lines: r.lines };
    return { g, s: stateOf(f.flow, f.links, r.lines, (id) => this.p.catalogue(id)) };
  }

  /** Is there something to do in this run that is not a person's? */
  private needs(r: KeptRun): boolean {
    const x = this.stateOfRun(r);
    if (!x) return true;
    if (x.s.over) return (this.over.add(r.run), false);
    return Object.values(x.s.steps).some((v) => v === 'ready' || v === 'runs') || ended(x.s) || Object.values(x.s.asks).some((a) => !a.again && a.until !== undefined && a.until <= this.p.now());
  }

  /** Is something in this run at work, or about to be? One that only waits for a person is not. */
  private works(r: KeptRun): boolean {
    const s = this.stateOfRun(r)?.s;
    return !!s && !s.over && Object.values(s.steps).some((v) => v === 'ready' || v === 'runs');
  }

  /** Takes up every run that can go on, at most `AT_ONCE` in this window. The others have their turn when one ends. */
  carryOn(): Promise<void> {
    // one look at a time: two at once would each see a free place
    const look = this.looking.then(() => this.look());
    this.looking = look.catch(() => undefined);
    return look;
  }

  private async look(): Promise<void> {
    const open = await this.p.runs.all(this.over);
    const all = open.some(inLine) ? await this.p.runs.all() : open; // the ones that ended count for the hour
    for (const r of open.reverse()) {
      if ([...this.going.values()].filter((x) => !x.waits).length >= AT_ONCE) return;
      if (this.going.has(r.run) || !this.needs(r)) continue;
      const works = (x: KeptRun): boolean => this.works(x);
      // seen without taking it first: a long line costs nothing
      let full = inLine(r) && startOf(r).why !== 'hand' ? this.p.runs.full(r.flow, all, works) : undefined;
      const h = full ? undefined : await this.p.runs.take(r.run);
      if (h) {
        full = await this.p.runs.turn(h, works);
        if (full) await h.free();
      }
      if (full) this.held.set(r.run, full);
      if (!h || full) continue;
      const work = this.with(h, async (e, g) => {
        await e.late(g);
        const was = g.lines.length;
        const out = await e.go(g, false).catch((err: unknown) => {
          if (err instanceof StoppedWaiting) return undefined;
          throw err;
        });
        if (!out) return e.stop(g, STOPPED).then(() => true);
        const { state, held } = out;
        if (!state.over && this.going.get(g.run)?.stop) return e.stop(g, STOPPED).then(() => true);
        if (held === OFF || held === NEWER) return e.stop(g, held).then(() => true);
        if (held) this.held.set(g.run, held);
        else this.held.delete(g.run);
        if (state.over) await this.after(g, state);
        return !held && g.lines.length > was; // one that only waits for work outside is looked at again at the next tick
      })
        .catch((err: unknown) => (this.p.log(`a run of "${r.flow.name}" stopped: ${msg(err)}`), false))
        .then((more) => {
          this.going.delete(r.run);
          // its place is free: the next one in the line. A run that was held waits for the next tick, or this would turn in a circle
          if (more) return this.carryOn().catch((err: unknown) => this.p.log(msg(err)));
          return undefined;
        });
      this.going.set(r.run, { work });
    }
  }

  /** Resolves when nothing runs in this window (for the end of VS Code, and for the tests). */
  async idle(): Promise<void> {
    while (this.going.size) await Promise.all([...this.going.values()].map((x) => x.work));
  }

  private waits(run: string, w: Waiting | undefined): void {
    const mine = this.going.get(run);
    if (!mine) return;
    if (w) mine.waits = w;
    else delete mine.waits;
    if (w) void this.carryOn().catch((err: unknown) => this.p.log(msg(err))); // its place is free meanwhile
  }

  private async with<T>(h: Held, work: (e: FlowEngine, g: Going) => Promise<T>): Promise<T | undefined> {
    const stopBeat = this.p.beat(() => void h.beat().catch(() => undefined));
    try {
      const x = this.stateOfRun(h);
      if (!x) {
        // a step this J.O.B.S does not have any more: said, not tried again for ever
        await h.write({ t: 'over', at: this.p.now(), how: 'stopped', note: 'This J.O.B.S cannot read the flow as it was when the run started.' });
        return undefined;
      }
      const e = new FlowEngine({
        catalogue: (id) => this.p.catalogue(id),
        write: (_run, line) => h.write(line),
        act: async (def, values, at) => {
          const about = startOf(h).given;
          if (def.group === 'Decide') {
            const facts = (await this.p.facts?.(about)) ?? { ...(typeof about['title'] === 'string' ? { title: about['title'] } : {}) };
            const way = decide(x.g.flow.steps[at.step]!, facts);
            return { way };
          }
          if (def.id === 'do.flow') return this.runInside(h.flow, String(values['flow']), about, at);
          return this.p.act(def, values, { ...at, flow: h.flow, about });
        },
        settled: (def, values, at) => (def.id === 'do.flow' ? this.insideStands(`${at.run}|${at.step}`) : this.p.settled ? this.p.settled(def, values, { ...at, flow: h.flow, about: startOf(h).given }) : Promise.resolve('gone' as const)),
        there: (def, values, at) => this.p.there(def, values, at),
        hold: (def) => this.mayGo(h, def),
        now: () => this.p.now(),
      });
      const what = [h.flow.name, startOf(h).subject].filter(Boolean).join(', ');
      return await background({ what, paused: () => this.p.paused?.() === true, stopped: () => this.going.get(h.run)?.stop === true, onWait: (w) => this.waits(h.run, w) }, () => work(e, x.g));
    } catch (err) {
      if (err instanceof Lost) return undefined; // another window goes on with it
      throw err;
    } finally {
      stopBeat();
      await h.free().catch(() => undefined);
    }
  }

  /** Before every step: everything stopped, this flow switched off since, or its money for today gone. */
  private async mayGo(h: Held, def: StepDef): Promise<string | undefined> {
    const start = startOf(h);
    if (this.going.get(h.run)?.stop) return STOPPED;
    const no = await this.p.hold(def, start.given);
    if (no) return no;
    // a basic flow that is off only takes no new tickets
    if (start.why !== 'hand' && !isBasic(h.flow.id)) {
      const f = (await this.p.shelf.all()).find((x) => x.id === h.flow.id);
      if (!f?.on || f.sw.mark !== start.mark) return OFF;
    }
    if (h.flow.limits.again === 'replace' && (await this.p.runs.all(this.over)).some((r) => r.flow.id === h.flow.id && startOf(r).subject === start.subject && startOf(r).at > start.at)) return NEWER;
    const most = h.flow.limits.creditsPerDay;
    if (def.spends && most !== undefined) {
      const day = new Date(this.p.now()).setHours(0, 0, 0, 0);
      const spent = (await this.p.runs.all()).filter((r) => r.flow.id === h.flow.id).flatMap((r) => r.lines).reduce((n, l) => n + (l.t === 'end' && l.at >= day ? (l.credits ?? 0) : 0), 0);
      if (spent >= most) return `It reached its ${most} credits for today.`;
    }
    return undefined;
  }

  private async after(g: Going, s: RunState): Promise<void> {
    this.over.add(g.run);
    let paused = false;
    // a run by hand is a person trying it: it says when it failed, and does not count
    if (s.start?.why !== 'hand' && !isBasic(g.flow.id)) await this.p.shelf.change(g.flow.id, (sw) => {
      if (s.over!.how === 'stopped') return sw;
      const fails = s.over!.how === 'failed' ? sw.fails + 1 : 0;
      paused = fails >= FAILS && !!sw.mark;
      return { ...sw, fails: paused ? 0 : fails, ...(paused ? { mark: '' } : {}) };
    });
    const why = Object.values(g.lines).reverse().find((l) => l.t === 'end' && l.way === 'failed');
    const note = why?.t === 'end' && why.note ? ` ${why.note}` : '';
    if (paused) this.p.notice(`"${g.flow.name}" failed ${FAILS} times in a row, so it is switched off.${note}`, g.flow.id);
    else if (s.over!.how === 'failed') this.p.notice(`"${g.flow.name}" stopped at "${s.over!.note}".${note}`, g.flow.id);
  }

  /** Why a run of this window does not go on now, in words. */
  heldBecause(run: string): string | undefined {
    const w = this.going.get(run)?.waits;
    return w ? `${SERVICE_NAME[w.service]} asked to slow down. It goes on by itself at ${clock(w.until)}.` : this.held.get(run);
  }

  /** The person answered in this window. False: it was answered already, its time ran out, or the run is over. */
  async answer(run: string, step: string, way: string, given?: Given): Promise<boolean> {
    const h = await this.p.runs.take(run);
    if (!h) return false;
    const ok = await this.with(h, (e, g) => e.answer(g, step, way, given));
    if (ok) await this.carryOn();
    return !!ok;
  }

  /** Ends a run, whatever it does. A step this window is in the middle of is finished first. False: another window carries it. */
  async stop(run: string): Promise<boolean> {
    const mine = this.going.get(run);
    const waited = !!mine?.waits;
    if (mine) mine.stop = true; // before anything else: it must not begin one step more
    // a flow that runs as a step of this one ends with it
    for (const r of await this.p.runs.all(this.over)) if (startOf(r).parent?.startsWith(`${run}|`) && !r.lines.some((l) => l.t === 'over')) await this.stop(r.run);
    if (mine) {
      if (waited) await mine.work; // it only waits for a service: it is let go at once, and ends as stopped
      else this.held.set(run, 'It stops after this step.');
      return true;
    }
    const h = await this.p.runs.take(run);
    if (!h) return false;
    await this.with(h, (e, g) => e.stop(g, STOPPED));
    return true;
  }
}

/** The first flow that starts with this tag and has something to do for this ticket: a flow that only looks at it and lets it go leaves it to the next. */
export const takerOf = <F extends Pick<ShelfFlow, 'id' | 'links'> & { flow: FlowFile }>(flows: readonly F[], tag: string, facts: Facts, catalogue: (id: string) => StepDef | undefined): F | undefined =>
  flows.find((f) => startsWith(f.flow, tag) && walk(f.flow, f.links, facts, catalogue).does);
