// The toast service and the bell's model. Every Inbox event type raises a non-modal toast; bursts for one PR or ticket
// inside the coalescing window become one entry (and one toast); every entry lands in the bell's history whether or not
// its toast was shown. Free of `vscode`: the host supplies the toast, the command runner and the clock.
//
// NEVER BLOCKS. `ingest`, `raise` and `activate` return without awaiting anything the user must answer; a toast is
// shown by `ToastPort.show` (returns void) and a click reaches `activate`, which dispatches the command with `void`.
// Nothing here can pause, cancel or wait on a pipeline, a chat or an edit, because nothing here can reach one.

import type { StoredEvent } from '../inbox/feedTypes.js';
import { chimeFor } from '../inbox/sounds.js';
import { CHAT_BUTTON, chatButtonFor, CMD_OPEN_HANDOFF, leadType, parsePrItem, quickActionFor, refineActionFor, targetFor } from './actions.js';
import { groupByDay, prune, type DayGroup } from './history.js';
import type { ExecMode } from '../wizard/types.js';
import { isAutonomousEntry, toneGroupOf, type NotifyAction, type NotifyDeps, type NotifyEntry, type NotifyTarget, type NotifyType, type TimerHandle, type Toast } from './types.js';

export interface RaiseInput {
  type: NotifyType;
  text: string;
  item?: string;
  title?: string;
  tone?: NotifyEntry['tone'];
  target?: NotifyTarget;
  actions?: NotifyAction[];
  autonomous?: boolean;
  /** False: history and the count only, no toast. Default true. */
  toast?: boolean;
  /** S0: the mode this belongs to (default dev). */
  mode?: ExecMode;
}

/** How a replayed entry reads now. */
export interface ReplayView {
  entry: NotifyEntry;
  /** Set when the item changed since the entry was raised. */
  staleNote?: string;
  /** `open` first (when there is a target), then the quick actions. */
  buttons: { id: string; label: string; enabled: boolean; why?: string }[];
}

export interface BellView {
  unread: number;
  total: number;
  groups: DayGroup[];
}

interface Window {
  startedAt: number;
  entryId: string;
  /** Events merged into the entry after the toast went out. */
  held: number;
  /** A toast for this entry has gone out in this window (a silent update that later becomes Needs you toasts at once). */
  toasted: boolean;
  timer?: TimerHandle;
}

export const OPEN_BUTTON = 'open';

function itemLabel(item: string): string {
  const pr = parsePrItem(item);
  return pr ? `PR #${pr.number}` : item;
}

/** What a background quick action answers when it worked. */
const SUCCESS_STATUSES: ReadonlySet<string> = new Set(['ok', 'done', 'draft_ready', 'posted']);

export class NotifyService {
  private entries: NotifyEntry[] = [];
  private loaded: Promise<void> | undefined;
  private readonly windows = new Map<string, Window>();
  private seq = 0;
  private disposed = false;

  constructor(private readonly deps: NotifyDeps) {}

  // ---- state ---------------------------------------------------------------------

  /** Reads the history from disk once. Safe to call again. */
  load(): Promise<void> {
    if (!this.loaded) this.reading = true;
    this.loaded ??= this.deps.history
      .load()
      .finally(() => (this.reading = false))
      .then((list) => {
        // Anything raised before the load finished stays; the stored list goes beneath it.
        const ids = new Set(this.entries.map((e) => e.id));
        this.entries = [...this.entries, ...list.filter((e) => !ids.has(e.id))];
        this.trim();
        if (this.waiting) this.changed();
        else this.deps.onChange?.();
      })
      .catch((err: unknown) => this.deps.log?.(`[jobs-notify] could not read the history: ${err instanceof Error ? err.message : String(err)}`));
    return this.loaded;
  }

  /** S0: the entries the bell shows: those of the mode the person is in (all of them when no mode is wired). */
  private visible(): NotifyEntry[] {
    const active = this.deps.activeMode?.();
    return active ? this.entries.filter((e) => (e.mode ?? 'dev') === active) : this.entries;
  }

  get unread(): number {
    return this.visible().filter((e) => !e.read).length;
  }

  /** S0: the quiet count on a mode's segment: its unread entries, whichever mode is active. */
  countFor(mode: ExecMode): number {
    return this.entries.filter((e) => (e.mode ?? 'dev') === mode && !e.read).length;
  }

  /** S0: the person switched mode; the bell redraws with the other mode's entries (the held ones are now shown, never re-toasted). */
  modeChanged(): void {
    this.deps.onChange?.();
  }

  view(): BellView {
    const v = this.visible();
    return { unread: v.filter((e) => !e.read).length, total: v.length, groups: groupByDay(v, this.deps.now()) };
  }

  /** Newest first. */
  list(): readonly NotifyEntry[] {
    return [...this.visible()].sort((a, b) => b.lastAt - a.lastAt);
  }

  entry(id: string): NotifyEntry | undefined {
    return this.entries.find((e) => e.id === id);
  }

  /** Reading one item (a click on its row, its tray line, its notification row) reads its notifications. Returns how many changed. */
  markRead(ids: Iterable<string>): number {
    const want = new Set(ids);
    let n = 0;
    for (const e of this.entries) {
      if (want.has(e.id) && !e.read) {
        e.read = true;
        n++;
      }
    }
    if (n > 0) this.changed();
    return n;
  }

  markAllRead(): void {
    let changed = false;
    for (const e of this.visible()) {
      if (!e.read) {
        e.read = true;
        changed = true;
      }
    }
    if (changed) this.changed();
  }

  clear(id: string): void {
    this.entries = this.entries.filter((e) => e.id !== id);
    for (const [item, w] of [...this.windows]) {
      if (w.entryId === id) {
        w.timer?.cancel();
        this.windows.delete(item);
      }
    }
    this.changed();
  }

  clearAll(): void {
    const mine = new Set(this.visible());
    const wipe = mine.size === this.entries.length;
    this.entries = this.entries.filter((e) => !mine.has(e));
    for (const [item, w] of [...this.windows]) {
      if (wipe || !this.entries.some((e) => e.id === w.entryId)) {
        w.timer?.cancel();
        this.windows.delete(item);
      }
    }
    this.changed();
  }

  dispose(): void {
    this.disposed = true;
    for (const w of this.windows.values()) w.timer?.cancel();
    this.windows.clear();
  }

  // ---- raising -------------------------------------------------------------------

  /** New events from an Inbox poll. Returns at once. */
  ingest(events: readonly StoredEvent[], mode: ExecMode = 'dev'): void {
    if (this.disposed || events.length === 0) return;
    const byItem = new Map<string, StoredEvent[]>();
    for (const e of events) {
      const list = byItem.get(e.item) ?? [];
      list.push(e);
      byItem.set(e.item, list);
    }
    for (const [item, group] of byItem) this.fold(item, group, mode);
    this.changed();
  }

  /** A notification J.O.B.S raises itself (completion, follow-up, autonomous action). Returns at once. */
  raise(input: RaiseInput): NotifyEntry | undefined {
    // A kind switched off in Settings (jobs.notify.types.<kind>) is not raised at all: not a toast, not in the tray.
    if (this.deps.settings().types[input.type] === false) return undefined;
    const now = this.deps.now();
    // The same notice about the same item (its kind
    // and words) is the entry already there, moved to the top, unread again, its count up. It pops up again only once it had been read.
    const same = input.item ? this.entries.find((e) => e.item === (input.item ?? '') && e.type === input.type && e.text === input.text && (e.mode === 'po') === (input.mode === 'po')) : undefined;
    if (same) {
      const wasRead = same.read;
      same.lastAt = now;
      same.count += 1;
      same.read = false;
      (same.lineAts ??= []).push(now);
      if (input.target) same.target = input.target;
      this.entries.splice(this.entries.indexOf(same), 1);
      this.entries.push(same);
      if (wasRead && input.toast !== false) this.show(same);
      this.changed();
      return same;
    }
    const entry: NotifyEntry = {
      id: this.nextId(now),
      at: now,
      lastAt: now,
      type: input.type,
      types: [input.type],
      tone: input.tone ?? 'info',
      text: input.text,
      lines: [input.text],
      lineAts: [now],
      count: 1,
      item: input.item ?? '',
      title: input.title ?? '',
      ...(input.target ? { target: input.target } : {}),
      actions: input.actions ?? [],
      read: false,
      ...(input.autonomous ? { autonomous: true } : {}),
      ...(input.mode === 'po' ? { mode: 'po' as const } : {}),
      ...this.seenOf(input.target),
    };
    this.entries.push(entry);
    this.trim();
    if (input.toast !== false) this.show(entry);
    this.changed();
    return entry;
  }

  private fold(item: string, all: readonly StoredEvent[], mode: ExecMode): void {
    const now = this.deps.now();
    const settings = this.deps.settings();
    // A kind switched off is not raised at all.
    const group = all.filter((e) => settings.types[e.type as NotifyType] !== false);
    if (group.length === 0) return;
    const wkey = mode === 'po' ? `po:${item}` : item;
    const window = item ? this.windows.get(wkey) : undefined;
    if (window && now - window.startedAt < settings.coalesceSeconds * 1000) {
      const entry = this.entry(window.entryId);
      if (entry) {
        this.merge(entry, group, now);
        window.held += group.length;
        // A silent update that just became Needs you toasts now; otherwise one trailing toast, when the window closes, covers what was held back.
        if (!window.toasted && this.show(entry)) {
          window.toasted = true;
          window.held = 0;
          return;
        }
        if (!window.timer) {
          const wait = Math.max(0, window.startedAt + settings.coalesceSeconds * 1000 - now);
          window.timer = this.deps.schedule(wait, () => this.closeWindow(wkey));
        }
        return;
      }
    }
    const first = group[0]!;
    const entry: NotifyEntry = {
      id: this.nextId(now),
      at: now,
      lastAt: now,
      type: first.type as NotifyType,
      types: [],
      tone: first.tone,
      text: '',
      lines: [],
      lineAts: [],
      count: 0,
      item,
      title: first.title,
      actions: [],
      read: false,
      ...(mode === 'po' ? { mode: 'po' as const } : {}),
      ...this.seenOf(targetFor(first)),
    };
    this.merge(entry, group, now);
    this.entries.push(entry);
    this.trim();
    const toasted = this.show(entry);
    if (item) this.windows.set(wkey, { startedAt: now, entryId: entry.id, held: 0, toasted });
  }

  private merge(entry: NotifyEntry, group: readonly StoredEvent[], now: number): void {
    for (const e of group) {
      entry.lines.push(e.summary);
      (entry.lineAts ??= []).push(now);
      entry.count += 1;
      if (!entry.types.includes(e.type as NotifyType)) entry.types.push(e.type as NotifyType);
      if (e.tone === 'needs_you' || (e.tone === 'good_news' && entry.tone === 'info')) entry.tone = e.tone;
    }
    entry.lastAt = now;
    entry.read = false;
    entry.type = leadType(entry.types);
    const target = targetFor(group[0]!);
    if (target) entry.target = target;
    if (group.some((e) => e.backlog)) entry.backlog = true;
    const quick = entry.backlog && entry.item ? refineActionFor(entry.item) : quickActionFor(entry.type, entry.item);
    entry.actions = quick ? [quick] : [];
    entry.text = entry.count === 1 ? entry.lines[0]! : `${entry.count} updates on ${itemLabel(entry.item)}${entry.title ? ` "${entry.title}"` : ''}.`;
  }

  private closeWindow(item: string): void {
    const w = this.windows.get(item);
    this.windows.delete(item);
    if (!w || this.disposed) return;
    const entry = this.entry(w.entryId);
    if (entry && w.held > 0) this.show(entry, { trailing: true });
  }

  private nextId(now: number): string {
    this.seq += 1;
    return `n${now.toString(36)}-${this.seq}`;
  }

  private seenOf(target: NotifyTarget | undefined): { seen?: string } {
    if (!target || (target.kind !== 'pr' && target.kind !== 'ticket')) return {};
    const state = this.deps.itemState?.(target.kind, target.item)?.state;
    return state ? { seen: state } : {};
  }

  // ---- showing -------------------------------------------------------------------

  /**
   * Whether this entry toasts, by tone: Needs you toasts; updates and what J.O.B.S did on its own are held for the tray unless their switch is
   * turned off; and while the cockpit panel is visible and focused nothing toasts (the bell and the row dot are enough), though a soft tone can still
   * play (`chimeWhileFocused`). Returns whether a toast went out. Never blocks and never throws.
   */
  private show(entry: NotifyEntry, opts: { trailing?: boolean } = {}): boolean {
    const s = this.deps.settings();
    // S0: Dev and PO are independent. An entry of the mode the person is not in makes no toast and no tone; it waits in the history and is counted.
    const active = this.deps.activeMode?.();
    if (active && (entry.mode ?? 'dev') !== active) return false;
    const group = toneGroupOf(entry);
    const allowed = isAutonomousEntry(entry) ? !s.autonomousHistoryOnly : group === 'needs_you' ? s.toastNeedsYou : !s.updatesTrayOnly;
    if (!allowed) return false;
    const focus = this.deps.focus?.() ?? { window: false, cockpit: false };
    if (s.holdWhileFocused && focus.cockpit) {
      if (!opts.trailing && s.chime && s.chimeWhileFocused) this.ring(entry);
      return false;
    }
    const buttons: Toast['buttons'] = entry.actions.map((a) => ({ id: a.id, label: a.label }));
    if (entry.target) buttons.push({ id: OPEN_BUTTON, label: 'Open' });
    try {
      this.deps.toasts.show({ entryId: entry.id, text: entry.text, tone: entry.tone, buttons: buttons.slice(0, 2) });
    } catch (err) {
      // A toast that cannot be shown is a lost courtesy, never a failure of whoever raised it.
      this.deps.log?.(`[jobs-notify] could not show a toast: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    // Once per burst (the trailing toast stays quiet), and only while the window is the one being looked at (VISION speaks only while you look).
    if (!opts.trailing && s.chime && focus.window) this.ring(entry);
    return true;
  }

  private ring(entry: NotifyEntry): void {
    try {
      const chime = chimeFor([{ type: entry.type, tone: entry.tone }] as never, { enabled: true, focused: true });
      if (chime) this.deps.chime?.(chime);
    } catch {
      // a tone is a courtesy
    }
  }

  // ---- clicking ------------------------------------------------------------------

  /** A click on a toast button or a bell row. Returns at once; the command runs in the background. */
  activate(entryId: string, buttonId: string): void {
    const entry = this.entry(entryId);
    if (!entry) return;
    entry.read = true;
    this.changed();
    const button = this.replay(entryId)?.buttons.find((b) => b.id === buttonId);
    if (button && !button.enabled) {
      this.deps.notAvailable(button.why ?? 'That is no longer available.');
      return;
    }
    if (buttonId === OPEN_BUTTON) {
      if (entry.target) void this.runCommand(entry.target.command, entry.target.args, 'The cockpit');
      return;
    }
    if (buttonId === CHAT_BUTTON) {
      const chat = chatButtonFor(entry);
      if (chat) void this.runCommand(CMD_OPEN_HANDOFF, chat.args, 'The handoff chat');
      return;
    }
    const action = entry.actions.find((a) => a.id === buttonId);
    if (action) void this.background(entry, action);
  }

  /** What the bell shows when an entry is clicked: the same target and actions as the toast, each with whether it still holds. */
  replay(entryId: string): ReplayView | undefined {
    const entry = this.entry(entryId);
    if (!entry) return undefined;
    const kind = entry.target?.kind;
    const now = kind === 'pr' || kind === 'ticket' ? this.deps.itemState?.(kind, entry.item) : undefined;
    const changed = !!now && !!entry.seen && now.state !== entry.seen;
    const what = kind === 'ticket' ? 'ticket' : 'pull request';
    const staleNote = changed ? `This ${what} has changed since this notification: it was ${entry.seen}, it is now ${now!.state}.` : undefined;
    const dead = !!now && !now.live;
    const buttons: ReplayView['buttons'] = [];
    if (entry.target) buttons.push({ id: OPEN_BUTTON, label: 'Open', enabled: true });
    for (const a of entry.actions) {
      buttons.push(dead ? { id: a.id, label: a.label, enabled: false, why: `${a.label} is off: this ${what} is ${now!.state}.` } : { id: a.id, label: a.label, enabled: true });
    }
    // Item 12: the handoff behind the entry can be opened in its own chat. Reading it is harmless, so it stays on whatever the item became.
    const chat = chatButtonFor(entry);
    if (chat) buttons.push({ id: CHAT_BUTTON, label: chat.label, enabled: true });
    return { entry, ...(staleNote ? { staleNote } : {}), buttons };
  }

  private async runCommand(command: string, args: unknown, what: string): Promise<unknown> {
    try {
      if (!(await this.deps.commands.has(command))) {
        this.deps.notAvailable(`${what} is not available yet in this build of J.O.B.S (${command}).`);
        return undefined;
      }
      return (await this.deps.commands.run(command, args)) ?? {};
    } catch (err) {
      this.deps.log?.(`[jobs-notify] ${command} failed: ${err instanceof Error ? err.message : String(err)}`);
      this.deps.notAvailable(`That did not work: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** Fire and forget. When the command returns, a second toast says what is ready. */
  private async background(entry: NotifyEntry, action: NotifyAction): Promise<void> {
    const result = (await this.runCommand(action.command, action.args, action.label)) as { status?: string; draftReady?: boolean; posted?: boolean; detail?: string; message?: string } | undefined;
    if (result === undefined || this.disposed) return;
    if (!action.followUp) return; // an action with no follow-up (a re-run) raises its own completion toast when it ends
    // 'background' means STARTED (the ticket's in-depth review runs in the background): it is neither a failure nor a finish. Its own completion raises the
    // notice (viewers/panel.ts, the review's ledger `done` and its autonomous post), so no follow-up is raised from here: no "did not finish" and no premature "ready".
    if (result.status === 'background') return;
    const autonomous = this.deps.autonomous();
    const common = { type: 'followup' as const, item: entry.item, title: entry.title, ...(entry.target ? { target: entry.target } : {}) };
    // `draft_ready` and `posted` are what the PR actions answer on success (viewers/prActions.ts); only the others are a failure.
    // (Found by the real-window E2E: every Dispatch Review ended with "did not finish: draft_ready".)
    if (result.status && !SUCCESS_STATUSES.has(result.status)) {
      this.raise({ ...common, text: `${action.label} did not finish: ${result.detail ?? result.message ?? result.status}.`, tone: 'needs_you' });
      return;
    }
    const sent = result.posted === true || (autonomous && result.draftReady !== false);
    this.raise({
      ...common,
      text: sent ? action.followUp.autonomous : action.followUp.normal,
      tone: sent ? 'good_news' : 'needs_you',
      ...(sent && autonomous ? { autonomous: true } : {}),
    });
  }

  // ---- housekeeping ----------------------------------------------------------------

  private trim(): void {
    const s = this.deps.settings();
    this.entries = prune(this.entries, this.deps.now(), s.historyMax, s.historyDays);
  }

  /** Something was raised while the stored list was still being read: it is saved with that list, never over it. */
  private waiting = false;
  private reading = false;
  private changed(): void {
    this.waiting = this.reading;
    if (this.reading) return void this.deps.onChange?.();
    void this.deps.history.save(this.entries).catch((err: unknown) => this.deps.log?.(`[jobs-notify] could not save the history: ${err instanceof Error ? err.message : String(err)}`));
    this.deps.onChange?.();
  }
}
