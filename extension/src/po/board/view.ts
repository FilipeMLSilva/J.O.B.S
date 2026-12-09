// S4 M2/M3: the Board's behaviour: which project, the lane mode and filters, the card menu, and what each click does. Free of `vscode`: every effect is a port. A click that changes
// something is ONE registry call (the same entries the chat tools and the commands run), so the panel cannot drift from them; a read is read-only and cached (on open and on Refresh,
// kept five minutes, one project at a time). A quick action's click is the person's yes for exactly the words the registry shows; what is bigger (Close, a tagged ticket's move, a
// dispatch that starts model calls) asks first in a modal that says it.

import type { PoCall, PoCloseGuardPort, PoLifecycleConfig, PoParams, PoResult } from '../actions/types.js';
import type { BatchDraft } from '../actions/types.js';
import { consentFor } from '../actions/registry.js';
import { buildBoard, layoutBoard, readBoard, type BoardCard, type BoardColumnId, type BoardJira, type BoardRead, type LaneBy } from './model.js';
import type { BoardPrefs } from './prefs.js';
import { renderBoard, type BoardMenu, type BoardViewState, type CloseGuard } from './render.js';
import { rawLines } from '../batch/split.js';

export const BOARD_TTL_MS = 5 * 60_000;

export interface BoardViewPorts {
  jira: BoardJira;
  lifecycle(): PoLifecycleConfig;
  /** The configured projects with Jira's name when it is known. */
  projects(): { key: string; name?: string }[];
  /** Every local draft (a Create ticket, a batch ticket). */
  drafts(): BatchDraft[];
  /** Draft numbers an agent is writing right now. */
  agentDrafting?(): ReadonlySet<string>;
  /** The tickets that moved backwards (the tracker's `moved-back` items), key -> the stage they came from. */
  movedBack?(project: string): ReadonlyMap<string, string>;
  registry: { invoke(id: string, raw: unknown, call: PoCall): Promise<PoResult>; confirmationFor(id: string, raw: unknown): { ok: true; text: string; params: PoParams } | { ok: false; message: string } };
  /** Asks the person in plain words (a modal in the editor). */
  confirm(text: string): Promise<boolean>;
  /** A question with two answers; the index of the chosen one, undefined when dismissed. */
  choose(text: string, options: readonly string[]): Promise<number | undefined>;
  /** A line of text from the person (the ticket a duplicate duplicates); undefined when dismissed. */
  ask(prompt: string, placeholder?: string): Promise<string | undefined>;
  guard?: PoCloseGuardPort;
  /** The Jira pacer's queue; a ticket with a queued mass action is not closed from the watched board. */
  pacer?: { queued(): string[] };
  /** A Jira ticket's or a Confluence page's text, read-only (for "Dispatch agent: draft from..."). */
  readSource?(source: 'ticket' | 'page', ref: string): Promise<{ ok: boolean; message: string; text?: string; label?: string }>;
  prefs?: BoardPrefs;
  now(): number;
  changed(): void;
  /** Show a ticket or a draft in the focus (a card's Open). `acs` opens its ACs tab. */
  open(key: string, how?: { acs?: boolean }): void;
  /** The Overview (← Overview). */
  overview(): void;
  /** A timer (default setTimeout); returns its cancel. Test seam. */
  later?(fn: () => void, ms: number): () => void;
  /** A pause between writes and before a retry (default a real wait). Test seam. */
  sleep?(ms: number): Promise<void>;
  /** The window's Jira pacer: each write waits its turn there and its card reads Queued meanwhile. */
  pace?: { run<T>(key: string, fn: () => Promise<T>): Promise<T>; mark(keys: readonly string[]): void; unmark(key: string): void };
}

/** "Mark refined" and "Tag Refine by Devs" clicks wait this long after the last one, then go to Jira together (one write at a time, one board read at the end). */
export const QUEUE_IDLE_MS = 1500;
/** The pause between two queued writes, so a batch does not burst Jira's rate limit. */
export const QUEUE_GAP_MS = 400;
/** Jira said "too many requests" (429): wait (its Retry-After, else a growing wait), then try the same write again, at most this many times (it was not applied, so a retry writes it once). */
export const RATE_RETRIES = 6;
/** The longest wait between two writes after Jira pushed back: the rest of the batch goes at this pace. */
export const QUEUE_GAP_MAX_MS = 5000;
const retryAfterMs = (message: string): number | undefined => {
  const m = /retry after (\d+) s/i.exec(message);
  return m ? Number(m[1]) * 1000 : undefined;
};
const RATE_LIMITED = /\bHTTP 429\b|too many requests|rate.?limit/i;

type Queued = { key: string; kind: 'refined'; devsRefined: boolean } | { key: string; kind: 'tag' };

const KEY_RE = /^[A-Za-z][A-Za-z0-9_]*-\d{1,9}$/;
export const STAGE_WORD: Readonly<Record<BoardColumnId, string>> = { drafts: 'Drafts', poCheck: 'Ready to create', refining: 'Refine by Devs', readyForCheck: 'Refined', backlogReady: 'Ready' };

export class BoardView {
  private project: string | undefined;
  private shown = false;
  private reads = new Map<string, BoardRead>();
  private loading = new Set<string>();
  private lane: LaneBy;
  private text = '';
  private labels: string[] = [];
  private components: string[] = [];
  private assignee: string | undefined;
  private filterOpen = false;
  private assigneeMenu = false;
  private projectMenu = false;
  private collapsed = new Map<string, Set<string>>();
  private checked = new Set<string>();
  private menu: BoardMenu | undefined;
  private busyKey: string | undefined;
  private busy: string | undefined;
  private message: string | undefined;
  /** The watched-board closes whose consent card is open, by ticket and action: one card at a time. */
  private readonly closing = new Set<string>();
  private refusedKey: string | undefined;
  private dispatch: { source: 'text' | 'ticket' | 'page'; text: string; plan?: string } | undefined;
  /** The guard answers that belong to the menu that asked (a stale one is dropped). */
  private menuSeq = 0;
  /** The menu's fresh check found the ticket started: the board is read again once the menu closes (the card leaves Refining then, not under the person's pointer). */
  private reloadOnClose = false;
  /** The writes waiting for the person to stop clicking (one per ticket: a later click on the same ticket replaces the earlier). */
  private queue = new Map<string, Queued>();
  private cancelFlush: (() => void) | undefined;
  private flushing: Promise<void> | undefined;

  constructor(private readonly p: BoardViewPorts) {
    this.lane = p.prefs?.lane() ?? 'epic';
  }

  get isShown(): boolean {
    return this.shown;
  }

  get current(): string | undefined {
    return this.project;
  }

  /** Opens the Board of a project (the last one, or the first configured). Reads it when nothing fresh is kept. */
  open(project?: string): string {
    const known = this.p.projects().map((x) => x.key);
    const want = (project ?? this.project ?? this.p.prefs?.project() ?? known[0] ?? '').toUpperCase();
    if (!want || (known.length > 0 && !known.includes(want))) {
      this.message = want ? `${want} is not one of the configured projects (${known.join(', ') || 'none yet'}).` : 'Pick your projects in Settings (jobs.po.projects) first.';
      this.shown = !!this.project;
      this.p.changed();
      return this.message;
    }
    this.project = want;
    this.p.prefs?.setProject(want);
    this.shown = true;
    this.message = undefined;
    this.menu = undefined;
    this.projectMenu = this.assigneeMenu = false;
    const r = this.reads.get(want);
    if (!r || this.p.now() - r.at >= BOARD_TTL_MS) void this.load(want);
    this.p.changed();
    return `The Board of ${want} is open.`;
  }

  /** The title of a card on this Board (for a ticket the tracker does not list). */
  cardTitle(key: string): string | undefined {
    return this.card(key)?.title;
  }

  hide(): void {
    this.shown = false;
    this.menu = undefined;
  }

  /** The queue is sending: each write's "activity" does not read the board again (that was 3 Jira searches per write, the burst behind the 429s); it is read once at the end. */
  private get holdReads(): boolean {
    return this.flushing !== undefined || this.queue.size > 0;
  }

  /** (Re)reads the project: on open when stale, on Refresh, and after a write. */
  async load(project: string, force = true): Promise<void> {
    if (this.loading.has(project)) return;
    if (!force && this.reads.get(project) && this.p.now() - this.reads.get(project)!.at < BOARD_TTL_MS) return;
    this.loading.add(project);
    this.p.changed();
    try {
      this.reads.set(project, await readBoard({ jira: this.p.jira, project, lifecycle: this.p.lifecycle(), now: () => this.p.now() }));
    } finally {
      this.loading.delete(project);
      this.p.changed();
    }
  }

  /** The chat (or another window) moved something: the open Board reads again. */
  changedElsewhere(): void {
    if (this.shown && this.project && !this.holdReads) void this.load(this.project);
  }

  // ---- drawing --------------------------------------------------------------------------------------------------------------------

  private model() {
    const project = this.project ?? '';
    return buildBoard({
      project,
      ...(this.reads.get(project) ? { read: this.reads.get(project)! } : {}),
      drafts: this.p.drafts(),
      lifecycle: this.p.lifecycle(),
      ...(this.p.agentDrafting ? { agentDrafting: this.p.agentDrafting() } : {}),
      ...(this.p.movedBack ? { movedBack: this.p.movedBack(project) } : {}),
    });
  }

  private card(key: string): BoardCard | undefined {
    return this.model().cards.find((c) => c.key === key);
  }

  html(): string {
    const m = this.model();
    const project = this.project ?? '';
    if (!this.collapsed.has(project)) this.collapsed.set(project, this.p.prefs?.collapsed(project) ?? new Set());
    const state: BoardViewState = {
      model: m,
      projects: this.p.projects(),
      ...(this.projectMenu ? { projectMenu: true } : {}),
      lane: this.lane,
      text: this.text,
      labels: this.labels,
      components: this.components,
      ...(this.assignee ? { assignee: this.assignee } : {}),
      ...(this.filterOpen ? { filterOpen: true } : {}),
      ...(this.assigneeMenu ? { assigneeMenu: true } : {}),
      collapsed: this.collapsed.get(project)!,
      checked: this.checked,
      ...(this.menu ? { menu: this.menu } : {}),
      ...(this.busyKey ? { busyKey: this.busyKey } : {}),
      ...(this.busy ? { busy: this.busy } : {}),
      ...(this.message ? { message: this.message } : {}),
      ...(this.loading.has(project) ? { loading: true } : {}),
      ...(this.dispatch ? { dispatch: this.dispatch } : {}),
      now: this.p.now(),
      lanes: layoutBoard(m.cards, this.lane, { text: this.text, labels: this.labels, components: this.components, ...(this.assignee ? { assignee: this.assignee } : {}) }),
      ...(this.refusedKey ? { refusedKey: this.refusedKey } : {}),
      ...(this.queue.size ? { queued: new Set(this.queue.keys()) } : {}),
      ...(this.flushing ? { sending: true } : {}),
    };
    return renderBoard(state);
  }

  // ---- queued writes ----------------------------------------------------------------------------------------------------------

  /** The tickets waiting to be sent (the cards say "Queued"). */
  get queuedKeys(): ReadonlySet<string> {
    return new Set(this.queue.keys());
  }

  private enqueue(items: readonly Queued[], now = false): void {
    for (const q of items) this.queue.set(q.key, q);
    this.cancelFlush?.();
    this.cancelFlush = undefined;
    const n = this.queue.size;
    this.message = now ? `Sending ${n} ticket${n === 1 ? '' : 's'} to Jira, one at a time.` : `${n} ticket${n === 1 ? '' : 's'} queued. J.O.B.S sends them to Jira together once you stop clicking.`;
    this.p.changed();
    if (now) void this.flush();
    else {
      const later = this.p.later ?? ((fn: () => void, ms: number) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      });
      this.cancelFlush = later(() => void this.flush(), QUEUE_IDLE_MS);
    }
  }

  /** Sends every queued write, one at a time with a pause, retrying a write Jira refused for its rate limit; then reads the board ONCE. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    if (this.queue.size === 0) return Promise.resolve();
    this.cancelFlush?.();
    this.cancelFlush = undefined;
    this.flushing = this.sendQueued().finally(() => {
      this.flushing = undefined;
      if (this.queue.size) this.enqueue([]); // clicked while it was sending: those wait for the next quiet moment
    });
    return this.flushing;
  }

  private async sendQueued(): Promise<void> {
    const sleep = this.p.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const done: string[] = [];
    const failed: string[] = [];
    let first = true;
    let gap = QUEUE_GAP_MS;
    const pace = this.p.pace;
    const marked = pace ? [...this.queue.keys()] : [];
    pace?.mark(marked);
    const left = new Set(marked);
    const unmark = (k: string): void => {
      if (left.delete(k)) pace!.unmark(k);
    };
    try {
      while (this.queue.size) {
        const [key, q] = this.queue.entries().next().value as [string, Queued];
        if (!first && !pace) await sleep(gap);
        first = false;
        unmark(key);
        const [action, params] = q.kind === 'refined' ? ['moveTicket', { key, stage: 'readyForCheck', ...(q.devsRefined ? { devsRefined: true } : {}) }] as const : ['tagRefineByDevs', { key }] as const;
        let r: PoResult | undefined;
        for (let attempt = 0; ; attempt++) {
          r = pace ? await pace.run(key, () => this.call(action, params, { key })) : await this.call(action, params, { key });
          if (!r || r.ok || !RATE_LIMITED.test(r.message) || attempt >= RATE_RETRIES) break;
          // Jira's own Retry-After when it gave one, else 2, 4, 8 ... s (at most a minute); the rest of the batch then goes slower
          const wait = Math.min(retryAfterMs(r.message) ?? 2000 * 2 ** attempt, 60_000);
          gap = Math.min(gap * 2, QUEUE_GAP_MAX_MS);
          this.busy = `Jira asked J.O.B.S to slow down: ${key} is sent again in ${Math.round(wait / 1000)} s (${this.queue.size - 1} more waiting, then one every ${(gap / 1000).toFixed(1)} s).`;
          this.p.changed();
          await sleep(wait);
        }
        if (this.queue.get(key) === q) this.queue.delete(key); // clicked again while it was sending: that newer click stays queued
        if (r?.ok) {
          done.push(key);
          if (q.kind === 'refined') this.checked.delete(key);
        } else failed.push(`${key}${r ? ` (${r.message.replace(/\s+/g, ' ').slice(0, 120)})` : ''}`);
      }
    } finally {
      for (const k of [...left]) unmark(k);
    }
    if (this.project && done.length) await this.load(this.project);
    this.busy = undefined;
    this.message = [done.length ? `Sent ${done.length} ticket${done.length === 1 ? '' : 's'} to Jira: ${done.join(', ')}.` : '', failed.length ? `Not written: ${failed.join('; ')}.` : ''].filter(Boolean).join(' ') || 'Nothing was written.';
    this.p.changed();
  }

  /** A card's "Mark refined": its devsRefined answer now (the card still shows the tag), its write once the person stops clicking. */
  private async queueRefined(key: string): Promise<void> {
    const c = this.card(key);
    if (!c || c.local) return this.say(`${key} is a draft: it moves when it is created.`);
    const refined = await this.devsRefined(c, STAGE_WORD.readyForCheck);
    if (refined === undefined) return this.say('Nothing was moved.');
    this.enqueue([{ key, kind: 'refined', devsRefined: refined }]);
  }

  /** The Refining cards the board shows now (the filter applies), real tickets only. */
  private refiningShown(): BoardCard[] {
    const lanes = layoutBoard(this.model().cards, this.lane, { text: this.text, labels: this.labels, components: this.components, ...(this.assignee ? { assignee: this.assignee } : {}) });
    return lanes.flatMap((l) => l.columns.refining).filter((c) => !c.local);
  }

  /** "Mark all refined" / "Tag all Refine by Devs" over the Refining cards shown: one yes for the list, then the queue sends them. */
  private async bulk(kind: 'refined' | 'tag'): Promise<void> {
    const cards = this.refiningShown().filter((c) => kind === 'refined' || !c.tagged);
    if (cards.length === 0) return this.say(kind === 'refined' ? 'No ticket in Refine by Devs to mark.' : 'Every ticket in Refine by Devs already carries the tag.');
    const keys = cards.map((c) => c.key);
    const list = `${keys.slice(0, 20).join(', ')}${keys.length > 20 ? `, and ${keys.length - 20} more` : ''}`;
    const text = kind === 'refined' ? `Mark ${keys.length} ticket${keys.length === 1 ? '' : 's'} in Refine by Devs as refined: ${list}. They are sent to Jira one at a time.` : `Flag ${keys.length} ticket${keys.length === 1 ? '' : 's'} for the developers to refine (Refine by Devs): ${list}. They are sent to Jira one at a time.`;
    if (!(await this.p.confirm(text))) return this.say('Nothing was written.');
    let devs = false;
    const tagged = cards.filter((c) => c.tagged);
    if (kind === 'refined' && tagged.length) {
      const i = await this.p.choose(`${tagged.length} of them carry the Refine by Devs tag (${tagged.map((c) => c.key).slice(0, 12).join(', ')}). Did the developers refine them? The tag is removed only if you say they did.`, ['Yes, they refined them: remove the tag', 'No: keep the tag']);
      if (i === undefined) return this.say('Nothing was moved.');
      devs = i === 0;
    }
    this.enqueue(cards.map((c) => (kind === 'refined' ? { key: c.key, kind, devsRefined: Boolean(c.tagged) && devs } : { key: c.key, kind })), true);
  }

  // ---- clicks ---------------------------------------------------------------------------------------------------------------------

  private say(text: string): void {
    this.message = text;
    this.busy = undefined;
    this.busyKey = undefined;
    this.p.changed();
  }

  /** One registry call with the panel's own yes for exactly the text the registry asks, optionally after a modal that says it. */
  private async call(action: string, params: PoParams, o: { ask?: boolean; key?: string; text?: string } = {}): Promise<PoResult | undefined> {
    const asked = this.p.registry.confirmationFor(action, params);
    if (!asked.ok) {
      this.say(asked.message);
      return undefined;
    }
    if (o.ask && !(await this.p.confirm(o.text ?? asked.text))) {
      this.say('Nothing was written.');
      return undefined;
    }
    this.busy = undefined;
    this.busyKey = o.key;
    this.message = undefined;
    this.refusedKey = undefined;
    this.p.changed();
    const r = await this.p.registry.invoke(action, params, { origin: 'panel', consent: consentFor('panel-click', asked.text) });
    this.busyKey = undefined;
    this.message = r.message;
    if (!r.ok && o.key) this.refusedKey = o.key;
    this.p.changed();
    return r;
  }

  /** The person's word on whether the developers refined a tagged ticket, asked only when the tag is on the card. */
  private async devsRefined(c: BoardCard, to: string): Promise<boolean | undefined> {
    if (!c.tagged) return false;
    const i = await this.p.choose(`${c.key} carries the Refine by Devs tag. Did the developers refine it? Moving it to ${to} does not remove the tag unless you say they did.`, ['Yes, they refined it: remove the tag', 'No: keep the tag']);
    return i === undefined ? undefined : i === 0;
  }

  private async move(key: string, stage: BoardColumnId): Promise<void> {
    const c = this.card(key);
    if (!c || c.local) return this.say(`${key} is a draft: it moves when it is created.`);
    if (stage !== 'refining' && stage !== 'readyForCheck' && stage !== 'backlogReady') return;
    const refined = stage === 'refining' ? false : await this.devsRefined(c, STAGE_WORD[stage]);
    if (refined === undefined) return this.say('Nothing was moved.');
    const r = await this.call('moveTicket', { key, stage, ...(refined ? { devsRefined: true } : {}) }, { key });
    if (r?.ok) this.checked.delete(key);
    if (r?.ok && this.project) await this.load(this.project);
  }

  private async tag(key: string, on: boolean): Promise<void> {
    const r = await this.call(on ? 'tagRefineByDevs' : 'untagRefineByDevs', { key }, { key });
    if (r?.ok && this.project) await this.load(this.project);
  }

  private async close(key: string, how: 'done' | 'duplicate'): Promise<PoResult | undefined> {
    let of: string | undefined;
    if (how === 'duplicate') {
      of = (await this.p.ask(`Which ticket does ${key} duplicate?`, 'SHOP-12'))?.trim().toUpperCase();
      if (!of) return void this.say('Nothing was closed.');
      if (!KEY_RE.test(of)) return void this.say(`"${of}" is not a ticket key like SHOP-12. Nothing was closed.`);
    }
    this.menu = undefined;
    // the registry re-checks the guard fresh at write time (hardline 3); the modal is the person's second look
    const r = await this.call('closeTicket', { key, how, ...(of ? { duplicateOf: of } : {}) }, { key, ask: true });
    if (r?.ok && this.project) await this.load(this.project);
    return r;
  }

  /**
   * Close as done / Close as duplicate of... from the WATCHED board's card menu (po/boards), through the Board's own close: the same guard
   * (asked here before anything is shown, and again by the registry at write time), the same question for the duplicate's original, the same consent
   * card, the same one closeTicket write (comment, resolution, Duplicate link). The words to show; `ok` only when Jira was written.
   */
  async closeFromWatch(key: string, how: 'done' | 'duplicate'): Promise<{ ok: boolean; message: string }> {
    if (!KEY_RE.test(key)) return { ok: false, message: `${key} is a draft, not a Jira ticket: there is nothing to close.` };
    if (!this.p.guard) return { ok: false, message: 'J.O.B.S cannot check whether work on this ticket is in flight in this window, so it cannot be closed.' };
    try {
      const g = await this.p.guard.check(key);
      if (!g.ok) return { ok: false, message: g.why };
    } catch (err) {
      return { ok: false, message: `Whether work is in flight could not be checked (${err instanceof Error ? err.message : String(err)}), so it cannot be closed.` };
    }
    if (this.p.pacer?.queued().includes(key.toUpperCase())) return { ok: false, message: `${key} is queued in a mass Jira action: its queued change is still to be written, so it cannot be closed now. Close it once the queue has finished.` };
    const flight = `${key.toUpperCase()}:${how}`;
    if (this.closing.has(flight)) return { ok: false, message: `The question to close ${key} is already open: answer it first.` };
    this.closing.add(flight);
    try {
      this.message = undefined;
      const r = await this.close(key, how);
      const said = r?.message ?? this.message ?? 'Nothing was closed.';
      this.message = undefined;
      return { ok: r?.ok === true, message: said };
    } finally {
      this.closing.delete(flight);
    }
  }

  /** The "Dispatch agent: draft from..." go: the source is read (read-only), the plan said, the model calls start only after the person's yes. */
  private async dispatchGo(text: string | undefined): Promise<void> {
    const d = this.dispatch;
    if (!d) return;
    d.text = (text ?? d.text ?? '').slice(0, 10500);
    if (!d.text.trim()) return this.say('Give it something to draft from first. Nothing was started.');
    let body = d.text;
    let label: string | undefined;
    if (d.source !== 'text') {
      if (!this.p.readSource) return this.say('Reading a Jira ticket or a Confluence page is not available in this window yet.');
      this.busy = `Reading ${d.source === 'ticket' ? d.text.trim() : 'the page'}.`;
      this.p.changed();
      const r = await this.p.readSource(d.source, d.text.trim());
      this.busy = undefined;
      if (!r.ok || !r.text) return this.say(r.message);
      body = r.text;
      label = r.label;
    }
    const n = rawLines(body).length;
    d.plan = `${n} ticket${n === 1 ? '' : 's'} from this source, up to ${n * 2} model calls (one per ticket and section). Nothing goes to Jira.`;
    const params = { source: 'text', ref: body, ...(this.project ? { project: this.project } : {}), ...(label ? { label } : {}) };
    this.busy = 'Agents are drafting.';
    const r = await this.call('dispatchDraft', params, { ask: true });
    this.busy = undefined;
    if (r?.ok) this.dispatch = undefined;
    this.p.changed();
  }

  async handle(op: string, id: string | undefined, text: string | undefined): Promise<void> {
    const key = id ?? '';
    switch (op) {
      case 'overview':
        this.hide();
        this.p.overview();
        return;
      case 'project-menu':
        this.projectMenu = !this.projectMenu;
        this.assigneeMenu = false;
        this.p.changed();
        return;
      case 'project':
        if (key) this.open(key);
        return;
      case 'lane':
        if (key === 'epic' || key === 'assignee' || key === 'none') {
          this.lane = key;
          this.p.prefs?.setLane(key);
        }
        this.p.changed();
        return;
      case 'lane-toggle': {
        const [lane, open] = key.split('|');
        const set = this.collapsed.get(this.project ?? '') ?? new Set<string>();
        if (lane) {
          if (open === '1') set.delete(lane);
          else set.add(lane);
          this.collapsed.set(this.project ?? '', set);
          this.p.prefs?.setCollapsed(this.project ?? '', lane, open !== '1');
        }
        return; // the page already shows it; no redraw
      }
      case 'filter-toggle':
        this.filterOpen = !this.filterOpen;
        this.p.changed();
        return;
      case 'filter-text':
        this.text = (text ?? '').slice(0, 80);
        return; // the page narrows the cards itself; no redraw (it would take the input's focus)
      case 'filter-label':
      case 'filter-component': {
        const list = op === 'filter-label' ? this.labels : this.components;
        const at = list.indexOf(key);
        if (at >= 0) list.splice(at, 1);
        else list.push(key);
        this.p.changed();
        return;
      }
      case 'filter-clear':
        this.text = '';
        this.labels = [];
        this.components = [];
        this.assignee = undefined;
        this.p.changed();
        return;
      case 'assignee-menu':
        this.assigneeMenu = !this.assigneeMenu;
        this.projectMenu = false;
        this.p.changed();
        return;
      case 'assignee':
        this.assignee = key || undefined;
        this.assigneeMenu = false;
        this.p.changed();
        return;
      case 'refresh':
        if (this.project) await this.load(this.project);
        return;
      case 'menu': {
        const c = this.card(key);
        if (!c) return;
        const seq = ++this.menuSeq;
        if (this.reloadOnClose) {
          this.reloadOnClose = false;
          if (this.project) void this.load(this.project);
        }
        this.menu = { key, guard: c.local || !this.p.guard ? { state: 'ok' } : { state: 'checking' } };
        this.projectMenu = this.assigneeMenu = false;
        this.p.changed();
        if (!c.local && this.p.guard) {
          // checked when the menu opens; the action checks AGAIN at write time
          let g: CloseGuard;
          try {
            const r = await this.p.guard.check(key);
            g = r.ok ? { state: 'ok' } : { state: 'blocked', why: r.why, ...(r.started ? { started: true as const } : {}) };
          } catch (err) {
            g = { state: 'blocked', why: `Whether work is in flight could not be checked (${err instanceof Error ? err.message : String(err)}), so it cannot be closed.` };
          }
          if (this.menu && this.menuSeq === seq) {
            this.menu = { key, guard: g };
            this.p.changed();
            // started work: the card is stale (it says so while the menu is open) and the project is read again when the menu closes
            if (g.state === 'blocked' && g.started) this.reloadOnClose = true;
          }
        } else if (!this.p.guard && !c.local) {
          this.menu = { key, guard: { state: 'blocked', why: 'J.O.B.S cannot check whether work on this ticket is in flight in this window, so it cannot be closed.' } };
          this.p.changed();
        }
        return;
      }
      case 'menu-close':
        if (this.menu || this.projectMenu || this.assigneeMenu) {
          this.menu = undefined;
          this.projectMenu = this.assigneeMenu = false;
          this.p.changed();
        }
        if (this.reloadOnClose) {
          this.reloadOnClose = false;
          if (this.project) await this.load(this.project);
        }
        return;
      case 'open':
      case 'check':
        this.menu = undefined;
        this.p.open(key);
        return;
      case 'check-acs':
        this.menu = undefined;
        this.checked.add(key);
        this.p.open(key, { acs: true });
        return;
      case 'chat':
      case 'jira': {
        this.menu = undefined;
        const r = await this.p.registry.invoke(op === 'chat' ? 'openInChat' : 'openInJira', { key }, { origin: 'panel' });
        this.say(r.message);
        return;
      }
      case 'mark-refined':
        return this.queueRefined(key);
      case 'bulk-refined':
        return this.bulk('refined');
      case 'bulk-tag':
        return this.bulk('tag');
      case 'mark-ready':
        return this.move(key, 'backlogReady');
      case 'move': {
        this.menu = undefined;
        const [k, stage] = key.split('|');
        if (k && stage) return this.move(k, stage as BoardColumnId);
        return;
      }
      case 'tag':
        this.menu = undefined;
        return this.enqueue([{ key, kind: 'tag' }]);
      case 'untag':
        this.menu = undefined;
        return this.tag(key, false);
      case 'close-done':
        await this.close(key, 'done');
        return;
      case 'close-dup':
        await this.close(key, 'duplicate');
        return;
      case 'dispatch-open':
        this.dispatch = { source: 'text', text: '' };
        this.p.changed();
        return;
      case 'dispatch-cancel':
        this.dispatch = undefined;
        this.p.changed();
        return;
      case 'dispatch-source':
        if (this.dispatch && (key === 'text' || key === 'ticket' || key === 'page')) {
          this.dispatch = { source: key, text: '' };
          this.p.changed();
        }
        return;
      case 'dispatch-text':
        if (this.dispatch) this.dispatch.text = (text ?? '').slice(0, 10500);
        return;
      case 'dispatch-go':
        return this.dispatchGo(text);
      default:
        return;
    }
  }
}
