//
// J.O.B.S PROPOSES compacting the master chat at a boundary: a ticket delivered, a mode switch, a topic shift (item 8), the size
// nearing the cap, or a long idle when the person comes back. The person CONFIRMS or declines. Each decision, with its trigger and
// mode, goes into the E6 usage record (learnPort.ts); once the person has accepted the same trigger `context.compact.autoAfterAccepts`
// times in a row with no decline or undo since, J.O.B.S REMEMBERS: it compacts on that trigger without asking, says so, and the
// compaction can still be undone (an undo is recorded too, so it asks again).
//
// Rules, all binding (the design notes):
//  - NEVER compact mid-task: a handoff in flight, a pipeline run going, or a pending approval means nothing is proposed or run.
//  - A declined proposal is not repeated for the same trigger in that session; an unanswered one is not repeated either.
//  - The idle return resumes cold: the question is answered first, the proposal comes after it, nothing is forced first.
//  - The summary uses the summarize role's model; if it cannot answer, a mechanical summary stands and a breakage report is written.
// `vscode`-free.

import { resilience } from '../resilience/report.js';
import { tunable } from '../resilience/tunables.js';
import type { RoleAsk } from '../models/ask.js';
import type { MasterButton, TurnEnd, TurnFollowUp, TurnStart } from './port.js';
import type { MasterSession } from './session.js';
import { DEFAULT_CONTEXT_TEMPLATE, injectionBlock } from './template.js';
import { detectTopic, territoryOf, tieBreak, type TopicVerdict } from './topic.js';
import type { LearnPort } from './learnPort.js';
import { COMPACTION_TRIGGERS, type CompactionRecord, type CompactionTrigger, type MasterMode } from './types.js';

/** Highest first: when several boundaries are crossed in one turn, one proposal is made, for the first that applies. */
// A topic shift is no longer a compaction reason. The scope guard ASKS "new topic?" and opens a new ad-hoc chat instead.
const PRIORITY: readonly CompactionTrigger[] = ['ticket-delivered', 'mode-switch', 'idle-return', 'near-cap'];

const WHY: Record<CompactionTrigger, string> = {
  'ticket-delivered': 'a ticket was delivered',
  'mode-switch': 'the mode switched',
  'topic-shift': 'the work looks like a new topic',
  'near-cap': 'the chat is nearing its size cap',
  'idle-return': 'you are back after a long idle',
};

export interface CompactionPrefs {
  /** `jobs.context.proposeCompaction` */
  propose(): boolean;
  /** `jobs.context.autoCompact` */
  auto(): boolean;
}

export interface CompactorDeps {
  session: MasterSession;
  ask: RoleAsk;
  learn: LearnPort;
  prefs: CompactionPrefs;
}

export interface CompactResult {
  ok: boolean;
  markdown: string;
  buttons: MasterButton[];
  record?: CompactionRecord;
}

export class Compactor {
  /** Triggers noticed and not yet handled (a busy moment defers them to the next turn). */
  private pending = new Set<CompactionTrigger>();
  /** Triggers proposed and not yet answered. */
  private asked = new Set<CompactionTrigger>();
  private topic: TopicVerdict | undefined;
  /** Why the topic looked new, kept from the turn it was noticed until its proposal is made (a busy moment can defer it). */
  private topicWhy: string[] = [];
  private deliveredSeen = new Set<string>();
  /**
   * The chat's own answered turns. `turnLog` cannot be the count: it is capped (`context.turnLogMax`, 60 entries = 30 turns by default) and
   * emptied by a compaction, so at the defaults it never reached `context.scope.extensiveTurns` (40). Seeded from what is on disk.
   */
  private turns = 0;

  constructor(private readonly deps: CompactorDeps) {
    // After a reload, tickets already delivered are not a new boundary.
    for (const t of deps.session.store.get().tickets) if (isDelivered(t.stage)) this.deliveredSeen.add(t.key);
    const st = deps.session.store.get();
    this.turns = Math.floor((st.turnLog.length + (st.summary?.turns ?? 0)) / 2);
  }

  private get store() {
    return this.deps.session.store;
  }

  /** Called at the start of a turn: what the turn itself reveals (idle return, mode switch, deterministic topic signals). */
  onBegin(t: TurnStart, flags: { idleReturn: boolean; modeBefore: MasterMode | undefined }): void {
    if (t.command === 'compact' || t.command === 'context') return;
    if (flags.idleReturn) this.pending.add('idle-return');
    const mode = t.mode === 'dev' || t.mode === 'po' ? t.mode : undefined;
    if (mode && flags.modeBefore && mode !== flags.modeBefore) this.pending.add('mode-switch');
    const s = this.store.get();
    // A mode switch is its own trigger above, so the topic verdict is taken without it.
    this.topic = t.command ? undefined : detectTopic({ prompt: t.prompt, lastTicket: s.lastTicket, territory: s.territory });
    if (this.topic?.shift === 'yes') this.topicWhy = [...new Set([...this.topicWhy, ...this.topic.reasons])];
  }

  /**
   * A change of WORK that no prompt shows (D3, 2026-10-16): a handoff to another role on the same ticket, or ad-hoc work promoted to,
   * or linked with, a ticket. Strong, like a ticket-key change: the next quiet turn proposes a compaction (never mid-task). The new
   * ticket becomes the one the next prompt is compared with.
   */
  noteWorkChange(reason: string, ticket?: string): void {
    // Promotion or a role change no longer needs a compaction: the item has its own chat. The new ticket is the one the next prompt is compared with.
    void reason;
    if (ticket) this.store.update((st) => void (st.lastTicket = ticket));
  }

  /** The scope guard's question, once per reason per session: this chat's work left its item. Undefined when there is nothing to ask. */
  private scopeQuestion(extensive: boolean): TurnFollowUp | undefined {
    const s = this.store.get();
    if (s.declined.includes('topic-shift') || this.asked.has('topic-shift')) return undefined;
    const why = [...this.topicWhy, ...(extensive ? ['this chat has grown long'] : [])];
    if (why.length === 0) return undefined;
    this.asked.add('topic-shift');
    this.topicWhy = [];
    return {
      markdown: `**New topic?** ${why.join('; ')}. This chat is for one item. Open a new ad-hoc chat for the new work (it can be promoted to a ticket later), or stay here.`,
      buttons: [
        { command: 'jobs.chat.newTopic', title: 'Open a new chat', arguments: [{ reasons: why }] },
        { command: 'jobs.context.decline', title: 'Stay here', arguments: [this.bound({ trigger: 'topic-shift' })] },
      ],
    };
  }

  /** After the answer: the boundary check. Returns the proposal (or the note that a learned compaction ran) to show under the answer. */
  async afterTurn(t: TurnEnd): Promise<TurnFollowUp | undefined> {
    const { session } = this.deps;
    if (t.command === 'compact' || t.kind !== 'answered') {
      this.remember(t);
      if (!this.deps.prefs.propose()) this.pending.clear();
      return undefined;
    }
    // The unsure case: only weak signals. The light model breaks the tie, once.
    if (this.topic?.shift === 'unsure' && this.topicWhy.length === 0) {
      const yes = await tieBreak(this.deps.ask, this.store.get().turnLog.slice(0, -2), t.prompt);
      if (yes) this.topicWhy = [...new Set([...this.topicWhy, ...this.topic.reasons])];
    }
    this.remember(t);
    // The scope guard comes first, and never depends on the compaction preference: a chat that drifted is asked, not compacted.
    if (!t.command) this.turns++;
    const extensive = this.turns >= tunable('context.scope.extensiveTurns');
    const scope = t.command ? undefined : this.scopeQuestion(extensive);
    if (scope) return scope;
    if (!this.deps.prefs.propose()) {
      this.pending.clear();
      return undefined;
    }
    const s = this.store.get();
    for (const tk of s.tickets) if (isDelivered(tk.stage) && !this.deliveredSeen.has(tk.key)) this.pending.add('ticket-delivered');
    await session.refreshCap();
    const cap = session.readout().capTokens;
    if (cap && cap > 0 && s.contextTokens >= (cap * tunable('context.nearCapPct')) / 100) this.pending.add('near-cap');
    const trigger = PRIORITY.find((p) => this.pending.has(p) && !s.declined.includes(p) && !this.asked.has(p));
    if (!trigger) return undefined;
    // Never mid-task: nothing is proposed or run while work is going. The trigger waits for the next quiet turn.
    const busy = await session.busyReason();
    if (busy || s.pending.length > 0) {
      session.deps.trace(`[jobs-context] compaction (${trigger}) deferred: ${busy ?? `${s.pending.length} decision(s) waiting on you`}`);
      return undefined;
    }
    const mode = this.store.get().mode;
    const tally = await this.deps.learn.tally(trigger, mode);
    const need = tunable('context.compact.autoAfterAccepts');
    const stable = !!tally && tally.last.length >= need && tally.last.slice(0, need).every((x) => x === 'accepted');
    if (stable && this.deps.prefs.auto()) {
      const r = await this.compact(trigger, true);
      this.pending.delete(trigger);
      this.markDelivered();
      return { markdown: r.ok ? `_Compacted automatically (${WHY[trigger]}): you have accepted this ${need} times in a row. ${r.markdown}_` : r.markdown, buttons: r.buttons };
    }
    this.asked.add(trigger);
    this.pending.delete(trigger);
    return this.proposal(trigger, tally);
  }

  /** The arguments of a button drawn by THIS chat's compactor: the trigger, and the chat it was drawn for (2026-12-07: a click acts on that chat, never on the window's base session). */
  private bound<T extends object>(a: T): T & { chat?: string } {
    const chat = this.deps.session.deps.chatKey;
    return chat ? { ...a, chat } : a;
  }

  private proposal(trigger: CompactionTrigger, tally: { last: string[] } | undefined): TurnFollowUp {
    const s = this.store.get();
    const cap = this.deps.session.readout().capTokens;
    const size = cap ? `${s.contextTokens} of ${cap} tokens` : `${s.contextTokens} tokens`;
    const reasons = trigger === 'topic-shift' && this.topicWhy.length ? ` (${this.topicWhy.join('; ')})` : '';
    const learned = tally && tally.last.length ? ` You accepted this ${tally.last.filter((x) => x === 'accepted').length} of the last ${tally.last.length} times.` : '';
    return {
      markdown: `**Compaction proposal:** ${WHY[trigger]}${reasons}. The chat is at ${size}. Compacting folds the earlier conversation into a short rolling summary; open tickets, decisions, handoffs and your preferences stay in front of me. Nothing is deleted from disk, and you can undo it.${learned}`,
      buttons: [
        { command: 'jobs.context.compact', title: 'Compact now', arguments: [this.bound({ trigger })] },
        { command: 'jobs.context.decline', title: 'Not now', arguments: [this.bound({ trigger })] },
      ],
    };
  }

  /** Keep what the next comparison needs. */
  private remember(t: TurnEnd): void {
    const ticket = this.topic?.ticket;
    const territory = territoryOf(t.prompt);
    if (ticket !== undefined || territory !== undefined) {
      this.store.update((s) => {
        if (ticket) s.lastTicket = ticket;
        if (territory) s.territory = territory;
      });
    }
    this.topic = undefined;
  }

  private markDelivered(): void {
    for (const tk of this.store.get().tickets) if (isDelivered(tk.stage)) this.deliveredSeen.add(tk.key);
  }

  /** The person pressed Compact now on a proposal. Recorded as accepted, then done. */
  async accept(trigger: CompactionTrigger): Promise<CompactResult> {
    this.asked.delete(trigger);
    this.pending.delete(trigger);
    const r = await this.compact(trigger, false);
    if (r.ok) {
      await this.deps.learn.record(trigger, this.store.get().mode, 'accepted');
      this.markDelivered();
      this.store.addDecision(`Compacted the chat (${WHY[trigger]})`, 'accepted the proposal');
    }
    return r;
  }

  /** The person pressed Not now. Not proposed again for this trigger in this session. */
  async decline(trigger: CompactionTrigger): Promise<void> {
    this.asked.delete(trigger);
    this.pending.delete(trigger);
    this.store.declineTrigger(trigger);
    if (trigger === 'ticket-delivered') this.markDelivered();
    await this.deps.learn.record(trigger, this.store.get().mode, 'declined');
  }

  /** `/compact` or the command with no trigger: the person asked. Not a learned decision. */
  async manual(): Promise<CompactResult> {
    return this.compact('near-cap', false, true);
  }

  async undo(): Promise<{ ok: boolean; markdown: string }> {
    const s = this.store.get();
    const rec = [...s.compactions].reverse().find((c) => !c.undone);
    if (!rec) return { ok: false, markdown: 'There is no compaction to undo.' };
    this.store.update((st) => {
      const r = st.compactions.find((c) => c.at === rec.at && c.trigger === rec.trigger && !c.undone);
      if (r) r.undone = true;
      st.summary = rec.before.summary;
      st.floor = rec.before.floor;
      st.anchor = rec.before.anchor;
      // The turns folded come back, ahead of any logged since.
      st.turnLog = [...rec.before.turnLog, ...st.turnLog];
      st.injectPending = true;
    });
    if (rec.auto) await this.deps.learn.record(rec.trigger, this.store.get().mode, 'undone');
    return { ok: true, markdown: `Undone: the earlier conversation is replayed again${rec.before.summary ? ' behind the previous summary' : ''}.` };
  }

  /** Runs one compaction. `manual` skips the pattern bookkeeping only; the never-mid-task rule always applies. */
  async compact(trigger: CompactionTrigger, auto: boolean, manual = false): Promise<CompactResult> {
    const { session } = this.deps;
    const busy = await session.busyReason();
    if (busy) return { ok: false, markdown: `Not compacting now: ${busy}. Compacting never happens mid-task; ask again when it is done.`, buttons: [] };
    const s = this.store.get();
    if (s.turnLog.length === 0 && !s.summary) return { ok: false, markdown: 'There is nothing to compact yet.', buttons: [] };
    const cap = tunable('context.summaryMaxChars');
    const { text, by } = await this.summarize(cap);
    const summaryTokens = await session.tokensOf(text);
    const seen = session.seenTurns();
    const record: CompactionRecord = { at: session.deps.now(), trigger, auto, by, before: { summary: s.summary, floor: s.floor, anchor: s.anchor, turnLog: [...s.turnLog] } };
    const folded = s.turnLog.length;
    this.store.update((st) => {
      st.summary = { text, at: record.at, turns: (st.summary?.turns ?? 0) + folded };
      st.floor = seen.len;
      st.anchor = seen.hash;
      st.turnLog = [];
      st.injectPending = true;
      st.contextTokens = summaryTokens;
      st.compactions = [...st.compactions, record].slice(-5);
    });
    session.deps.trace(`[jobs-context] compacted (${manual ? 'asked' : trigger}${auto ? ', learned' : ''}): ${folded} turn(s) into ${text.length} characters, by ${by}`);
    return {
      ok: true,
      record,
      markdown: `Compacted ${folded} turn(s) into a ${text.length}-character rolling summary${by === 'mechanical' ? ' (the summary model could not answer, so a plain mechanical summary stands; a report was written)' : ''}. The state that must survive is re-injected before the next message.`,
      buttons: [{ command: 'jobs.context.undoCompaction', title: 'Undo', ...(this.deps.session.deps.chatKey ? { arguments: [{ chat: this.deps.session.deps.chatKey }] } : {}) }],
    };
  }

  /** The summary model writes it; a mechanical summary stands when it cannot. */
  private async summarize(cap: number): Promise<{ text: string; by: 'model' | 'mechanical' }> {
    const { session, ask } = this.deps;
    const s = this.store.get();
    const state = injectionBlock({ ...s, summary: undefined, handoffs: s.handoffs.filter((h) => h.status === 'running') }, session.liveFacts(), DEFAULT_CONTEXT_TEMPLATE, session.deps.now());
    const transcript = s.turnLog.map((t) => `${t.role}: ${t.text}`).join('\n');
    try {
      const a = await ask.ask('context-summary', { SUMMARY_CAP: String(cap), PREVIOUS_SUMMARY_BLOCK: s.summary?.text ?? '(none)', STATE_BLOCK: state, TRANSCRIPT_BLOCK: transcript }, { maxValueChars: 24_000 });
      if (a.ok && a.text.trim()) return { text: a.text.trim().slice(0, cap), by: 'model' };
      resilience.report({ kind: 'summary_template', outcome: 'fell-back', attempts: 1, via: 'template', stage: 'context-summary', sample: a.ok ? 'the summary came back empty' : `${a.status}: ${a.message}` });
    } catch (err) {
      resilience.report({ kind: 'summary_template', outcome: 'fell-back', attempts: 1, via: 'template', stage: 'context-summary', sample: err instanceof Error ? err.message : String(err) });
    }
    return { text: mechanicalSummary(s.summary?.text, s.turnLog.map((t) => ({ role: t.role, text: t.text })), cap), by: 'mechanical' };
  }

  /** For `/context`: what has been learned per trigger. */
  async learned(): Promise<string> {
    const mode = this.store.get().mode;
    const need = tunable('context.compact.autoAfterAccepts');
    const rows: string[] = [];
    for (const t of COMPACTION_TRIGGERS) {
      const tally = await this.deps.learn.tally(t, mode);
      const declined = this.store.get().declined.includes(t) ? ' Declined in this session: not asked again.' : '';
      if (!tally || tally.total === 0) rows.push(`- ${t}: no decision yet (asks first).${declined}`);
      else {
        const stable = tally.last.length >= need && tally.last.slice(0, need).every((x) => x === 'accepted');
        rows.push(`- ${t}: ${tally.last.filter((x) => x === 'accepted').length} accepted of the last ${tally.last.length}; ${stable ? 'remembered, compacts by itself (Undo stays)' : `asks first (${need} accepts in a row make it automatic)`}.${declined}`);
      }
    }
    return `What compaction has learned (${mode === 'po' ? 'PO' : mode === 'dev' ? 'Dev' : 'any'} mode):\n${rows.join('\n')}`;
  }
}

function isDelivered(stage: string): boolean {
  return /deliver|PR opened|merged/i.test(stage);
}

/** The fallback summary: the previous one, then one line per earlier person turn. Plain, bounded, no model. */
export function mechanicalSummary(previous: string | undefined, turns: { role: 'user' | 'assistant'; text: string }[], cap: number): string {
  const asked = turns.filter((t) => t.role === 'user').map((t) => `- Asked: ${t.text.slice(0, 140)}`);
  const text = [previous ?? '', asked.join('\n')].filter(Boolean).join('\n');
  return text.length <= cap ? text : `${text.slice(text.length - cap)}`.replace(/^[^\n]*\n/, '');
}
