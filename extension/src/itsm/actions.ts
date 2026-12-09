// The ITSM actions: comment, work note, set state, resolve, assign to me. Every one is a CONSENT CARD first (the shipped `.decision` card of
// the focus) and then ONE verified write through the ServiceNow client (`sys_mod_count` checked, the provenance marker added by the client).
//
//   open(kind, target)   builds a card (loads the instance's state / resolution-code choices) and WRITES NOTHING
//   edit(id, text)       the person's edits to the card's text
//   confirm(id, choice?) the click that is the consent: the spend hardline, then the verified write, then an Activity line
//   cancel(id)           drops the card
// `confirm` is the only path to the client's write methods in this file. The agent's tools (lmtools/itsmTools.ts) reach the same writes through
// `writeConfirmed`, which stands for VS Code's own confirmation card (the tool's `prepareInvocation`): the person saw the exact text and said yes.
// Free of `vscode`.

import type { SnowClient } from '../servicenow/client.js';
import type { SnowChoice } from '../servicenow/types.js';
import type { ItsmChange } from './diff.js';
import { assertNoSpend } from './spendGuard.js';
import type { LiveGateOutcome, LiveGateRequest } from '../lmtools/liveGate.js';

export type ItsmActionKind = 'comment' | 'work-note' | 'set-state' | 'resolve' | 'assign' | 'let-go';
/** B4: the cards of the lifecycle. Each carries its own `run` (itsm/lifecycle.ts), the consent still being the card. */
export type ItsmLifecycleKind = 'route-defect' | 'route-reassign' | 'route-answer' | 'route-resolve' | 'route-other' | 'progress' | 'publish';

export interface ItsmTarget {
  number: string;
  table: string;
  sysId: string;
  /** The state the record is in now (a state change offers the others). */
  stateValue?: string;
  title?: string;
}

export type ItsmWriteClient = Pick<SnowClient, 'comment' | 'workNote' | 'assign' | 'unassign' | 'setState' | 'resolve' | 'choices'>;

export interface ItsmActionPorts {
  client: () => ItsmWriteClient | undefined;
  runId: () => string;
  /** An Activity line on the item (itsm/activity.ts). */
  activity?: (c: ItsmChange) => void;
  /** A ticket was resolved through J.O.B.S: its spend is summed into the local record (never written to ServiceNow). */
  delivered?: (number: string) => void;
  /** Called after a write that went through (the cockpit refreshes the ITSM read). */
  written?: (number: string) => void;
  trace?: (line: string) => void;
  now?: () => number;
  /** Why no write may be made now (PO mode is read-only on ITSM), or undefined. Checked at the write itself, whatever path led there. */
  readOnly?: () => string | undefined;
  /** The live gate (lmtools/liveGate.ts liveGateFor) in front of a lifecycle step J.O.B.S takes on its own (set to autonomous). The
   * person's own confirm on a card is the authority and is never gated. Absent: not gated. */
  liveGate?: (req: LiveGateRequest) => Promise<LiveGateOutcome>;
  /** The Jira ticket linked to a record (the Planner's contract while it is in development). */
  jiraOf?: (number: string) => string | undefined;
}

export interface ItsmCard {
  id: string;
  kind: ItsmActionKind | ItsmLifecycleKind;
  target: ItsmTarget;
  /** The card's question. */
  title: string;
  /** The text the person edits (comment, work note, the note of a state change, the resolution notes); absent for an assignment. */
  text?: string;
  /** The label of the text box. */
  textLabel?: string;
  /** What the confirm buttons are: one per choice for a state change or a resolution (the code), a single one otherwise. */
  choices?: SnowChoice[];
  /** B4: the card's small label ("Needs approval"); "Needs you" when absent. */
  label?: string;
  /** B4: the word before each choice's label on its button ("Reassign to", "Approve and resolve:"). */
  choiceVerb?: string;
  /** B4: the confirm button's text for a card with no choices. */
  confirmLabel?: string;
  /** B4: a line under the question (the lifecycle explains what else happens). */
  foot?: string;
  /** B4: lower shows first when several cards wait on one ticket (an approval before a progress note). Cards of the buttons have -1. */
  rank?: number;
  /** `idle` while the person decides; `writing` while the one write is in flight. */
  phase: 'idle' | 'writing';
  /** The last refusal or failure, shown on the card (the card stays so nothing typed is lost). */
  error?: string;
}

export type ItsmOutcome = { ok: true; message: string } | { ok: false; message: string };

/** What a lifecycle card is made of, and what its confirmation does (`run` is the ONLY thing that writes; `actions.confirm` is the consent). */
export interface ItsmCustomCard {
  kind: ItsmLifecycleKind;
  target: ItsmTarget;
  title: string;
  text?: string;
  textLabel?: string;
  choices?: SnowChoice[];
  label?: string;
  choiceVerb?: string;
  confirmLabel?: string;
  foot?: string;
  rank?: number;
  /** The checked write(s). `text` is the person's final text, `choice` the value pressed. */
  run: (input: { text: string; choice: string | undefined; card: ItsmCard }) => Promise<ItsmOutcome>;
}

export const ITSM_ACTION_LABEL: Record<ItsmActionKind, string> = { comment: 'Comment', 'work-note': 'Work note', 'set-state': 'Set state', resolve: 'Resolve', assign: 'Assign to me', 'let-go': 'Revert & Let Go' };
export const ITSM_CONFIRM_LABEL: Record<ItsmActionKind, string> = { comment: 'Post comment', 'work-note': 'Add work note', 'set-state': 'Set state', resolve: 'Resolve', assign: 'Assign to me', 'let-go': 'Revert & Let Go' };

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** The choice pressed (its value) or named by the agent (its value or its label, any case). */
const pickChoice = (choices: readonly SnowChoice[] | undefined, wanted: string | undefined): SnowChoice | undefined => {
  const w = wanted?.trim().toLowerCase();
  return w ? choices?.find((x) => x.value.toLowerCase() === w) ?? choices?.find((x) => x.label.toLowerCase() === w) : undefined;
};
const RESOLVED = /^resolved$/i;

const snippet = (s: string, n = 80): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

export class ItsmActions {
  private readonly cards = new Map<string, ItsmCard>();
  private readonly runners = new Map<string, ItsmCustomCard['run']>();
  private seq = 0;

  constructor(private readonly p: ItsmActionPorts) {}

  /** The card to show for one ticket: a card the person just asked for first, then the lifecycle's by rank (an approval before a progress note). */
  cardOf(number: string): ItsmCard | undefined {
    return this.cardsOf(number)[0];
  }

  /** Every card waiting on one ticket, in the order they are shown. */
  cardsOf(number: string): ItsmCard[] {
    const n = number.toUpperCase();
    return [...this.cards.values()].filter((c) => c.target.number === n).sort((a, b) => (a.rank ?? -1) - (b.rank ?? -1));
  }

  /**
   * B4: a lifecycle card. It is queued BESIDE the ones the buttons open (a milestone must not wipe a half-written comment). A card of the same kind
   * on the same ticket is replaced, except a progress note, which collects the milestones (its text is appended). With `autonomous` (the person
   * set that step to autonomous) it is confirmed at once: the same checks and the same checked write, no card.
   */
  async propose(spec: ItsmCustomCard, autonomous = false): Promise<{ card?: ItsmCard; outcome?: ItsmOutcome }> {
    const t = { ...spec.target, number: spec.target.number.toUpperCase() };
    const same = this.cardsOf(t.number).find((c) => c.kind === spec.kind);
    if (same && spec.kind === 'progress' && same.text !== undefined && spec.text && !autonomous) {
      if (!same.text.includes(spec.text)) same.text = `${same.text}\n${spec.text}`;
      return { card: same };
    }
    if (same) this.cancel(same.id);
    const id = `itsm-${++this.seq}`;
    const card: ItsmCard = {
      id,
      kind: spec.kind,
      target: t,
      title: spec.title,
      ...(spec.text !== undefined ? { text: spec.text, textLabel: spec.textLabel ?? 'The text' } : {}),
      ...(spec.choices ? { choices: spec.choices } : {}),
      ...(spec.label ? { label: spec.label } : {}),
      ...(spec.choiceVerb ? { choiceVerb: spec.choiceVerb } : {}),
      ...(spec.confirmLabel ? { confirmLabel: spec.confirmLabel } : {}),
      ...(spec.foot ? { foot: spec.foot } : {}),
      rank: spec.rank ?? 2,
      phase: 'idle',
    };
    this.cards.set(id, card);
    this.runners.set(id, spec.run);
    if (!autonomous) return { card };
    const held = await this.ownGate(card);
    if (held) return held;
    const outcome = await this.confirm(id, spec.choices?.[0] ? { choice: spec.choices[0].value } : {});
    return { outcome };
  }

  get(id: string): ItsmCard | undefined {
    return this.cards.get(id);
  }

  /**
   */
  private async ownGate(card: ItsmCard): Promise<{ card: ItsmCard } | undefined> {
    if (!this.p.liveGate || this.p.readOnly?.()) return undefined;
    const t = card.target;
    const choice = card.choices?.[0];
    const g = await this.p.liveGate({
      system: 'itsm',
      key: this.p.jiraOf?.(t.number),
      item: t.number,
      action: `${card.title}${choice ? ` (${choice.label})` : ''}${card.text ? `\nThe text: ${card.text}` : ''}`,
      why: `J.O.B.S's own ITSM lifecycle step (${card.kind}) on ${t.number}, which the person set to autonomous.`,
      card: (concern) => ({ title: card.title, message: `${card.text ? `${card.text}\n\n` : ''}Checked before it is written:\n${concern}` }),
    });
    if (g.kind === 'run') return undefined;
    const held = (why: string): void => {
      const c = this.cards.get(card.id);
      if (c) c.error = `J.O.B.S did not do it on its own: ${why.replace(/\s+/g, ' ').slice(0, 400)} It waits for you here.`;
      this.line(t, 'progress', `J.O.B.S did not take the ${card.kind} step on its own: ${why.replace(/\s+/g, ' ').slice(0, 200)}`);
      this.p.trace?.(`[jobs-itsm] ${t.number} ${card.kind}: not done on its own: ${why.replace(/\s+/g, ' ').slice(0, 300)}`);
    };
    if (g.kind === 'refuse') {
      held(g.reason);
      return { card };
    }
    this.p.trace?.(`[jobs-itsm] ${t.number} ${card.kind}: waits for the person (live gate ${g.gateId})`);
    void g.settled
      .then(async (a) => {
        if (a.action !== 'approve') return held(a.action === 'revise' ? `you asked to change it: ${a.instructions}` : 'you refused it on the live gate.');
        if (this.cards.has(card.id) && g.take()) await this.confirm(card.id, choice ? { choice: choice.value } : {});
      })
      .catch((e: unknown) => this.p.trace?.(`[jobs-itsm] ${t.number} ${card.kind}: after the live gate: ${msg(e)}`));
    return { card };
  }

  /** Builds the consent card. Nothing is written. A second `open` on the same ticket replaces the first card. */
  async open(kind: ItsmActionKind, target: ItsmTarget): Promise<ItsmCard> {
    const t = { ...target, number: target.number.toUpperCase() };
    // Only the cards the buttons open are replaced; the lifecycle's wait beside it (a milestone's note, the approval).
    for (const c of [...this.cards.values()]) if (c.target.number === t.number && !this.runners.has(c.id)) this.cards.delete(c.id);
    const id = `itsm-${++this.seq}`;
    const base = { id, kind, target: t, phase: 'idle' as const };
    let card: ItsmCard;
    switch (kind) {
      case 'comment':
        card = { ...base, title: `Post a comment on ${t.number}? The caller sees it.`, text: '', textLabel: 'The comment' };
        break;
      case 'work-note':
        card = { ...base, title: `Add a work note on ${t.number}? Only fulfillers see it.`, text: '', textLabel: 'The work note' };
        break;
      case 'assign':
        card = { ...base, title: `Assign ${t.number} to you?` };
        break;
      case 'let-go':
        // The ITSM meaning of Revert & Let Go for a ticket that is mine: it is unassigned again. Nothing else changes in ServiceNow and J.O.B.S holds no other record of a bare ticket.
        card = { ...base, title: `Let go of ${t.number}? You are unassigned and nobody holds it. Nothing else changes.` };
        break;
      case 'set-state': {
        const all = (await this.p.client()?.choices(t.table, 'state').catch(() => [])) ?? [];
        // The instance's own states (form metadata), never a list of ours; the current one and Resolved (its own action, it needs a code) are not offered.
        const choices = all.filter((c) => c.value !== t.stateValue && !RESOLVED.test(c.label.trim()));
        card = { ...base, title: `Set the state of ${t.number}?`, text: '', textLabel: 'A work note with the change (optional)', choices };
        break;
      }
      case 'resolve': {
        const codes = (await this.p.client()?.choices(t.table, 'close_code').catch(() => [])) ?? [];
        card = { ...base, title: `Resolve ${t.number}? Pick the resolution code.`, text: '', textLabel: 'The resolution notes', choices: codes.length > 0 ? codes : [{ value: 'Solved (Permanently)', label: 'Solved (Permanently)' }] };
        break;
      }
    }
    this.cards.set(id, card);
    return card;
  }

  edit(id: string, text: string): ItsmCard | undefined {
    const c = this.cards.get(id);
    if (!c || c.phase === 'writing' || c.text === undefined) return c;
    c.text = text;
    delete c.error;
    return c;
  }

  cancel(id: string): void {
    this.cards.delete(id);
    this.runners.delete(id);
  }

  /** The click that is the consent. `choice` is the state value or the resolution code the person pressed. */
  async confirm(id: string, opts: { choice?: string; text?: string } = {}): Promise<ItsmOutcome> {
    const c = this.cards.get(id);
    if (!c) return { ok: false, message: 'That card is gone; nothing was written.' };
    if (c.phase === 'writing') return { ok: false, message: 'A write is already in flight.' };
    const ro = this.p.readOnly?.();
    if (ro) {
      c.error = ro;
      return { ok: false, message: ro };
    }
    if (opts.text !== undefined && c.text !== undefined) c.text = opts.text;
    c.phase = 'writing';
    delete c.error;
    const out = await this.perform(c, opts.choice).catch((e: unknown): ItsmOutcome => ({ ok: false, message: msg(e) }));
    c.phase = 'idle';
    if (out.ok) this.cancel(id);
    else c.error = out.message;
    return out;
  }

  /** The agent's path: VS Code's confirmation card was the consent. The same checks and the same verified write. */
  async writeConfirmed(kind: ItsmActionKind, target: ItsmTarget, input: { text?: string; choice?: string }): Promise<ItsmOutcome> {
    const card = await this.open(kind, target);
    if (input.text !== undefined && card.text !== undefined) card.text = input.text;
    return this.confirm(card.id, { ...(input.choice !== undefined ? { choice: input.choice } : {}) });
  }

  /** Undo of "Assign to me": clears the assignee again (verified). */
  async unassign(target: ItsmTarget): Promise<ItsmOutcome> {
    const ro = this.p.readOnly?.();
    if (ro) return { ok: false, message: ro };
    const client = this.p.client();
    if (!client) return { ok: false, message: 'ServiceNow is not connected.' };
    try {
      await client.unassign(target.table, target.sysId, { runId: this.p.runId() });
      this.line(target, 'assigned', `You unassigned ${target.number}`);
      this.p.written?.(target.number);
      return { ok: true, message: `${target.number} is unassigned again.` };
    } catch (e) {
      return { ok: false, message: msg(e) };
    }
  }

  /** The local spend sum of a resolved ticket; it never fails a write. */
  delivered(number: string): void {
    try {
      this.p.delivered?.(number);
    } catch {
      // the local spend record never fails a write
    }
  }

  private line(t: ItsmTarget, kind: ItsmChange['kind'], text: string): void {
    this.p.activity?.({ kind, number: t.number, sysId: t.sysId, title: t.title ?? '', text, tone: 'info', at: (this.p.now ?? Date.now)() });
  }

  private async perform(c: ItsmCard, choice: string | undefined): Promise<ItsmOutcome> {
    const run = this.runners.get(c.id);
    if (run) {
      // A lifecycle card: the hardline on the text the person may have edited, then its own checked write(s).
      assertNoSpend({ [c.textLabel ?? 'text']: c.text });
      const pick = c.choices ? pickChoice(c.choices, choice) : undefined;
      if (c.choices && !pick) return { ok: false, message: 'Pick one of the options on the card.' };
      const out = await run({ text: (c.text ?? '').trim(), choice: pick?.value ?? choice, card: c });
      if (out.ok) this.p.written?.(c.target.number);
      return out;
    }
    const kind = c.kind as ItsmActionKind;
    const client = this.p.client();
    if (!client) return { ok: false, message: 'ServiceNow is not connected (sign in first). Nothing was written.' };
    const t = c.target;
    const w = { runId: this.p.runId() };
    const text = (c.text ?? '').trim();
    // The hardline, at the moment of the write: the text may have been edited in the card.
    assertNoSpend({ [kind === 'resolve' ? 'resolution notes' : kind === 'set-state' ? 'work note' : ITSM_ACTION_LABEL[kind].toLowerCase()]: text });
    switch (kind) {
      case 'comment':
        if (!text) return { ok: false, message: 'A comment needs text.' };
        await client.comment(t.table, t.sysId, text, w);
        this.line(t, 'comment', `You commented on ${t.number}: ${snippet(text)}`);
        break;
      case 'work-note':
        if (!text) return { ok: false, message: 'A work note needs text.' };
        await client.workNote(t.table, t.sysId, text, w);
        this.line(t, 'work-note', `You added a work note on ${t.number}: ${snippet(text)}`);
        break;
      case 'assign':
        await client.assign(t.table, t.sysId, {}, w);
        this.line(t, 'assigned', `You assigned ${t.number} to yourself`);
        break;
      case 'let-go':
        await client.unassign(t.table, t.sysId, w); // verified by the client: the record is read back and must show no assignee
        this.line(t, 'assigned', `You let go of ${t.number} (unassigned)`);
        break;
      case 'set-state': {
        const pick = pickChoice(c.choices, choice);
        if (!pick) return { ok: false, message: 'Pick one of the states the instance offers.' };
        await client.setState(t.table, t.sysId, pick.value, w, text || undefined);
        this.line(t, 'state', `You moved ${t.number} to ${pick.label}`);
        break;
      }
      case 'resolve': {
        const pick = pickChoice(c.choices, choice);
        if (!pick) return { ok: false, message: 'Pick the resolution code.' };
        if (!text) return { ok: false, message: 'Resolving needs resolution notes.' };
        await client.resolve(t.table, t.sysId, { code: pick.value, notes: text }, w);
        this.line(t, 'state', `You resolved ${t.number} (${pick.label})`);
        this.delivered(t.number);
        break;
      }
    }
    this.p.trace?.(`[jobs-itsm] ${t.number}: ${kind} written and verified`);
    this.p.written?.(t.number);
    return { ok: true, message: `${t.number}: ${ITSM_ACTION_LABEL[kind].toLowerCase()} written and verified.` };
  }
}
