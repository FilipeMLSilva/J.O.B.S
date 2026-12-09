// Item 3: the master @jobs session. One long-lived conversation: this class is the part of it that is not the chat window
// itself. It owns the persisted state (store.ts), decides what goes in front of the model each turn (the rolling summary and the
// state, the full template on a re-injection, items 6 and 7), which leading history turns are already folded into the summary, and
// how big the conversation is against the cap (item 9). Compaction (item 5) and handoffs (item 4) hang off it. `vscode`-free.

import { tunable } from '../resilience/tunables.js';
import { openInChatButton, type ThreadRef, type ThreadView } from '../handoff/chat.js';
import { parseHandoffArgs } from '../handoff/runners.js';
import type { MasterButton, MasterHistoryTurn, MasterPort, TurnEnd, TurnFollowUp, TurnPlan, TurnStart } from './port.js';
import type { MasterStore } from './store.js';
import { DEFAULT_CONTEXT_TEMPLATE, injectionBlock, stateHeader, templateUsable, type LiveFacts } from './template.js';
import type { HandoffRole, MasterMode, PendingItem } from './types.js';

/** The credits readout, as `budget/index.ts` `creditsSummary()` returns it. `undefined` when it is not available. */
export interface CreditsReadout {
  usedToday: number;
  capDay: number | undefined;
  usedMonth: number;
  capMonth: number | undefined;
}

export type InvokeTool = (name: string, input: Record<string, unknown>) => Promise<string>;

export interface SessionDeps {
  store: MasterStore;
  /** the key of the chat this session belongs to (an item chat); undefined for the window's base session. Every button it draws carries it, so a click acts on THIS chat. */
  chatKey?: string;
  now(): number;
  /** The active `context-template` prompt: the exposed override when valid, else undefined (the built-in is used). */
  template(): Promise<string | undefined>;
  credits(): CreditsReadout | undefined;
  /** The cap in TOKENS: min(the model's maxInputTokens, `jobs.context.maxTokens`); 0 or undefined means no cap. */
  capTokens(): Promise<number | undefined>;
  /** The real token count of a text (`LanguageModelChat.countTokens`); chars/4 only when that is missing or throws. */
  countTokens(text: string): Promise<number>;
  /** Pipeline runs going now. A run in progress is a task: nothing compacts. */
  running(): Promise<number>;
  autonomous(): boolean;
  /** The autonomy switches that are on and off, by their labels. */
  trusted?(): { on: string[]; off: string[] };
  pending(): PendingItem[] | undefined;
  trace(line: string): void;
  /** A chat turn ended and the new size is stored (the status bar meter draws it at once, not on its 15 s timer). */
  onTurnEnd?: () => void;
}

/** A short stable fingerprint of a turn's text (FNV-1a), so a replay floor from another chat is not applied. */
export function hashText(text: string): string {
  let h = 0x811c9dc5;
  const t = text.trim();
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${t.length}:${h.toString(16)}`;
}

export const usableTurns = (history: readonly MasterHistoryTurn[]): MasterHistoryTurn[] => history.filter((h) => h.text.trim().length > 0);

export function describeCredits(c: CreditsReadout | undefined): string {
  if (!c) return 'Credits: unavailable (the credit budget could not be read).';
  const cap = (n: number | undefined) => (n === undefined || n === 0 ? 'no cap' : `of ${n}`);
  return `Credits: ${c.usedToday} used today (${cap(c.capDay)}); ${c.usedMonth} this month (${cap(c.capMonth)}).`;
}

export interface Readout {
  contextTokens: number;
  capTokens: number | undefined;
  /** Percent of the cap, or undefined with no cap. */
  pct: number | undefined;
  credits: CreditsReadout | undefined;
  inFlight: number;
}

export class MasterSession implements MasterPort {
  /** What the last `begin` saw, so a compaction started from a button knows what it folds. */
  private seen: { len: number; hash: string } | undefined;
  private idleReturn = false;
  /** Token count of each turn text, counted once when it is added (keyed by `hashText`); never recounted. */
  private tokenCache = new Map<string, number>();
  /** The cap last resolved; `readout()` is synchronous, so it reads this. */
  private capNow: number | undefined;
  private modeBefore: MasterMode | undefined;
  /** Extra stages hook in here (compaction, handoffs); each is optional so the session works without them. */
  hooks: {
    end?: (t: TurnEnd) => Promise<TurnFollowUp | undefined>;
    compactNow?: () => Promise<{ markdown: string; buttons: MasterButton[] }>;
    handoff?: (args: string, invokeTool: InvokeTool, opts?: { id?: string }) => Promise<{ markdown: string; buttons: MasterButton[] }>;
    openThread?: (ref: ThreadRef) => Promise<ThreadView | string>;
    endThread?: (id: string, turn: { prompt: string; command?: string | undefined; answer: string }) => void;
    /** An agent in a dedicated chat noted a decision (`jobs_handoffNote`). */
    noteThread?: (id: string, note: string) => string;
    describeExtra?: () => Promise<string[]>;
    busy?: () => string | undefined;
    onBegin?: (t: TurnStart, flags: { idleReturn: boolean; modeBefore: MasterMode | undefined }) => void;
    /** A change of work no prompt shows (D3): the compactor treats it as a strong topic-shift signal. */
    workChange?: (reason: string, ticket?: string) => void;
  } = {};

  constructor(readonly deps: SessionDeps) {}

  get store(): MasterStore {
    return this.deps.store;
  }

  /** The facts that are not saved in the state. */
  liveFacts(mode?: string): LiveFacts {
    const trusted = this.deps.trusted?.();
    return { budget: this.budgetLine(), mode: mode ?? this.store.get().mode, autonomous: this.deps.autonomous(), ...(trusted ? { trusted } : {}) };
  }

  budgetLine(): string {
    return describeCredits(this.deps.credits());
  }

  /** Activation (item 7): a new window session starts, the saved state is re-injected before the next turn. */
  activate(sessionId: string): void {
    this.store.beginWindowSession(sessionId);
    // A handoff still marked running was cut off by the reload: say so, so the master does not wait on it. It can be resumed.
    if (this.store.get().handoffs.some((h) => h.status === 'running')) {
      this.store.update((s) => {
        for (const h of s.handoffs) {
          if (h.status !== 'running') continue;
          h.status = 'blocked';
          h.report = `${h.report ? `${h.report} ` : ''}Interrupted by a window reload; resume it with /handoff ${h.role} ${h.ticket}.`.slice(0, 600);
        }
      });
    }
    this.deps.trace('[jobs-context] master session resumed from disk; its state will be re-injected before the next turn');
  }

  /** The replay floor that applies to `history`: the saved one when the chat is the one it was taken from, else none. */
  floorFor(history: readonly MasterHistoryTurn[]): number {
    const s = this.store.get();
    if (s.floor <= 0) return 0;
    const usable = usableTurns(history);
    if (usable.length < s.floor) return 0;
    return hashText(usable[s.floor - 1]!.text) === s.anchor ? s.floor : 0;
  }

  async begin(t: TurnStart): Promise<TurnPlan> {
    const s = this.store.get();
    const now = this.deps.now();
    const idleMs = tunable('context.idleMinutes') * 60_000;
    this.idleReturn = s.turnLog.length > 0 && now - s.lastActiveAt > idleMs;
    this.modeBefore = s.mode;
    const usable = usableTurns(t.history);
    this.seen = { len: usable.length, hash: usable.length ? hashText(usable[usable.length - 1]!.text) : '' };
    const skip = this.floorFor(t.history);
    const mode = t.mode === 'dev' || t.mode === 'po' ? t.mode : undefined;
    const live = this.liveFacts(mode);
    this.syncLive();
    this.hooks.onBegin?.(t, { idleReturn: this.idleReturn, modeBefore: this.modeBefore });
    let context: string;
    if (this.store.get().injectPending) {
      // Re-injection (item 7): the summary and all eight template fields, once; nothing is shown to the person and nothing is asked.
      const exposed = await this.deps.template().catch(() => undefined);
      const template = templateUsable(exposed) ? exposed : DEFAULT_CONTEXT_TEMPLATE;
      context = injectionBlock(this.store.get(), live, template, now);
      this.store.update((st) => void (st.injectPending = false));
      this.deps.trace(`[jobs-context] master state re-injected (${context.length} characters${this.idleReturn ? ', cold resume after a long idle' : ''})`);
    } else {
      const sum = this.store.get().summary?.text;
      context = `${sum ? `Rolling summary of the earlier conversation:\n${sum}\n\n` : ''}${stateHeader(this.store.get(), live)}`;
    }
    return { context, skip };
  }

  /** Keep the saved facts the session can read now in step with what is true now. */
  private syncLive(): void {
    const pending = this.deps.pending();
    if (pending) this.store.setPending(pending);
    this.store.setAutonomous(this.deps.autonomous());
    // The mode is saved after the turn (see `end`), so `begin` can still tell that it changed.
  }

  /** Tokens of one text, counted once and cached. */
  async tokensOf(text: string): Promise<number> {
    const key = hashText(text);
    const hit = this.tokenCache.get(key);
    if (hit !== undefined) return hit;
    const n = await this.deps.countTokens(text).catch(() => Math.ceil(text.length / 4));
    if (this.tokenCache.size > 2000) this.tokenCache.clear();
    this.tokenCache.set(key, n);
    return n;
  }

  /** Re-read the cap (the model can change); `readout()` uses the last value. */
  async refreshCap(): Promise<void> {
    this.capNow = await this.deps.capTokens().catch(() => undefined);
  }

  /** Tokens the conversation takes now: the summary, the history after the floor, and `extra` texts not yet in the history. Each text is counted once. */
  async measure(history: readonly MasterHistoryTurn[], extra: readonly string[] = []): Promise<number> {
    const s = this.store.get();
    const skip = this.floorFor(history);
    const texts = [...(s.summary ? [s.summary.text] : []), ...usableTurns(history).slice(skip).map((h) => h.text), ...extra];
    let n = 0;
    for (const t of texts) n += await this.tokensOf(t);
    return n;
  }

  async end(t: TurnEnd): Promise<TurnFollowUp | undefined> {
    const prompt = `${t.command ? `/${t.command} ` : ''}${t.prompt}`.trim();
    this.store.logTurn('user', prompt);
    this.store.logTurn('assistant', t.answer);
    const usable = usableTurns(t.history);
    const mode = t.mode === 'dev' || t.mode === 'po' ? t.mode : undefined;
    const answerLen = t.answer.trim().length;
    const afterLen = usable.length + 1 + (answerLen > 0 ? 1 : 0);
    await this.refreshCap();
    const tokens = await this.measure(t.history, [prompt, t.answer]);
    this.store.update((s) => {
      s.lastActiveAt = this.deps.now();
      s.historyLen = afterLen;
      s.lastHash = answerLen > 0 ? hashText(t.answer) : hashText(prompt);
      s.contextTokens = tokens;
    });
    this.seen = { len: afterLen, hash: this.store.get().lastHash };
    let follow: TurnFollowUp | undefined;
    try {
      follow = await this.hooks.end?.(t);
    } catch (err) {
      this.deps.trace(`[jobs-context] compaction check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // The mode the turn ran in is now the master's mode.
    if (mode && this.store.get().mode !== mode) this.store.setMode(mode);
    try {
      this.deps.onTurnEnd?.();
    } catch (err) {
      this.deps.trace(`[jobs-context] the turn-end hook failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return follow;
  }

  /** Item 9: the numbers the status bar, Home and `/context` show. */
  readout(): Readout {
    const s = this.store.get();
    const cap = this.capNow;
    return {
      contextTokens: s.contextTokens,
      capTokens: cap,
      pct: cap && cap > 0 ? Math.round((s.contextTokens / cap) * 100) : undefined,
      credits: this.deps.credits(),
      inFlight: s.handoffs.filter((h) => h.status === 'running').length,
    };
  }

  /** A compaction folds everything up to the last turn this session saw. */
  seenTurns(): { len: number; hash: string } {
    return this.seen ?? { len: this.store.get().historyLen, hash: this.store.get().lastHash };
  }

  /** Something running that makes now the wrong time to compact (item 5: never mid-task), or undefined. */
  async busyReason(): Promise<string | undefined> {
    const hook = this.hooks.busy?.();
    if (hook) return hook;
    const running = await this.deps.running().catch(() => 0);
    if (running > 0) return `${running} pipeline run(s) going`;
    return undefined;
  }

  /** The summary and the filled survival template, for `jobs_sessionContext`. */
  async stateBlock(): Promise<string> {
    const exposed = await this.deps.template().catch(() => undefined);
    return injectionBlock(this.store.get(), this.liveFacts(), templateUsable(exposed) ? exposed : DEFAULT_CONTEXT_TEMPLATE, this.deps.now());
  }

  async describe(): Promise<{ markdown: string; buttons: MasterButton[] }> {
    const s = this.store.get();
    const r = this.readout();
    const now = this.deps.now();
    const lines: string[] = [];
    const size = r.capTokens ? `${r.contextTokens} of ${r.capTokens} tokens (${r.pct}% of the cap: the smaller of the model's input limit and \`jobs.context.maxTokens\`)` : `${r.contextTokens} tokens (no cap set)`;
    lines.push(`**This @jobs chat.** Context: ${size}. Handoffs in flight: ${r.inFlight}. ${describeCredits(r.credits)}`);
    lines.push(
      s.summary
        ? `Rolling summary (${s.summary.text.length} characters, ${s.summary.turns} turn(s) folded${s.floor ? `, ${s.floor} history turn(s) not replayed` : ''}): ${s.summary.text.slice(0, 500)}${s.summary.text.length > 500 ? '...' : ''}`
        : 'No rolling summary yet: nothing has been compacted.',
    );
    const live = this.liveFacts();
    const state = injectionBlock({ ...s, summary: undefined }, live, DEFAULT_CONTEXT_TEMPLATE, now);
    lines.push(`State that survives a compaction:\n\n${state}`);
    for (const extra of (await this.hooks.describeExtra?.().catch(() => undefined)) ?? []) lines.push(extra);
    const bound = this.deps.chatKey ? { arguments: [{ chat: this.deps.chatKey }] } : {};
    const buttons: MasterButton[] = [{ command: 'jobs.context.compact', title: 'Compact now', ...bound }];
    if (s.compactions.some((c) => !c.undone)) buttons.push({ command: 'jobs.context.undoCompaction', title: 'Undo last compaction', ...bound });
    // Item 12: every handoff the master lists can be opened in its own chat.
    for (const h of s.handoffs.slice(-4).reverse()) buttons.push(openInChatButton(h));
    return { markdown: lines.join('\n\n'), buttons };
  }

  async compactNow(): Promise<{ markdown: string; buttons: MasterButton[] }> {
    return this.hooks.compactNow ? this.hooks.compactNow() : { markdown: 'Compaction is not available in this window.', buttons: [] };
  }

  /** Ad-hoc work was promoted to, or linked with, a ticket (D3): a strong topic-shift signal. */
  noteAdhocLinked(key: string): void {
    this.hooks.workChange?.(`ad-hoc work was linked with ${key}`, key);
  }

  /** A handoff to another role on the same ticket, or to a different ticket, is a change of work (D3). Looked at before the handoff is recorded. */
  private noteHandoffWork(args: string): void {
    const parsed = parseHandoffArgs(args);
    if (typeof parsed === 'string') return;
    const s = this.store.get();
    const family = (r: HandoffRole): string => (r === 'reviewer' ? 'Review' : r === 'po-refiner' ? 'PO' : 'Dev');
    const last = [...s.handoffs].reverse().find((h) => h.ticket === parsed.ticket);
    if (last && family(last.role) !== family(parsed.role)) this.hooks.workChange?.(`role switched from ${family(last.role)} to ${family(parsed.role)} on ${parsed.ticket}`, parsed.ticket);
    else if (s.lastTicket && s.lastTicket !== parsed.ticket) this.hooks.workChange?.(`ticket key changed from ${s.lastTicket} to ${parsed.ticket}`, parsed.ticket);
  }

  async handoff(args: string, invokeTool: InvokeTool, opts?: { id?: string }): Promise<{ markdown: string; buttons: MasterButton[] }> {
    this.noteHandoffWork(args);
    return this.hooks.handoff ? this.hooks.handoff(args, invokeTool, opts) : { markdown: 'Handoffs are not available in this window.', buttons: [] };
  }

  /** Stage U4: this session belongs to one item; a later ticket key in a prompt is compared with it. */
  noteItem(key: string): void {
    if (this.store.get().lastTicket !== key && !this.store.get().lastTicket) this.store.update((s) => void (s.lastTicket = key));
  }

  /** Stage U4: the decision log of this item's chat. */
  noteDecision(text: string, reason: string): void {
    this.store.addDecision(text, reason);
  }

  /** Item 12: a dedicated handoff chat asks for its handoff. */
  async openThread(ref: ThreadRef): Promise<ThreadView | string> {
    return this.hooks.openThread ? this.hooks.openThread(ref) : 'Handoff chats are not available in this window.';
  }

  /** Item 12: the dedicated chat's turn is over: transcript, and one short entry to the master when the person concluded something. */
  endThread(id: string, turn: { prompt: string; command?: string | undefined; answer: string }): void {
    this.hooks.endThread?.(id, turn);
  }

  /** The agent route's decision note: transcript, and one short entry to the master. */
  noteThread(id: string, note: string): string {
    return this.hooks.noteThread ? this.hooks.noteThread(id, note) : 'Handoff chats are not available in this window.';
  }
}
