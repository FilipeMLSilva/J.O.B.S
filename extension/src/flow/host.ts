// Flow mode inside the cockpit: what the screen shows and what its buttons do. The cockpit gives it the queue, its own question card and the functions its own
// buttons call (the ports); the keeper works from here, also while the page is closed. `vscode`-free, so the whole mode is tested without an editor.

import type { Service } from '../pace/pace.js';
import { AT_ONCE_DEFAULT, AT_ONCE_MAX, TRIES, WITH_PEOPLE_DEFAULT, flowOpen, hold, lanes, moveId, nextTickets, failedFlow, plainTitle, noteHand, noteMerged, noteRound, stoppedShort, NO_MEMORY, pausedBecause, PLACES, repairOf, retry, CIRCLES, reviewLanes, reviewMove, type FlowInput, type FlowsNow, type FlowMemory, type FlowSettings, type Lane, type Move } from './core.js';
import { Keeper, LOOK_MS, type Carried } from './keeper.js';
import { askLabel, type FlowPane, type FlowView, WorkBook } from './render.js';
import type { FlowStore } from './store.js';
import type { SkipSettings } from '../autonomy/perGate.js';
import type { DecisionRecord } from '../rlcd/decisionLog.js';
import type { QueueItem } from '../queue/states.js';

/** While Flow is on the tickets and pull requests are read again this often (the cockpit's own reads wait for the page to be in front). */
export const READ_EVERY_MS = 2 * 60_000;

/** The settings as they are kept: a number out of range, or words in its place, is the default. */
export function flowSettings(get: (name: string) => unknown): FlowSettings {
  const num = (name: string, def: number, max: number): number => {
    const v = get(name);
    return typeof v === 'number' && Number.isFinite(v) && v >= 1 ? Math.min(max, Math.floor(v)) : def;
  };
  return { atOnce: num('atOnce', AT_ONCE_DEFAULT, AT_ONCE_MAX), withPeople: num('withPeople', WITH_PEOPLE_DEFAULT, 50), free: get('unassigned') === true };
}

/** Flow begins one piece of model work at a time: a start reads the ticket, its links and the code. */
const START_GAP_MS = 15_000;

export interface FlowPorts {
  store: FlowStore;
  /** `jobs.flow.<name>`. */
  get(name: string): unknown;
  set(name: 'on' | 'atOnce' | 'unassigned' | 'offered', value: unknown): Promise<void>;
  skips(): SkipSettings;
  stopped(): boolean;
  /** How many questions stand open in the page, above everything else. */
  asked(): number;
  /** Dev is the mode J.O.B.S runs in (PO has no development). */
  dev(): boolean;
  /** The queue as it is now. Undefined: this window has not read Jira and GitHub yet. */
  queue(): Omit<FlowInput, 'memory' | 'now' | 'settings'> | undefined;
  /** Both were really read a short while ago. What is older, or comes from the disk, is shown but nothing is started on it. */
  fresh(): boolean;
  /** Builds the queue again from what was read: the page does it when it draws, and it may be closed. */
  rebuild(): void;
  /** Asks for a fresh read of both; cheap when one just ran. */
  read(): void;
  carry(m: Move): Promise<Carried>;
  /** The flows as they are now: the person's own that start with a tag, and what the basic ones do. */
  flows?(): Promise<FlowsNow>;
  /** The flows and every piece of work in them, for the rows of the page. */
  book?(v: FlowView): WorkBook;
  /** How long this service still wants quiet. */
  quiet?(s: Service): number;
  /** The cockpit's decision card for an item, with this as its small line. Undefined: it draws none. */
  card(itemId: string, label: string): string | undefined;
  /** Loads what the card and the pane of an item need (its ticket, its pull request's state). */
  load(itemId: string): void;
  /** The cockpit's selection: what its buttons act on. */
  point(itemId: string | undefined): void;
  criteria(key: string): readonly { text: string; done: boolean }[] | undefined;
  did(lane: Lane): readonly string[];
  /** The places (index in PLACES) this ticket's run went past, because the person left the step out. */
  leftOut(key: string): readonly number[];
  credits(key: string): number | undefined;
  creditsToday(): number | undefined;
  mergeRow(itemId: string): { id: string; sha: string; title: string; facts: string; busy?: boolean; error?: string } | undefined;
  merge(itemId: string, sha: string): Promise<{ ok: boolean; message: string }>;
  decisions(since: number): readonly DecisionRecord[];
  /** Opens the ticket's chat with these words in its box, not sent. */
  words(key: string, text: string): Promise<void>;
  trace(line: string): void;
  changed(): void;
  now?: () => number;
}

const startOfDay = (now: number): number => new Date(now).setHours(0, 0, 0, 0);
const clock = (at: number): string => new Date(at).toTimeString().slice(0, 5);
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

/** A decision the machine took, in the two lines the screen has: what it chose, and the question it answered. */
export function decidedLine(d: DecisionRecord): { id: string; key: string; what: string; why: string } | undefined {
  const label = (id: string): string => d.options.find((o) => o.id === id)?.label ?? id;
  const what = d.words?.trim() || d.chosen.map(label).join(', ');
  return what ? { id: `${d.at}|${d.key}`, key: d.key, what: cut(what.replace(/\s+/g, ' '), 110), why: cut(d.question.replace(/\s+/g, ' '), 140) } : undefined;
}

export class FlowHost {
  private mem: FlowMemory = NO_MEMORY;
  private loaded = false;
  private paneKey: string | undefined;
  private allId: string | undefined;
  private message: string | undefined;
  private asked: string | undefined;
  private only: 'need' | undefined;
  private shut: string[] = [];
  private timer: ReturnType<typeof setInterval> | undefined;
  private readAt = -Infinity;
  readonly keeper: Keeper;

  constructor(private readonly p: FlowPorts) {
    this.keeper = new Keeper({
      on: () => this.working(),
      look: () => {
        if (!this.p.fresh()) return undefined;
        this.p.rebuild();
        const q = this.p.queue();
        return q ? { ...q, ...(this.flowsNow ? { flows: this.flowsNow } : {}), settings: this.settings() } : undefined;
      },
      ready: () => this.readFlows(),
      carry: (m) => this.p.carry(m),
      quiet: (s) => this.p.quiet?.(s) ?? 0,
      gapMs: START_GAP_MS,
      store: p.store,
      trace: p.trace,
      changed: (mem) => this.keep(mem),
      now: () => this.now(),
    });
  }

  private flowsNow: FlowsNow | undefined;
  async readFlows(): Promise<void> {
    if (this.p.flows) this.flowsNow = await this.p.flows();
  }
  mergedAt(ticket: string): number | undefined {
    return this.mem.merged.find((m) => m.key.toUpperCase() === ticket.toUpperCase())?.at;
  }
  /** A flow began a review, or the answer to one. */
  async began(m: Move): Promise<void> {
    await this.change((mem) => noteRound(mem, m));
  }
  /** The person started a flow of theirs on a ticket or a pull request. */
  async handed(key: string, tags: readonly string[], id: string): Promise<void> {
    await this.change((mem) => noteHand(mem, tags, key, id, this.now()));
  }
  /** How many more tickets may begin now; the one that asks does not count itself. Work a flow begins keeps to the same number as Flow's own. */
  room(ticket: string): number {
    const i = this.input();
    return i ? this.settings().atOnce - lanes(i).filter((l) => l.state === 'run' && l.key !== ticket.toUpperCase()).length : 0;
  }

  private now(): number {
    return (this.p.now ?? Date.now)();
  }
  private keep(mem: FlowMemory): void {
    this.mem = mem;
    this.loaded = true;
    this.p.changed();
  }
  settings(): FlowSettings {
    return flowSettings(this.p.get);
  }

  // --------------------------------------------------------------------------------------------------------------------- the mode

  open(): { open: boolean; missing: string[] } {
    return flowOpen(this.p.skips());
  }
  /** The mode when the setting could not be written (the editor refuses while the person's settings file has changes that are not saved): it holds for this window. */
  private unsaved: boolean | undefined;
  private isOn(): boolean {
    const kept = this.p.get('on') === true;
    if (this.unsaved === kept) this.unsaved = undefined;
    return this.unsaved ?? kept;
  }
  private async turn(on: boolean): Promise<void> {
    this.unsaved = on;
    try {
      await this.p.set('on', on);
    } catch (err) {
      this.p.trace(`[jobs-flow] the mode could not be saved: ${String(err)}`);
      if (on) this.message = 'Flow is on in this window. It could not be saved for the next one: your settings file has changes that are not saved.';
    }
  }

  /** Flow is the mode shown. It stays the mode while Stop all is on (the kill switch empties the switches' state for its time, and nothing else changed). */
  shown(): boolean {
    return this.isOn() && this.p.dev() && (this.p.stopped() || this.open().open);
  }
  /** The keeper may make a move. */
  working(): boolean {
    return this.shown() && !this.p.stopped();
  }
  /** The offer was answered in this window: it stays answered here also when the setting could not be written, and is written again on the way out. */
  private saidOffered = false;
  private async answered(): Promise<void> {
    this.saidOffered = true;
    if (this.p.get('offered') === true) return;
    await this.p.set('offered', true).catch((err: unknown) => this.p.trace(`[jobs-flow] that the offer was answered could not be saved: ${String(err)}`));
  }
  /** Dev mode offers Flow once: every switch is on and the person never entered it nor said "Not now". */
  offers(): boolean {
    return !this.saidOffered && this.p.dev() && !this.isOn() && this.p.get('offered') !== true && this.open().open;
  }

  async enter(): Promise<boolean> {
    if (!this.p.dev() || !this.open().open) return false;
    this.message = undefined;
    await this.turn(true);
    await this.answered();
    this.beat(true);
    return true;
  }
  /** Dev or PO was pressed. What runs goes on; nothing new is taken. */
  async leave(): Promise<void> {
    if (!this.isOn()) return;
    this.paneKey = this.allId = this.message = undefined;
    await this.turn(false);
    await this.answered();
    this.p.changed();
  }

  /** Once per window. The timer runs always and does nothing while Flow is off. */
  run(): { dispose(): void } {
    void this.readFlows().catch((err: unknown) => this.p.trace(`[jobs-flow] the flows could not be read: ${String(err)}`));
    void this.p.store.load().then((m) => this.keep(m), (err: unknown) => this.p.trace(`[jobs-flow] its memory could not be read: ${String(err)}`));
    this.timer = setInterval(() => this.beat(), LOOK_MS);
    this.timer.unref?.();
    return { dispose: () => clearInterval(this.timer) };
  }
  private beat(now = false): void {
    if (!this.working()) return;
    if (now || this.now() - this.readAt >= READ_EVERY_MS) {
      this.readAt = this.now();
      this.p.read();
    }
    void this.keeper.look();
  }
  /** The queue changed: look at once instead of at the next beat. */
  woke(): void {
    if (this.working()) void this.keeper.look();
  }

  // --------------------------------------------------------------------------------------------------------------------- the screen

  /** The item whose whole focus is open over Flow ("See everything"). */
  get all(): string | undefined {
    return this.allId;
  }

  /** What the machine knows now: the queue, the flows and its memory. For the Flows page too. */
  knows(): FlowInput | undefined {
    return this.input();
  }
  /** The page, with the rows in it. */
  page(): FlowView {
    const v = this.view();
    return this.p.book ? { ...v, book: this.p.book(v) } : v;
  }
  private input(): FlowInput | undefined {
    const q = this.p.queue();
    return q ? { ...q, ...(this.flowsNow ? { flows: this.flowsNow } : {}), memory: this.mem, settings: this.settings(), now: this.now() } : undefined;
  }

  view(): FlowView {
    const i = this.input();
    const settings = this.settings();
    const stopped = this.p.stopped();
    const day = startOfDay(this.now());
    const decided = this.p.decisions(day).flatMap((d) => (d.by === 'person' ? [] : (decidedLine(d) ?? [])));
    const merged = this.mem.merged.filter((m) => m.at >= day).map((m) => {
      const credits = this.p.credits(m.key);
      return { key: m.key, title: m.title, at: clock(m.at), ...(credits !== undefined ? { credits } : {}) };
    });
    const today = this.p.creditsToday();
    const rest = { settings, decided, merged, asked: this.p.asked(), ...(this.only ? { only: this.only } : {}), shut: this.shut, ...(stopped ? { stopped } : {}), ...(today !== undefined ? { creditsToday: today } : {}), ...(this.message ? { message: this.message } : {}) };
    if (!i || !this.loaded) return { ...rest, reading: true, lanes: [], merges: [], next: [] };
    const ls = lanes(i);
    const merges = ls.filter((l) => l.state === 'merge').flatMap((l) => {
      const m = this.p.mergeRow(l.itemId);
      return m ? [{ lane: l, pr: l.pr ?? m.id, title: plainTitle(m.title, l.key), facts: m.facts, token: `${l.itemId}@${m.sha}`, ...(m.busy ? { busy: true } : {}), ...(m.error ? { error: m.error } : {}) }] : [];
    });
    const rv = reviewLanes(i);
    const asks = [...ls, ...rv].filter((l) => l.state === 'need');
    const first = asks.find((l) => l.itemId === this.asked) ?? asks[0]; // the question on screen stays there until it is answered: a new one never pushes it away
    if (first?.itemId !== this.asked) {
      this.asked = first?.itemId;
      if (first) this.p.load(first.itemId);
    }
    const paused = pausedBecause(i, ls);
    const late = this.p.fresh() ? undefined : 'Jira or GitHub did not answer for a while. What runs goes on; a new ticket starts when both answer again.';
    const open = this.paneKey ? ls.find((l) => l.key === this.paneKey) : undefined;
    const proved: Record<string, { done: number; of: number }> = {};
    for (const l of ls) {
      const c = this.p.criteria(l.key);
      if (c?.length) proved[l.key] = { done: c.filter((x) => x.done).length, of: c.length };
    }
    const without: Record<string, readonly number[]> = {};
    for (const l of ls) {
      const at = this.p.leftOut(l.key);
      if (at.length) without[l.key] = at;
    }
    // what nothing proved is said where the person decides: on the merge card
    for (const m of merges) {
      const c = proved[m.lane.key];
      if (c && c.done < c.of) m.facts = `${m.facts} · ${c.of - c.done} of ${c.of} criteria not proved`;
      const w = without[m.lane.key];
      if (w) m.facts = `${m.facts} · without ${w.map((n) => PLACES[n]).join(', ')}`;
    }
    const busy = new Set(ls.map((l) => l.key));
    return {
      ...rest,
      lanes: ls,
      ...(rv.length ? { reviews: rv } : {}),
      proved,
      without,
      merges,
      next: nextTickets(i).filter((n) => !busy.has(n.key)),
      ...(paused ?? late ? { paused: paused ?? late! } : {}),
      ...(first ? { ask: { lane: first, of: asks.length, ...this.askOf(i, first, asks.length) } } : {}),
      ...(open ? { pane: this.paneOf(open) } : {}),
    };
  }

  /** The cockpit's card, unless what the ticket waits for is that three tries failed: then the reason, and a way to try again. */
  private askOf(i: FlowInput, l: Lane, of: number): { card?: string; why?: string } {
    const it = i.items.flatMap((x): QueueItem[] => [x, ...(x.children ?? [])]).find((x) => x.id === l.itemId);
    const m = it ? (stoppedShort(it) ? ({ do: 'resume', key: l.key } as const) : l.review ? reviewMove(it) : repairOf(it, l.key)) : undefined;
    if (l.caption === CIRCLES) return { why: l.review ? 'Changes were asked and made, and the review still asks for more. Read the two sides and decide, or give it three more rounds.' : 'The reviewers asked for changes, J.O.B.S made them, and they ask again. Tell it what to do in the chat, or give it three more rounds.' };
    const t = m ? (this.mem.tries[moveId(m)] ?? (m.do === 'address' && it ? failedFlow(it, i) : undefined)) : undefined;
    if (t && t.n >= TRIES) return { why: t.why ? `The last one: ${t.why}` : 'The last one ended and the problem is still there.' };
    const card = this.p.card(l.itemId, askLabel(l, of));
    return card ? { card } : it?.reason ? { why: it.reason } : {};
  }

  private paneOf(l: Lane): FlowPane {
    const credits = this.p.credits(l.key);
    return { lane: l, criteria: this.p.criteria(l.key) ?? [], did: this.p.did(l).slice(0, 8), ...(credits !== undefined ? { credits } : {}) };
  }

  // -------------------------------------------------------------------------------------------------------------------- the buttons

  /** True when the act is Flow's (and was carried out). */
  async act(id: string, data: string | undefined): Promise<boolean> {
    try {
      if (!(await this.press(id, data))) return false;
    } catch (err) {
      this.message = `That did not work: ${err instanceof Error ? err.message : String(err)}`; // said on this page: the cockpit's own line is not on it
    }
    this.p.changed();
    this.woke();
    return true;
  }
  private async press(id: string, data: string | undefined): Promise<boolean> {
    switch (id) {
      case 'flow-lane': {
        const l = this.laneBy((x) => x.key === data);
        this.paneKey = l && this.paneKey !== l.key ? l.key : undefined;
        if (l && this.paneKey) this.p.load(l.itemId);
        break;
      }
      case 'flow-all':
        this.allId = data || undefined;
        this.paneKey = undefined;
        this.p.point(this.allId);
        if (this.allId) this.p.load(this.allId);
        break;
      case 'flow-only':
        this.only = data === 'need' ? 'need' : undefined;
        break;
      case 'flow-fold': {
        if (data !== '*') this.shut = this.shut.includes(data ?? '') ? this.shut.filter((x) => x !== data) : [...this.shut, data ?? ''];
        else this.shut = this.p.book ? ((ids) => (ids.every((x) => this.shut.includes(x)) ? [] : ids))(this.p.book(this.view()).flows.map((f) => f.id)) : [];
        break;
      }
      case 'flow-hold':
      case 'flow-take':
        if (data) await this.change((m) => hold(m, data, id === 'flow-hold'));
        break;
      case 'flow-retry':
        if (data) await this.change((m) => retry(m, data, ((l) => (l?.repo && l.pr ? `${l.repo}${l.pr}` : undefined))(this.view().lanes.find((l) => l.key === data))));
        break;
      case 'flow-at-once':
        await this.p.set('atOnce', Math.max(1, Math.min(AT_ONCE_MAX, Math.floor(Number(data)) || AT_ONCE_DEFAULT)));
        break;
      case 'flow-free':
        await this.p.set('unassigned', !this.settings().free);
        break;
      case 'flow-later':
        await this.answered();
        break;
      case 'flow-change': {
        const d = this.p.decisions(startOfDay(this.now())).find((x) => `${x.at}|${x.key}` === data);
        const line = d ? decidedLine(d) : undefined;
        if (d && line) await this.p.words(d.key, `You decided this by yourself: "${line.what}" (the question was: ${line.why}). I want it another way: `);
        else this.message = 'That decision is not in the record any more.';
        break;
      }
      case 'flow-merge':
        await this.merge(data ?? '');
        break;
      default:
        return false;
    }
    return true;
  }

  private laneBy(is: (l: Lane) => boolean): Lane | undefined {
    const i = this.input();
    return i ? lanes(i).find(is) : undefined;
  }
  private async change(f: (m: FlowMemory) => FlowMemory): Promise<void> {
    this.keep(await this.p.store.update(f));
  }

  /** The click on Merge: each pull request it names, at the commit the page showed, one after another. Nothing else in Flow calls this. */
  private async merge(data: string): Promise<void> {
    const said = new Map<string, string[]>(); // the same reason is said once, for all it is about
    const say = (about: string, why: string): void => void said.set(why, [...(said.get(why) ?? []), about]);
    for (const token of data.split(/\s+/).filter(Boolean)) {
      const at = token.lastIndexOf('@');
      const [id, sha] = [token.slice(0, at), token.slice(at + 1)];
      const l = this.laneBy((x) => x.itemId === id && x.state === 'merge');
      if (!l || !sha) {
        say('', 'A pull request changed since the page showed it, so it was not merged.');
        continue;
      }
      const out = await this.p.merge(id, sha).catch((err: unknown) => ({ ok: false, message: err instanceof Error ? err.message : String(err) }));
      if (out.ok) await this.change((m) => noteMerged(m, { key: l.key, title: l.title, at: this.now() }));
      else say(l.pr ?? l.key, out.message);
    }
    this.message = said.size ? [...said].map(([why, about]) => (about.some(Boolean) ? `${about.join(', ')}: ${why}` : why)).join(' ') : undefined;
  }
}
