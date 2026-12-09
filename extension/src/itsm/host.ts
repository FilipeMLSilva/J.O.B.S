// B2b: the ITSM side of the cockpit, free of `vscode`: what cockpit/panel.ts delegates to for an ITSM item. It owns the consent cards (ItsmActions),
// the one-button control of a bare ITSM ticket (ItsmStartControl), the per-ticket detail the focus needs beyond the poll (the description and the journal,
// read when the ticket is selected and again when it changed), and the routing of the ITSM clicks. The panel gathers ports and draws.

import type { TicketStory } from '../acceptance/story.js';
import type { StartPhase, StartView } from '../cockpit/startControl.js';
import type { QueueItem } from '../queue/states.js';
import type { SnowClient } from '../servicenow/client.js';
import type { SnowJournalEntry } from '../servicenow/types.js';
import { ItsmActions, type ItsmActionKind, type ItsmActionPorts, type ItsmOutcome, type ItsmTarget, type ItsmWriteClient } from './actions.js';
import type { ItsmActivity } from './activity.js';
import type { ItsmChange } from './diff.js';
import { getBudgetHub } from '../budget/hub.js';
import { contextText, gatherContext, triageOpener, type ItsmContextClient } from './context.js';
import { PO_ITSM_READ_ONLY, storySeed, type ItsmStorySeed } from './createStory.js';
import { stateKind } from './model.js';
import { itsmFocusInput, itsmStory, type ItsmFocusInput } from './focusInput.js';
import type { ItsmLinks } from './links.js';
import { assertNoSpend } from './spendGuard.js';
import { ItsmLifecycle, type ItsmLifecyclePorts } from './lifecycle.js';
import type { RouteId } from './routing.js';
import { ItsmStartControl } from './startControl.js';
import type { ItsmRecord, ItsmSnapshot } from './types.js';

export type ItsmHostClient = ItsmWriteClient & ItsmContextClient & Pick<SnowClient, 'find'> & Partial<Pick<SnowClient, 'create' | 'group' | 'recordUrl'>>;

/** The tables a new ITSM ticket may be created in (the work J.O.B.S lists and triages). */
export const ITSM_CREATE_TABLES = ['incident', 'problem', 'sc_task'] as const;

/** A new ticket, from the cockpit or the chat. */
export interface ItsmCreateRequest {
  table?: string;
  shortDescription: string;
  description?: string;
  /** The assignment group, by name (or its sys_id). */
  group?: string;
  /** 1 (high) to 3 (low). */
  impact?: string;
  urgency?: string;
  /** A Jira ticket this ITSM ticket belongs to: linked, so the cockpit and the chat tools see them together. */
  jira?: string;
}

export type ItsmCreateOutcome = { ok: true; number: string; url: string; message: string } | { ok: false; message: string };

/** What is wrong with a create request before anything is read or written; undefined when it may go. */
export function createRequestProblem(r: ItsmCreateRequest): string | undefined {
  if (!r.shortDescription?.trim()) return 'Needs a short description: the one line the ticket is listed by.';
  if (r.shortDescription.trim().length > 160) return 'The short description is over 160 characters: keep it to one line, and put the rest in the description.';
  const table = (r.table ?? 'incident').trim().toLowerCase();
  if (!(ITSM_CREATE_TABLES as readonly string[]).includes(table)) return `A ticket is created in ${ITSM_CREATE_TABLES.join(', ')} only, not '${table}'.`;
  for (const [k, v] of [['impact', r.impact], ['urgency', r.urgency]] as const) if (v !== undefined && v !== '' && !/^[1-3]$/.test(v.trim())) return `The ${k} is 1 (high), 2 (medium) or 3 (low), not '${v}'.`;
  if (r.jira && !/^[A-Z][A-Z0-9_]+-\d+$/i.test(r.jira.trim())) return `'${r.jira}' is not a Jira key like ABC-123.`;
  return undefined;
}

/** What the B4 lifecycle needs from the editor beside the host's own ports (Jira, the saved mapping, the question for a project, autonomy, the chat). */
export type ItsmLifecycleHostPorts = Pick<ItsmLifecyclePorts, 'jira' | 'jiraLife' | 'mapping' | 'askProject' | 'saveMapping' | 'defectIssueType' | 'autonomous' | 'sendToChat' | 'facts'>;

export interface ItsmHostPorts {
  client(): ItsmHostClient | undefined;
  /** The live gate in front of a lifecycle step J.O.B.S takes on its own (itsm/actions.ts). Absent: not gated. */
  liveGate?: ItsmActionPorts['liveGate'];
  snapshot(): ItsmSnapshot | undefined;
  links: ItsmLinks;
  activity: ItsmActivity;
  /** Opens (or focuses) "ITSM - <number>" with `query` as the first message of a NEW chat. */
  openChat(number: string, query: string): Promise<{ ok: boolean; message?: string }>;
  /** Focuses the chat of the ticket when there is one; false when it has none yet. */
  focusChat(number: string): Promise<boolean>;
  openUrl(url: string): void;
  toast(text: string, undo?: { label: string; run: () => void }): void;
  /** A line under the focus header (a refusal, a result). */
  say(text: string | undefined): void;
  /** B4: the lifecycle's ports (itsm/lifecycle.ts). Absent: the routing and the approval cards do not exist (a host without Jira). */
  lifecycle?: ItsmLifecycleHostPorts;
  /** PO mode: ITSM is read-only. No write action is offered, no consent card is shown, every write is refused (here and in ItsmActions). */
  readOnly?(): boolean;
  /**
   * Create story (PO mode). `jira`: the ticket already has its Jira story, open it; `seed`: open the PO draft made from it, or start one filled
   * from the seed. Writes nothing to Jira or ServiceNow. Absent: Create story is not available.
   */
  story?(req: { jira: string } | { seed: ItsmStorySeed }): Promise<{ ok: boolean; message?: string }>;
  /** The PO draft (not created yet) made from this ITSM number, when there is one. */
  storyDraft?(number: string): string | undefined;
  /** Read the instance again (after a write). */
  refresh(): void;
  /** The cockpit redraws. */
  changed(): void;
  trace(line: string): void;
  now(): number;
}

interface Detail {
  description: string;
  journal: SnowJournalEntry[];
  /** The `sys_mod_count` the detail was read at: a changed ticket is read again. */
  mod: number;
  /** The read in flight (a second ask waits for it instead of reading again). */
  pending?: Promise<void>;
}

/** The acts this host answers. */
export const ITSM_ACTS: ReadonlySet<string> = new Set(['itsm-route', 'itsm-comment', 'itsm-worknote', 'itsm-state', 'itsm-resolve', 'itsm-assign', 'itsm-letgo', 'itsm-confirm', 'itsm-cancel', 'itsm-dismiss', 'open-itsm', 'itsm-create-story']);
/** The acts that write to ServiceNow (or open a card that would): refused in PO mode. Cancel, Don't post (local only), ServiceNow and Create story stay. */
export const ITSM_WRITE_ACTS: ReadonlySet<string> = new Set(['itsm-route', 'itsm-comment', 'itsm-worknote', 'itsm-state', 'itsm-resolve', 'itsm-assign', 'itsm-letgo', 'itsm-confirm']);

const KIND_OF_ACT: Readonly<Record<string, ItsmActionKind>> = { 'itsm-comment': 'comment', 'itsm-worknote': 'work-note', 'itsm-state': 'set-state', 'itsm-resolve': 'resolve', 'itsm-assign': 'assign', 'itsm-letgo': 'let-go' };

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class ItsmHost {
  readonly actions: ItsmActions;
  readonly start: ItsmStartControl;
  /** B4: routing, the defect, progress posts, the What-and-Why report. */
  readonly lifecycle: ItsmLifecycle;
  private readonly detail = new Map<string, Detail>();
  private seq = 0;

  constructor(private readonly p: ItsmHostPorts) {
    this.actions = new ItsmActions({
      client: () => p.client(),
      readOnly: () => (p.readOnly?.() ? PO_ITSM_READ_ONLY : undefined),
      runId: () => `cockpit-itsm-${p.now().toString(36)}-${++this.seq}`,
      activity: (c) => this.log([c]),
      delivered: (number) => void getBudgetHub()?.deliver(number, 'closed'),
      written: (number) => {
        this.detail.delete(number);
        p.refresh();
        p.changed();
      },
      trace: (l) => p.trace(l),
      now: () => p.now(),
      ...(p.liveGate ? { liveGate: p.liveGate, jiraOf: (n: string) => p.links.get(n)?.jira } : {}),
    });
    const lp = p.lifecycle;
    this.lifecycle = new ItsmLifecycle({
      actions: this.actions,
      links: p.links,
      activity: (c) => this.log([c]),
      snow: () => p.client(),
      jira: () => lp?.jira(),
      jiraLife: () => lp?.jiraLife(),
      mapping: () => lp?.mapping() ?? {},
      askProject: (g) => lp?.askProject(g) ?? Promise.resolve(undefined),
      saveMapping: (g, project) => lp?.saveMapping(g, project),
      ...(lp?.defectIssueType ? { defectIssueType: lp.defectIssueType } : {}),
      groups: () => [...new Set([...(p.snapshot()?.groups.map((x) => x.name) ?? []), ...Object.keys(lp?.mapping() ?? {})])],
      recordOf: (n) => this.recordOf(n),
      detailText: (n) => {
        const d = this.detail.get(n);
        return d ? [d.description, ...d.journal.map((j) => j.text)].join(String.fromCharCode(10)) : '';
      },
      // Nothing is written on a PO's behalf: in PO mode no step is autonomous (its card waits, unseen, for Dev mode).
      ...(lp?.autonomous ? { autonomous: (step: Parameters<NonNullable<ItsmLifecycleHostPorts['autonomous']>>[0]) => !p.readOnly?.() && lp.autonomous!(step) } : {}),
      sendToChat: (n, text) => lp?.sendToChat(n, text) ?? Promise.resolve({ ok: false, message: 'The chat is not available.' }),
      ...(lp?.facts ? { facts: lp.facts } : {}),
      runId: () => `cockpit-itsm-${p.now().toString(36)}-${++this.seq}`,
      now: () => p.now(),
      trace: (l) => p.trace(l),
      changed: () => p.changed(),
    });
    this.start = new ItsmStartControl({
      assign: (t) => this.actions.writeConfirmed('assign', t, {}),
      unassign: (t) => this.actions.unassign(t),
      triage: (t) => this.triage(t),
      recordTriage: (t) => {
        p.links.set(t.number, { triaged: true });
        getBudgetHub()?.begin('triage', t.number); // the triage run starts collecting what its model calls cost
        this.log([{ kind: 'triage', number: t.number, sysId: t.sysId, title: t.title ?? '', text: 'Triage started', tone: 'info', at: p.now() }]);
      },
      toast: (text, undo) => p.toast(text, undo),
      trace: (l) => p.trace(l),
      changed: () => p.changed(),
    });
  }

  private log(changes: ItsmChange[]): void {
    this.p.activity.add(changes);
  }

  recordOf(number: string): ItsmRecord | undefined {
    return this.p.snapshot()?.records.find((r) => r.number === number);
  }

  targetOf(item: Pick<QueueItem, 'itsm' | 'title'>): ItsmTarget | undefined {
    const ref = item.itsm;
    if (!ref) return undefined;
    const rec = this.recordOf(ref.number);
    return { number: ref.number, table: ref.table, sysId: ref.sysId, ...(rec ? { stateValue: rec.state.value } : {}), title: rec?.shortDescription ?? item.title };
  }

  /** Reads what the focus shows beyond the poll: the description and the journal. Again when the ticket changed. A failure leaves the focus with what it has. */
  loadDetail(number: string): Promise<void> {
    const rec = this.recordOf(number);
    const client = this.p.client();
    if (!rec || !client) return Promise.resolve();
    const had = this.detail.get(number);
    if (had?.pending) return had.pending;
    if (had && had.mod === rec.modCount) return Promise.resolve();
    const pending = (async (): Promise<void> => {
      try {
        const [record, journal] = await Promise.all([client.record(rec.table, rec.sysId, ['description']), client.journal(rec.sysId, 15, rec.table).catch(() => [] as SnowJournalEntry[])]);
        this.detail.set(number, { description: record.description?.value ?? '', journal, mod: rec.modCount });
      } catch (err) {
        this.p.trace(`[jobs-itsm] the detail of ${number} could not be read: ${msg(err)}`);
        this.detail.set(number, { description: had?.description ?? '', journal: had?.journal ?? [], mod: rec.modCount });
      }
      this.p.changed();
    })();
    this.detail.set(number, { description: had?.description ?? '', journal: had?.journal ?? [], mod: rec.modCount, pending });
    return pending;
  }

  /** What the shipped focus needs for an ITSM item. A bare ticket also gets its story and its one button; a ticket with a counterpart keeps the Jira ticket's. */
  focusFor(item: QueueItem): { itsm: ItsmFocusInput; story?: TicketStory; start?: StartView } | undefined {
    const ref = item.itsm;
    const snap = this.p.snapshot();
    if (!ref || !snap) return undefined;
    const rec = snap.records.find((r) => r.number === ref.number);
    if (!rec) return undefined;
    const d = this.detail.get(ref.number);
    if (!d || (d.mod !== rec.modCount && !d.pending)) void this.loadDetail(ref.number);
    const ro = this.p.readOnly?.() === true;
    const link = this.p.links.get(ref.number);
    if (ro) {
      // PO mode reads only: no consent card, no routing card, no one button (Assign to me writes); Create story instead.
      const jira = ref.jiraKey ?? link?.jira;
      const story = jira ? ('jira' as const) : this.p.storyDraft?.(ref.number) ? ('draft' as const) : undefined;
      const itsm = itsmFocusInput({ rec, ...(ref.jiraKey ? { jira: ref.jiraKey } : {}), now: this.p.now(), activity: this.p.activity.of(ref.number), journal: d?.journal ?? [], me: snap.me, canWrite: false, readOnly: true, ...(story && this.p.story ? { story } : {}) });
      if (!this.p.story) itsm.actions = [];
      return ref.jiraKey ? { itsm } : { itsm, story: itsmStory(rec, d?.description, this.p.now()) };
    }
    const card = this.actions.cardOf(ref.number);
    if (link?.needs === 'approval' && !this.actions.cardsOf(ref.number).some((c) => c.kind === 'publish')) void this.lifecycle.ensureApprovalCard(ref.number).then(() => this.p.changed());
    if (link?.pendingProgress && !this.actions.cardsOf(ref.number).some((c) => c.kind === 'progress')) void this.lifecycle.ensureProgressCard(ref.number);
    const routing = link?.needs === 'routing' ? this.lifecycle.routingCard(ref.number) : undefined;
    const itsm = itsmFocusInput({ rec, ...(ref.jiraKey ? { jira: ref.jiraKey } : {}), now: this.p.now(), activity: this.p.activity.of(ref.number), journal: d?.journal ?? [], me: snap.me, ...(card ? { card } : {}), ...(routing ? { routing } : {}), canWrite: !!this.p.client() });
    if (ref.jiraKey) return { itsm };
    return { itsm, story: itsmStory(rec, d?.description, this.p.now()), start: this.start.view(rec, !!this.p.links.get(ref.number)?.triaged) };
  }

  /** The context by code, then the chat. Resolves once the chat is open. */
  async triage(t: ItsmTarget): Promise<{ ok: boolean; message?: string }> {
    const client = this.p.client();
    if (!client) return { ok: false, message: 'ServiceNow is not connected (sign in first).' };
    try {
      const ctx = await gatherContext(client, { number: t.number, table: t.table, sysId: t.sysId, ...(this.p.links.get(t.number)?.jira ? { jira: this.p.links.get(t.number)!.jira! } : {}) }, this.p.now());
      return await this.p.openChat(t.number, triageOpener(ctx));
    } catch (err) {
      return { ok: false, message: `Triage could not read the ticket: ${msg(err)}` };
    }
  }

  /** The start button of a bare ITSM ticket. */
  async startClick(item: QueueItem, phase: StartPhase): Promise<{ status: string; message?: string }> {
    const t = this.targetOf(item);
    if (!t) return { status: 'ignored' };
    if (this.p.readOnly?.()) return { status: 'error', message: PO_ITSM_READ_ONLY };
    const out = await this.start.click(t, phase);
    return out.status === 'error' ? { status: 'error', message: out.message } : { status: out.status };
  }

  /** The table and sys_id of a ticket by its number: from the poll when it is there, else asked of ServiceNow (an agent may name a ticket the poll does not hold). */
  async targetByNumber(number: string): Promise<ItsmTarget> {
    const n = number.toUpperCase();
    const rec = this.recordOf(n);
    if (rec) return { number: n, table: rec.table, sysId: rec.sysId, stateValue: rec.state.value, title: rec.shortDescription };
    const client = this.p.client();
    if (!client) throw new Error('ServiceNow is not connected (sign in first).');
    const found = await client.find(n);
    return { number: n, table: found.table, sysId: found.record.sys_id?.value ?? '', stateValue: found.record.state?.value ?? '', title: found.record.short_description?.value ?? '' };
  }

  /** For the agent's read tool: the ticket context as the chat gets it (by code). */
  async readContext(number: string): Promise<string> {
    const client = this.p.client();
    if (!client) throw new Error('ServiceNow is not connected (sign in first).');
    const t = await this.targetByNumber(number);
    const jira = this.p.links.get(t.number)?.jira;
    return contextText(await gatherContext(client, { number: t.number, table: t.table, sysId: t.sysId, ...(jira ? { jira } : {}) }, this.p.now()));
  }

  /**
   * Creates a ServiceNow ticket. The caller's consent comes first (the cockpit's confirmation, or the live gate for the chat tool); here, the same
   * hard checks as every ITSM write: not in PO mode, no spend or budget in the text, the group must exist. The record carries the provenance marker
   * (the client adds it), is linked to the Jira ticket when one is given, gets an Activity line, and the feed is read again.
   */
  async createRecord(r: ItsmCreateRequest): Promise<ItsmCreateOutcome> {
    if (this.p.readOnly?.()) return { ok: false, message: PO_ITSM_READ_ONLY };
    const problem = createRequestProblem(r);
    if (problem) return { ok: false, message: problem };
    const client = this.p.client();
    if (!client?.create) return { ok: false, message: 'ServiceNow is not connected in this window (sign in first), so nothing was created.' };
    const table = (r.table ?? 'incident').trim().toLowerCase();
    try {
      assertNoSpend({ 'short description': r.shortDescription, description: r.description });
      const extra: Record<string, string> = {};
      if (r.impact?.trim()) extra.impact = r.impact.trim();
      if (r.urgency?.trim()) extra.urgency = r.urgency.trim();
      if (r.group?.trim()) {
        const g = r.group.trim();
        if (/^[0-9a-f]{32}$/.test(g)) extra.assignment_group = g;
        else {
          const found = client.group ? await client.group(g) : undefined;
          if (!found?.sysId) return { ok: false, message: `No assignment group named '${g}' (or this sign-in cannot see it). Nothing was created.` };
          extra.assignment_group = found.sysId;
        }
      }
      const runId = `cockpit-itsm-${this.p.now().toString(36)}-${++this.seq}`;
      const made = await client.create(table, { shortDescription: r.shortDescription.trim(), ...(r.description?.trim() ? { description: r.description.trim() } : {}), extra }, { runId });
      const sysId = made.sys_id?.value ?? '';
      const number = (made.number?.value ?? sysId).toUpperCase();
      const url = sysId && client.recordUrl ? client.recordUrl(table, sysId) : '';
      const jira = r.jira?.trim().toUpperCase();
      if (jira && number) this.p.links.set(number, { jira });
      this.p.activity.add([{ kind: 'new', number, sysId, title: r.shortDescription.trim(), text: `Created by you through J.O.B.S${made.assignment_group?.display ? `, for ${made.assignment_group.display}` : ''}${jira ? `, linked to ${jira}` : ''}.`, tone: 'info', at: this.p.now() }]);
      this.p.trace(`[jobs-itsm] created ${number} in ${table}${jira ? ` (linked to ${jira})` : ''}`);
      this.p.refresh();
      this.p.changed();
      return { ok: true, number, url, message: `Created ${number}${made.priority?.display ? ` (${made.priority.display})` : ''}${made.assignment_group?.display ? ` for ${made.assignment_group.display}` : ''}${jira ? `, linked to ${jira}` : ''}.${url ? ` ${url}` : ''}` };
    } catch (err) {
      return { ok: false, message: `Nothing was created: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /** For J.O.B.S Dev's ITSM write tools: the Planner's approval, or the person's yes on VS Code's card, was the consent (lmtools/liveGate.ts); the same checks
   * and the same verified write as the cockpit's cards. */
  async writeConfirmed(kind: ItsmActionKind, number: string, input: { text?: string; choice?: string }): Promise<ItsmOutcome> {
    if (this.p.readOnly?.()) return { ok: false, message: PO_ITSM_READ_ONLY };
    return this.actions.writeConfirmed(kind, await this.targetByNumber(number), input);
  }

  /** Answers an ITSM act; false when it is not one of this host's (the panel goes on with its own). */
  async act(actId: string, data: string | undefined, text: string | undefined, item: QueueItem | undefined): Promise<boolean> {
    if (!ITSM_ACTS.has(actId)) return false;
    if (actId === 'open-itsm') {
      const url = item?.itsm?.url ?? (item?.itsm ? this.recordOf(item.itsm.number)?.url : undefined);
      if (url) this.p.openUrl(url);
      else this.p.say('ServiceNow did not give a link for this ticket.');
      return true;
    }
    // PO mode is read-only on ITSM: the buttons are not offered, and an act that reaches here anyway is refused in one line.
    if (ITSM_WRITE_ACTS.has(actId) && this.p.readOnly?.()) {
      this.p.say(PO_ITSM_READ_ONLY);
      this.p.changed();
      return true;
    }
    if (actId === 'itsm-create-story') {
      const out = item ? await this.createStory(item) : { ok: false, message: 'Pick an ITSM ticket first.' };
      this.p.say(out.ok ? undefined : out.message);
      this.p.changed();
      return true;
    }
    const t = item ? this.targetOf(item) : undefined;
    if (actId === 'itsm-cancel') {
      const c = t ? this.actions.cardOf(t.number) : undefined;
      if (c) this.actions.cancel(c.id);
      this.p.say(undefined);
      this.p.changed();
      return true;
    }
    if (!t) return true;
    if (actId === 'itsm-dismiss') {
      this.lifecycle.dismissProgress(t.number);
      this.p.say(undefined);
      this.p.changed();
      return true;
    }
    if (actId === 'itsm-confirm') {
      const c = this.actions.cardOf(t.number);
      if (!c) return true;
      this.p.changed(); // the card shows "writing" while the one write is in flight
      const out: ItsmOutcome = await this.actions.confirm(c.id, { ...(data !== undefined ? { choice: data } : {}), ...(text !== undefined ? { text } : {}) });
      this.p.say(out.ok ? out.message : undefined);
      this.p.changed();
      return true;
    }
    if (actId === 'itsm-route') {
      this.p.say(undefined);
      const out = await this.lifecycle.route(t.number, data as RouteId);
      if (!out.ok && out.message) this.p.say(out.message);
      this.p.changed();
      return true;
    }
    const kind = KIND_OF_ACT[actId];
    if (!kind) return true;
    this.p.say(undefined);
    await this.actions.open(kind, t);
    this.p.changed();
    return true;
  }

  /**
   * Create story on an open ITSM ticket (PO mode). The Jira story already made from it is opened; else the PO side opens the draft made from it
   * or starts one from the seed (the ticket context read by code; without it, what the poll and the focus read). Writes nothing anywhere.
   */
  async createStory(item: Pick<QueueItem, 'itsm' | 'title'>): Promise<{ ok: boolean; message?: string }> {
    const ref = item.itsm;
    if (!ref) return { ok: false, message: 'This is not an ITSM ticket.' };
    if (!this.p.story) return { ok: false, message: 'Create story is a PO-mode action. Switch to PO mode first.' };
    const n = ref.number.toUpperCase();
    const rec = this.recordOf(n);
    const kind = rec ? stateKind(rec.state.label || rec.state.value) : undefined;
    if (kind === 'closed' || kind === 'resolved') return { ok: false, message: `${n} is ${kind}: a story is made from an open ticket only.` };
    const jira = this.p.links.get(n)?.jira ?? ref.jiraKey;
    if (jira) return this.p.story({ jira });
    const group = rec?.group?.name;
    const map = this.p.lifecycle?.mapping() ?? {};
    const g = group ? Object.keys(map).find((x) => x.toLowerCase() === group.toLowerCase()) : undefined;
    const project = g ? map[g]?.project : undefined;
    return this.p.story({ seed: storySeed(await this.storySource(n, rec, item.title, ref), project) });
  }

  private async storySource(n: string, rec: ItsmRecord | undefined, title: string, ref: NonNullable<QueueItem['itsm']>): Promise<Parameters<typeof storySeed>[0]> {
    const client = this.p.client();
    if (client && rec) {
      try {
        const c = await gatherContext(client, { number: n, table: rec.table, sysId: rec.sysId }, this.p.now());
        return { ...c, number: n, url: rec.url ?? c.url };
      } catch (err) {
        this.p.trace(`[jobs-itsm] the context of ${n} could not be read for Create story: ${msg(err)}`);
      }
    }
    const d = this.detail.get(n);
    return { number: n, className: rec?.className ?? '', shortDescription: rec?.shortDescription ?? title, description: d?.description ?? '', ...(rec?.group?.name ? { group: rec.group.name } : {}), ...(rec?.priority ? { priority: rec.priority } : {}), ...(rec?.url ?? ref.url ? { url: (rec?.url ?? ref.url)! } : {}), journal: d?.journal ?? [] };
  }

  /** "Open in chat" of a bare ITSM ticket: the existing chat, else a new one with the context. Does not record "Triage started". */
  async openChat(item: QueueItem): Promise<void> {
    const t = this.targetOf(item);
    if (!t) return;
    if (await this.p.focusChat(t.number)) return;
    const out = await this.triage(t);
    if (!out.ok && out.message) this.p.say(out.message);
  }
}
