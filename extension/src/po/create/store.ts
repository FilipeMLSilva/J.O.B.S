// The Create draft store. Local only (a memento) until Create, saved on every change, survives a reload. Free of `vscode`.
//
// HARDLINE 1, structural: What and Why (the intent) are written ONLY by a person's event. The store has two doors and they do not overlap:
//   `applyPerson(id, event)`  the person typed it, accepted the suggestion that sat beside their text, or quoted their own chat message;
//   `applyModel(id, event)`   what a model path may do: put a SUGGESTION beside What / Why, and write the other sections (title, edge cases, ACCs, priority).
// Each door checks the event's `type` at run time against its own list, so a model path cannot forge a person's event and a person's event cannot be a
// model's (the compile-time types say the same; the run-time check is for what a cast or a JSON parse could smuggle). The proposer (propose.ts) is handed
// `ModelDraftWriter`, which has `applyModel` and reads, nothing else.

import type { Memento } from '../../chats/switch.js';
import type { PoDraftPort, PoLifecycleConfig, BatchDraft } from '../actions/types.js';
import {
  batchGaps,
  blankDraft,
  descriptionOf,
  isDefectField,
  isIssueType,
  fingerprint,
  intentReady,
  isIntentSection,
  labelsFor,
  openSections,
  requiredOpen,
  readyToCreate,
  sanitizeTitle,
  sectionGap,
  validateTitle,
  workingOn,
  type BatchMeta,
  type DefectField,
  type EdgeState,
  type IntentSection,
  type IssueType,
  type SectionId,
  type TicketDraft,
} from './model.js';

export const TICKET_DRAFTS_KEY = 'jobs.po.ticketDrafts.v1';

export class IntentRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntentRefused';
  }
}

/** What a PERSON did. The only events that may put words in What or Why. */
export type PersonEvent =
  | { type: 'person-typed'; section: IntentSection | 'title'; text: string }
  | { type: 'person-accepted-suggestion'; section: IntentSection }
  | { type: 'person-chat-quote'; section: IntentSection; text: string }
  | { type: 'person-confirmed-intent' }
  | { type: 'person-dismissed-suggestion'; section: IntentSection }
  | { type: 'person-added-edge'; text: string; state?: EdgeState }
  | { type: 'person-marked-edge'; index: number; state: EdgeState }
  | { type: 'person-removed-edge'; index: number }
  | { type: 'person-edge-none'; none: boolean }
  | { type: 'person-added-acc'; text: string }
  | { type: 'person-removed-acc'; index: number }
  | { type: 'person-set-priority'; value: string | undefined }
  | { type: 'person-set-epic'; epic: { key: string; summary?: string } | undefined }
  | { type: 'person-set-labels'; labels: readonly string[] }
  | { type: 'person-set-components'; components: readonly string[] }
  /** The Plans team; null = no team; undefined = back to the project's own. */
  | { type: 'person-set-team'; team: { id: string; name: string } | null | undefined }
  // A ticket that is a line of a batch
  | { type: 'person-set-type'; issueType: IssueType }
  | { type: 'person-set-defect'; field: DefectField; text: string }
  | { type: 'person-resolved-maybe'; choice: 'new' | 'skip' }
  | { type: 'person-dropped-line'; dropped: boolean }
  /** Undo of what the Exact matches switch applied (only what is still as it put it). */
  | { type: 'person-undid-match' };

/** What a MODEL path may do. Never the intent itself: only a suggestion beside it. */
export type ModelEvent =
  | { type: 'model-suggested'; section: IntentSection; text: string }
  | { type: 'model-proposed-title'; title: string }
  /** `mark`: Fill the gaps marks each with its lean (the person changes any mark with one click). */
  | { type: 'model-proposed-edge-cases'; items: readonly { text: string; leaning?: 'settled' | 'inconclusive' }[]; mark?: boolean }
  | { type: 'model-proposed-accs'; items: readonly string[] }
  | { type: 'model-proposed-priority'; value: string; reason?: string }
  /** The Exact matches switch: ONE existing epic / label / component that fits exactly, into an EMPTY Classification field (never over the person's choice, never a new one). */
  | { type: 'model-applied-match'; epic?: { key: string; summary?: string }; labels?: readonly string[]; components?: readonly string[] }
  | { type: 'model-working'; section: SectionId | undefined }
  /** `section`: the note is that section's own failure (only its "writing" ends); without, every section in flight ends. */
  | { type: 'model-note'; note: string | undefined; section?: SectionId }
  /**
   * What a research run settled, from verified evidence: each edge case it reconsidered (by its number AND its text, so an edge case edited since is left
   * alone), and the edge cases and criteria it found missing. Never the intent. Added items are `proposed`; the person keeps, changes or removes them.
   */
  | { type: 'model-research-applied'; marks: readonly { index: number; text: string; state: 'settled' | 'inconclusive'; why?: string }[]; addEdges: readonly { text: string; state: 'settled' | 'inconclusive'; why?: string }[]; addAccs: readonly string[] };

export const PERSON_EVENT_TYPES: readonly PersonEvent['type'][] = [
  'person-typed',
  'person-accepted-suggestion',
  'person-chat-quote',
  'person-confirmed-intent',
  'person-dismissed-suggestion',
  'person-added-edge',
  'person-marked-edge',
  'person-removed-edge',
  'person-edge-none',
  'person-added-acc',
  'person-removed-acc',
  'person-set-priority',
  'person-set-epic',
  'person-set-labels',
  'person-set-components',
  'person-set-team',
  'person-set-type',
  'person-set-defect',
  'person-resolved-maybe',
  'person-dropped-line',
  'person-undid-match',
];
export const MODEL_EVENT_TYPES: readonly ModelEvent['type'][] = ['model-suggested', 'model-proposed-title', 'model-proposed-edge-cases', 'model-proposed-accs', 'model-proposed-priority', 'model-applied-match', 'model-working', 'model-note', 'model-research-applied'];

/** What a model path is handed: reads, and the model door. No person door, so no intent can be written through it. */
export interface ModelDraftWriter {
  get(id: string): TicketDraft | undefined;
  applyModel(id: string, event: ModelEvent): TicketDraft;
}

const MAX_TEXT = 4000;
const MAX_ITEMS = 40;

export class TicketDraftStore implements ModelDraftWriter {
  private readonly inFlight = new Set<string>();
  /** Drafts whose Create was interrupted by a reload: the writer looks for the ticket before it writes. */
  private readonly resumed = new Set<string>();

  constructor(
    private readonly memento: Memento,
    private readonly opts: {
      now?: () => number;
      lifecycle?: () => PoLifecycleConfig;
      /** The tracker's record of the draft follows every change (title, what it waits on). */
      onChange?: (d: TicketDraft) => void;
      /** What a batch sets once for all its tickets (Epic, Labels, Components); a ticket's own choice overrides it. */
      shared?: (batchId: string) => { epic?: { key: string; summary?: string }; labels: string[]; components: string[] } | undefined;
    } = {},
  ) {
    for (const d of this.read()) if (d.status === 'creating') this.resumed.add(d.id);
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private read(): TicketDraft[] {
    const raw = this.memento.get<TicketDraft[]>(TICKET_DRAFTS_KEY);
    return Array.isArray(raw) ? raw : [];
  }

  private save(list: TicketDraft[]): void {
    void this.memento.update(TICKET_DRAFTS_KEY, list);
  }

  all(): TicketDraft[] {
    return this.read();
  }

  get(id: string): TicketDraft | undefined {
    return this.read().find((d) => d.id === id);
  }

  /** A new draft under a number the creation book gave it. */
  add(id: string, project: string, from?: { updates?: string; updatesBase?: string }): TicketDraft {
    const list = this.read();
    if (list.some((d) => d.id === id)) throw new Error(`the draft ${id} already exists`);
    const d = { ...blankDraft(id, project, this.now()), ...(from?.updates ? { updates: from.updates, ...(from.updatesBase !== undefined ? { updatesBase: from.updatesBase } : {}) } : {}) };
    this.save([...list, d]);
    this.opts.onChange?.(d);
    return d;
  }

  private commit(id: string, change: (d: TicketDraft, next: () => number) => TicketDraft): TicketDraft {
    const list = this.read();
    const i = list.findIndex((d) => d.id === id);
    if (i < 0) throw new Error(`there is no draft ${id}`);
    const before = list[i]!;
    if (before.status === 'created') throw new Error(`${id} is already created, so it is no longer a draft`);
    let seq = before.seq;
    const changed = { ...change({ ...before }, () => (seq += 1)), updatedAt: this.now() };
    const done = { ...changed, seq };
    list[i] = done;
    this.save(list);
    this.opts.onChange?.(done);
    return done;
  }

  /** The draft changed by the person's own act. */
  applyPerson(id: string, event: PersonEvent): TicketDraft {
    if (!event || !PERSON_EVENT_TYPES.includes(event.type)) throw new IntentRefused(`"${String((event as { type?: unknown })?.type)}" is not something a person did, so nothing was written.`);
    return this.commit(id, (d, next) => {
      const done = applyPersonEvent(d, event, next);
      return event.type === 'person-confirmed-intent' ? { ...done, intentConfirmedAt: this.now() } : done;
    });
  }

  /** The draft changed by a model path: a suggestion beside What / Why, or one of the other sections. Never the intent. */
  applyModel(id: string, event: ModelEvent): TicketDraft {
    if (!event || !MODEL_EVENT_TYPES.includes(event.type)) throw new IntentRefused(`"${String((event as { type?: unknown })?.type)}" is not something a model may do to a draft; the intent is written by a person only.`);
    return this.commit(id, (d, next) => applyModelEvent(d, event, next));
  }

  /** The record of a draft that became this ticket (who confirmed its What and Why, how and when), for the created ticket's Why tab. */
  byCreatedKey(key: string): { intentSource?: string; intentAt: number } | undefined {
    const d = this.read().find((x) => x.createdKey === key);
    return d ? { ...(d.intentSource ? { intentSource: d.intentSource } : {}), intentAt: d.intentConfirmedAt ?? d.updatedAt } : undefined;
  }

  // ---- the tickets of a batch are drafts of this same store ------------------------------------------------------------

  /** A new ticket that is one line of a batch. The line is the person's own words (they pasted it), so it goes in What through the person's door. */
  addBatchTicket(id: string, project: string, meta: BatchMeta, issueType: IssueType, title?: string): TicketDraft {
    this.add(id, project);
    this.applyPerson(id, { type: 'person-typed', section: 'what', text: meta.line });
    this.commit(id, (d) => ({ ...d, issueType, batch: meta, ...(title ? { title, titleBy: 'proposed' as const } : {}) }));
    return this.get(id)!;
  }

  /**
   * A draft made from an ITSM ticket (Create story, PO mode). The person's click brought the ticket's own text in (like a pasted batch line), so
   * What and Why go through the person's door; they are not confirmed (the person reads and confirms them). The title is the ticket's short
   * description made valid, marked proposed. The ITSM number stays on the draft.
   */
  addFromItsm(id: string, project: string, seed: { itsm: string; title: string; what: string; why: string }): TicketDraft {
    this.add(id, project);
    if (seed.what.trim()) this.applyPerson(id, { type: 'person-typed', section: 'what', text: seed.what });
    if (seed.why.trim()) this.applyPerson(id, { type: 'person-typed', section: 'why', text: seed.why });
    const title = sanitizeTitle(seed.title);
    return this.commit(id, (d) => ({ ...d, itsm: seed.itsm.toUpperCase(), ...(title ? { title, titleBy: 'proposed' as const } : {}) }));
  }

  /**
   * A follow-up handed over by a Dev run (its plan's `handovers`). The Planner wrote its What and Why, so they go in as SUGGESTIONS beside empty
   * sections (the model door): the PO accepts or rewrites them, and nothing reaches Jira until they create it.
   */
  addFromDev(id: string, project: string, seed: { source: string; title: string; what: string; why: string }): TicketDraft {
    this.add(id, project);
    if (seed.what.trim()) this.applyModel(id, { type: 'model-suggested', section: 'what', text: seed.what });
    if (seed.why.trim()) this.applyModel(id, { type: 'model-suggested', section: 'why', text: seed.why });
    const title = sanitizeTitle(seed.title);
    return this.commit(id, (d) => ({ ...d, fromDev: seed.source.toUpperCase(), ...(title ? { title, titleBy: 'proposed' as const } : {}) }));
  }

  /**
   * A draft started from ad-hoc work (its chat, commits and diff). Only the origin is recorded here: What and Why stay empty until the person writes
   * them or accepts a suggestion drawn from that work (Fill the gaps).
   */
  addFromAdhoc(id: string, project: string, adhoc: { id: string; title?: string }): TicketDraft {
    this.add(id, project);
    return this.commit(id, (d) => ({ ...d, adhoc: { id: adhoc.id, ...(adhoc.title ? { title: adhoc.title } : {}) } }));
  }

  /** The follow-up a Dev ticket already handed over under this title (a run that resumes does not hand it over twice). */
  byDev(source: string, title: string): TicketDraft | undefined {
    const s = source.toUpperCase();
    const t = sanitizeTitle(title) || title.trim();
    return this.read().find((d) => d.fromDev === s && d.title === t);
  }

  /** The draft made from an ITSM ticket (the newest, a created one included: its `createdKey` is the Jira story), when there is one. */
  byItsm(number: string): TicketDraft | undefined {
    const n = number.toUpperCase();
    return this.read()
      .filter((d) => d.itsm === n && !d.batch?.dropped)
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  /** The structure of a batch line (merged into, maybe, the sections the chat filled). Never text of the intent. */
  setBatch(id: string, patch: Partial<BatchMeta>): TicketDraft {
    return this.commit(id, (d) => {
      if (!d.batch) throw new Error(`${id} is not a ticket of a batch`);
      return { ...d, batch: { ...d.batch, ...patch } };
    });
  }

  /** The tickets of a batch, in the order of the lines. */
  itemsOf(batchId: string): TicketDraft[] {
    return this.read().filter((d) => d.batch?.id === batchId).sort((a, b) => a.batch!.order - b.batch!.order);
  }

  /** The person discarded ONE ticket draft: it is deleted on this machine. A created ticket, or one being created now, is not a draft to discard. */
  discard(id: string): boolean {
    const list = this.read();
    const d = list.find((x) => x.id === id);
    if (!d || d.status === 'created' || d.status === 'creating' || this.inFlight.has(id)) return false;
    this.save(list.filter((x) => x.id !== id));
    this.resumed.delete(id);
    return true;
  }

  /** The person discarded the batch: its LOCAL drafts go. A ticket already created is not a draft any more and stays as the record of what was made. */
  discardBatch(batchId: string): number {
    const list = this.read();
    const keep = list.filter((d) => d.batch?.id !== batchId || d.status === 'created');
    this.save(keep);
    return list.length - keep.length;
  }

  // ---- the create port (the registry's `createDraft` reads a draft as a BatchDraft) ------------------------------------------------

  /** The draft as the create action reads it: its text, its classification and what is left to do. */
  asBatchDraft(id: string): BatchDraft | undefined {
    const d = this.get(id);
    if (!d) return undefined;
    const lc = this.opts.lifecycle?.();
    const shared = d.batch ? this.opts.shared?.(d.batch.id) : undefined;
    const own = d.classification;
    const epic = own.epic ?? shared?.epic;
    // a ticket's own labels / components override the batch's; the lifecycle label follows the ticket's own edge cases
    const chosen = own.labels.length ? own.labels : (shared?.labels ?? []);
    const labels = lc ? labelsFor({ ...d, classification: { ...own, labels: chosen } }, lc) : chosen;
    const components = own.components.length ? own.components : (shared?.components ?? []);
    const ready = readyToCreate(d) || d.status === 'creating';
    const type = d.issueType ?? 'Story';
    const gaps = d.batch ? batchGaps(d).map((g) => g.question) : [...(intentReady(d) ? [] : ['Confirm What and Why.']), ...requiredOpen(d).map((x) => sectionGap(d, x)!)];
    const status: BatchDraft['status'] = d.status === 'created' ? 'created' : d.batch?.dropped ? 'dropped' : d.batch?.mergedInto ? 'merged' : d.refused && ready ? 'refused' : ready ? 'ready' : 'gap';
    return {
      id: d.id,
      ...(d.batch ? { batchId: d.batch.id } : {}),
      project: d.project,
      summary: d.title,
      description: descriptionOf(d),
      issueType: type,
      status,
      ...(d.createdKey ? { createdKey: d.createdKey } : {}),
      ...(d.updates ? { updates: d.updates, ...(d.updatesBase !== undefined ? { updatesBase: d.updatesBase } : {}) } : {}),
      ...(d.refused ? { refusedReason: d.refused } : {}),
      updatedAt: d.updatedAt,
      criteria: type === 'Story' ? d.accs.map((a) => a.text) : [],
      ...(d.classification.priority ? { priority: d.classification.priority.value } : {}),
      ...(epic ? { epic: epic.key } : {}),
      labels,
      components,
      ...(own.team ? ('none' in own.team ? { team: null } : { team: own.team.id, teamName: own.team.name }) : {}),
      fingerprint: fingerprint(d),
      gaps,
      ...(this.resumed.has(d.id) ? { resumed: true } : {}),
      ...(d.batch ? {} : { ticket: true }),
    };
  }

  /** Takes the draft for ONE write. False when it is created, being created in this window, or not complete. */
  claim(id: string): boolean {
    const d = this.get(id);
    if (!d || d.status === 'created' || this.inFlight.has(id)) return false;
    if (d.status === 'drafting' && !readyToCreate(d)) return false;
    this.inFlight.add(id);
    // persisted, so a reload in the middle of the write is known (the writer then looks for the ticket before it writes)
    this.commit(id, (x) => ({ ...x, status: 'creating', refused: undefined }));
    return true;
  }

  markCreated(id: string, ticketKey: string): void {
    const list = this.read();
    const i = list.findIndex((d) => d.id === id);
    if (i < 0) return;
    list[i] = { ...list[i]!, status: 'created', createdKey: ticketKey, refused: undefined, updatedAt: this.now() };
    this.save(list);
    this.inFlight.delete(id);
    this.resumed.delete(id);
    this.opts.onChange?.(list[i]!);
  }

  markRefused(id: string, reason: string): void {
    const list = this.read();
    const i = list.findIndex((d) => d.id === id);
    if (i < 0) return;
    list[i] = { ...list[i]!, status: 'drafting', refused: reason, updatedAt: this.now() };
    this.save(list);
    this.inFlight.delete(id);
    this.resumed.delete(id);
    this.opts.onChange?.(list[i]!);
  }

  /** A person's "Create again" after a refusal clears the reason. */
  clearRefusal(id: string): void {
    this.commit(id, (d) => ({ ...d, refused: undefined }));
  }

  /** The person moved on from the refusal or an interrupted write: the draft is a draft again. */
  reopen(id: string): void {
    this.inFlight.delete(id);
    this.resumed.delete(id);
    this.commit(id, (d) => ({ ...d, status: 'drafting' }));
  }
}

// ---- the reducers (pure) --------------------------------------------------------------------------------------------------------

const clip = (s: string): string => s.slice(0, MAX_TEXT);
const clean = (s: unknown): string => (typeof s === 'string' ? clip(s.replace(/\r\n?/g, '\n')) : '');

function applyPersonEvent(d: TicketDraft, e: PersonEvent, next: () => number): TicketDraft {
  switch (e.type) {
    case 'person-typed': {
      const text = clean(e.text);
      if (e.section === 'title') return { ...d, title: text, titleBy: 'person', refused: undefined };
      if (!isIntentSection(e.section)) throw new IntentRefused('That is not a section a person types.');
      return { ...d, [e.section]: text, intentConfirmed: false, intentSource: mixSource(d, 'typed'), refused: undefined };
    }
    case 'person-chat-quote': {
      if (!isIntentSection(e.section)) throw new IntentRefused('That is not a section a person quotes into.');
      return { ...d, [e.section]: clean(e.text), intentConfirmed: false, intentSource: mixSource(d, 'chat-quote'), refused: undefined };
    }
    case 'person-accepted-suggestion': {
      const text = d.suggestions[e.section];
      if (!text) throw new IntentRefused(`There is no suggestion for ${e.section === 'what' ? 'What' : 'Why'} to accept.`);
      const { [e.section]: _used, ...rest } = d.suggestions;
      return { ...d, [e.section]: text, suggestions: rest, intentConfirmed: false, intentSource: mixSource(d, 'accepted-suggestion'), refused: undefined };
    }
    case 'person-dismissed-suggestion': {
      const { [e.section]: _gone, ...rest } = d.suggestions;
      return { ...d, suggestions: rest };
    }
    case 'person-confirmed-intent':
      if (!d.what.trim() || (d.issueType !== 'Defect' && !d.why.trim())) throw new IntentRefused('Write both What and Why before you confirm them.');
      return { ...d, intentConfirmed: true, note: undefined };
    case 'person-added-edge': {
      const text = clean(e.text).trim();
      if (!text) throw new IntentRefused('An edge case needs words.');
      if (d.edgeCases.length >= MAX_ITEMS) throw new IntentRefused(`A ticket holds at most ${MAX_ITEMS} edge cases.`);
      return { ...d, edgeNone: false, edgeCases: [...d.edgeCases, { id: `e${next()}`, text, state: e.state ?? 'settled', by: 'person' }] };
    }
    case 'person-marked-edge': {
      if (!d.edgeCases[e.index]) throw new IntentRefused(`There is no edge case ${e.index + 1}.`);
      return { ...d, edgeCases: d.edgeCases.map((x, i) => (i === e.index ? { ...x, state: e.state, markedBy: undefined, why: undefined } : x)) };
    }
    case 'person-removed-edge':
      return { ...d, edgeCases: d.edgeCases.filter((_, i) => i !== e.index) };
    case 'person-edge-none':
      return { ...d, edgeNone: e.none, edgeCases: e.none ? [] : d.edgeCases };
    case 'person-added-acc': {
      const text = clean(e.text).trim();
      if (!text) throw new IntentRefused('An acceptance criterion needs words.');
      if (d.accs.length >= MAX_ITEMS) throw new IntentRefused(`A ticket holds at most ${MAX_ITEMS} acceptance criteria.`);
      return { ...d, accs: [...d.accs, { id: `a${next()}`, text, by: 'person' }] };
    }
    case 'person-removed-acc':
      return { ...d, accs: d.accs.filter((_, i) => i !== e.index) };
    case 'person-set-priority':
      return { ...d, classification: { ...d.classification, ...(e.value ? { priority: { value: e.value, inferred: false } } : { priority: undefined }) } };
    case 'person-set-epic':
      return { ...d, ...matchWithout(d, 'epic'), classification: { ...d.classification, epic: e.epic ? { key: e.epic.key, ...(e.epic.summary ? { summary: e.epic.summary } : {}) } : undefined } };
    case 'person-set-labels':
      return { ...d, ...matchWithout(d, 'labels'), classification: { ...d.classification, labels: dedupe(e.labels) } };
    case 'person-set-team': {
      const { team: _was, ...rest } = d.classification;
      return { ...d, classification: e.team === undefined ? rest : { ...rest, team: e.team === null ? { none: true } : { id: String(e.team.id), name: String(e.team.name) } } };
    }
    case 'person-set-components':
      return { ...d, ...matchWithout(d, 'components'), classification: { ...d.classification, components: dedupe(e.components) } };
    case 'person-undid-match': {
      const m = d.autoMatch;
      if (!m) return d;
      const { autoMatch: _gone, ...rest } = d;
      return { ...rest, classification: { ...d.classification, epic: m.epic && d.classification.epic?.key === m.epic ? undefined : d.classification.epic, labels: d.classification.labels.filter((l) => !m.labels.includes(l)), components: d.classification.components.filter((c) => !m.components.includes(c)) } };
    }
    case 'person-set-type': {
      if (!isIssueType(e.issueType)) throw new IntentRefused('That is not a ticket type.');
      return { ...d, issueType: e.issueType };
    }
    case 'person-set-defect': {
      if (!isDefectField(e.field)) throw new IntentRefused('That is not a field of the Defect template.');
      return { ...d, defect: { ...d.defect, [e.field]: clean(e.text).trim() } };
    }
    case 'person-resolved-maybe': {
      if (!d.batch?.maybe) throw new IntentRefused(`${d.id} has no possible existing ticket to answer for.`);
      return { ...d, batch: { ...d.batch, maybe: { ...d.batch.maybe, choice: e.choice }, ...(e.choice === 'skip' ? { dropped: true } : {}) } };
    }
    case 'person-dropped-line': {
      if (!d.batch) throw new IntentRefused(`${d.id} is not a line of a batch.`);
      return { ...d, batch: { ...d.batch, dropped: e.dropped } };
    }
  }
}

/** The sections still being written once `section` came back (several run at the same time under Fill the gaps). */
function finished(d: TicketDraft, section: SectionId): TicketDraft['working'] {
  const left = workingOn(d).filter((s) => s !== section);
  return left.length ? { section: left[0]!, since: d.working!.since, ...(left.length > 1 ? { sections: left } : {}) } : undefined;
}

function applyModelEvent(d: TicketDraft, e: ModelEvent, next: () => number): TicketDraft {
  switch (e.type) {
    case 'model-suggested': {
      if (!isIntentSection(e.section)) throw new IntentRefused('A suggestion sits beside What or Why only.');
      // the suggestion NEVER lands in the field itself: it waits beside the person's own text
      return { ...d, suggestions: { ...d.suggestions, [e.section]: clean(e.text).trim() }, working: finished(d, e.section) };
    }
    case 'model-proposed-title': {
      const v = validateTitle(e.title);
      if (!v.ok) throw new IntentRefused(v.why);
      return { ...d, title: v.title, titleBy: 'proposed', working: finished(d, 'title') };
    }
    case 'model-proposed-edge-cases': {
      const mine = d.edgeCases.filter((x) => x.by === 'person');
      const items = e.items
        .map((x) => ({ text: clean(x.text).trim(), leaning: x.leaning }))
        .filter((x) => x.text)
        .slice(0, 12)
        .map((x) => ({ id: `e${next()}`, text: x.text, state: (e.mark && x.leaning ? x.leaning : 'open') as EdgeState, by: 'proposed' as const, ...(x.leaning ? { leaning: x.leaning } : {}), ...(e.mark && x.leaning ? { markedBy: 'agent' as const } : {}) }));
      return { ...d, edgeNone: false, edgeCases: [...mine, ...items].slice(0, MAX_ITEMS), working: finished(d, 'edgeCases') };
    }
    case 'model-proposed-accs': {
      const mine = d.accs.filter((x) => x.by === 'person');
      const items = e.items
        .map((t) => clean(t).trim())
        .filter(Boolean)
        .slice(0, 12)
        .map((text) => ({ id: `a${next()}`, text, by: 'proposed' as const }));
      return { ...d, accs: [...mine, ...items].slice(0, MAX_ITEMS), working: finished(d, 'accs') };
    }
    case 'model-proposed-priority': {
      // a priority the person chose is theirs: a proposal never replaces it
      if (d.classification.priority && !d.classification.priority.inferred) return { ...d, working: finished(d, 'classification') };
      return { ...d, classification: { ...d.classification, priority: { value: e.value, inferred: true, ...(e.reason ? { reason: clean(e.reason).slice(0, 300) } : {}) } }, working: finished(d, 'classification') };
    }
    case 'model-applied-match': {
      // only into EMPTY fields: a choice the person made is theirs
      const c = d.classification;
      const epic = !c.epic && e.epic ? { key: e.epic.key, ...(e.epic.summary ? { summary: e.epic.summary } : {}) } : undefined;
      const labels = c.labels.length === 0 ? dedupe(e.labels ?? []).slice(0, 1) : [];
      const components = c.components.length === 0 ? dedupe(e.components ?? []).slice(0, 1) : [];
      if (!epic && labels.length === 0 && components.length === 0) return d;
      return { ...d, classification: { ...c, ...(epic ? { epic } : {}), ...(labels.length ? { labels } : {}), ...(components.length ? { components } : {}) }, autoMatch: { ...(d.autoMatch?.epic ? { epic: d.autoMatch.epic } : {}), ...(epic ? { epic: epic.key } : {}), labels: [...(d.autoMatch?.labels ?? []), ...labels], components: [...(d.autoMatch?.components ?? []), ...components] } };
    }
    case 'model-working': {
      if (!e.section) return { ...d, working: undefined };
      // Fill the gaps writes several sections at the same time: each joins the ones in flight
      const now = workingOn(d);
      const sections = now.includes(e.section) ? now : [...now, e.section];
      return { ...d, working: { section: sections[0]!, since: d.working?.since ?? Date.now(), ...(sections.length > 1 ? { sections } : {}) } };
    }
    case 'model-note':
      return { ...d, note: e.note, working: e.section ? finished(d, e.section) : undefined };
    case 'model-research-applied': {
      const edges = d.edgeCases.map((x, i) => {
        const m = e.marks.find((k) => k.index === i && k.text.trim() === x.text.trim());
        // the person's own mark stands; research reconsiders an open one and every mark that was not a person's click
        if (!m || (x.state !== 'open' && !x.markedBy)) return x;
        return { ...x, state: m.state as EdgeState, markedBy: 'research' as const, ...(m.why ? { why: clip(m.why.trim()).slice(0, 300) } : { why: undefined }) };
      });
      const known = new Set(edges.map((x) => x.text.trim().toLowerCase()));
      const added = e.addEdges
        .map((x) => ({ ...x, text: clean(x.text).trim() }))
        .filter((x) => x.text && !known.has(x.text.toLowerCase()) && (known.add(x.text.toLowerCase()), true))
        .map((x) => ({ id: `e${next()}`, text: x.text, state: x.state as EdgeState, by: 'proposed' as const, leaning: x.state, markedBy: 'research' as const, ...(x.why ? { why: clip(x.why.trim()).slice(0, 300) } : {}) }));
      const accKnown = new Set(d.accs.map((a) => a.text.trim().toLowerCase()));
      const accs = e.addAccs
        .map((t) => clean(t).trim())
        .filter((t) => t && !accKnown.has(t.toLowerCase()) && (accKnown.add(t.toLowerCase()), true))
        .map((text) => ({ id: `a${next()}`, text, by: 'proposed' as const }));
      return { ...d, edgeNone: added.length ? false : d.edgeNone, edgeCases: [...edges, ...added].slice(0, MAX_ITEMS), accs: [...d.accs, ...accs].slice(0, MAX_ITEMS) };
    }
  }
}

/** The auto-applied part of a classification field is no longer the switch's once the person set that field themselves. */
function matchWithout(d: TicketDraft, field: 'epic' | 'labels' | 'components'): Pick<TicketDraft, 'autoMatch'> | Record<string, never> {
  if (!d.autoMatch) return {};
  const m = { ...d.autoMatch, ...(field === 'epic' ? { epic: undefined } : field === 'labels' ? { labels: [] } : { components: [] }) };
  const empty = !m.epic && m.labels.length === 0 && m.components.length === 0;
  return empty ? { autoMatch: undefined } : { autoMatch: { ...(m.epic ? { epic: m.epic } : {}), labels: m.labels, components: m.components } };
}

const dedupe = (list: readonly string[]): string[] => [...new Set(list.map((s) => String(s).trim()).filter(Boolean))];

function mixSource(d: TicketDraft, now: NonNullable<TicketDraft['intentSource']>): NonNullable<TicketDraft['intentSource']> {
  return d.intentSource && d.intentSource !== now ? 'mixed' : now;
}
