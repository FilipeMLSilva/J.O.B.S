// The Batch service: what the registry's batch actions and the Batch view talk to (`PoBatchPort`). A batch is a record (book.ts) plus its tickets, which are
// drafts of the S2 store with a `batch` field: one store, one numbering ("Ticket #n" is one sequence), one writer (po/actions/jiraWriter.ts). `vscode`-free; Jira is
// only read (the "maybe existing" search), and no model is touched except in `standardise`, one call per ticket and section, each with only that ticket's text.

import type { PoBatchPort, BatchInfo } from '../actions/types.js';
import { creatingTitle, type DraftNumbers } from '../tracker/creations.js';
import type { CreationBook } from '../tracker/creations.js';
import type { ProjectLists } from '../actions/types.js';
import { batchGaps, DEFECT_FIELDS, DEFECT_REQUIRED, isDefectField, isIssueType, sanitizeTitle, validateTitle, type BatchGap, type IssueType, type TicketDraft, typeChosen } from '../create/model.js';
import { proposeSection, type PoModelPort } from '../create/propose.js';
import type { TicketDraftStore } from '../create/store.js';
import type { DecisionInput } from '../../queue/states.js';
import { BatchBook, type BatchRecord, type BatchShared } from './book.js';
import { findPossible, type MaybeDeps } from './maybe.js';
import { splitSource, BATCH_CAP } from './split.js';

/** A question that applies to several tickets: asked ONCE, with the tickets it applies to (the "applies to N items" checkbox list). */
export interface GapGroup {
  /** `type`, `why`, `title`, `maybe`, or a Defect field. */
  id: string;
  label: string;
  question: string;
  required: boolean;
  /** The tickets it applies to, in order. */
  ids: string[];
}

export interface BatchCounts {
  lines: number;
  ready: number;
  gap: number;
  duplicate: number;
  dropped: number;
  created: number;
  refused: number;
}

export interface BatchViewData {
  record: BatchRecord;
  items: TicketDraft[];
  counts: BatchCounts;
  groups: GapGroup[];
  /** 0 Source, 1 Split, 2 Standardise, 3 Gaps, 4 Review & create. */
  stage: number;
  open: boolean;
  /** How many model calls Standardise would make now. */
  calls: number;
}

export const BATCH_STEPS = ['Source', 'Split', 'Standardise', 'Gaps', 'Review & create'] as const;
/** The sections Standardise proposes per ticket: the title always; the criteria only for a Story whose What and Why the person confirmed. */
export const STANDARDISE_SECTIONS = ['title', 'accs'] as const;

export interface BatchServiceDeps {
  store: TicketDraftStore;
  book: BatchBook;
  numbers: Pick<DraftNumbers, 'next'>;
  creations: Pick<CreationBook, 'start' | 'update'>;
  projects: () => string[];
  lists: (project: string) => Promise<ProjectLists>;
  model: () => PoModelPort | undefined;
  /** finish: what research found on a ticket of the batch. */
  research?: (id: string) => string | undefined;
  /** Read-only Jira, for the "maybe existing" hint. Absent: no hint is searched (a hint the person typed is still kept). */
  jira?: MaybeDeps['jira'];
  /** The decisions the chat answers (the type for all, the grouped gaps). */
  decisions?: { open(d: DecisionInput): void; resolve(id: string): boolean };
  now?: () => number;
}

const isOpenItem = (d: TicketDraft): boolean => d.status !== 'created' && !d.batch?.dropped && !d.batch?.mergedInto;

export class BatchService implements PoBatchPort {
  constructor(private readonly d: BatchServiceDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  projects(): string[] {
    return this.d.projects();
  }

  /** What a pasted list would become, before anything is drafted: the count, the repeats, and a refusal in words past the cap. */
  plan(text: string): { ok: boolean; message: string; lines?: number; merged?: number } {
    const r = splitSource(text);
    if (!r.ok) return { ok: false, message: r.message };
    const merged = r.lines.length - r.unique;
    return { ok: true, lines: r.lines.length, merged, message: `${r.lines.length} line${r.lines.length === 1 ? '' : 's'} (the most a batch holds is ${BATCH_CAP})${merged ? `, ${merged} repeat${merged === 1 ? '' : 's'} merged into the first line` : ''}.` };
  }

  async start(a: { text: string; project?: string; label?: string; from?: string }): Promise<{ ok: boolean; message: string; batchId?: string }> {
    const r = splitSource(a.text);
    if (!r.ok) return { ok: false, message: r.message };
    const project = (a.project ?? this.d.projects()[0] ?? '').toUpperCase();
    if (!project) return { ok: false, message: 'No project is configured (jobs.po.projects), so there is no project to write the tickets in. Nothing was drafted.' };
    const label = (a.label ?? '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Pasted list';
    const from = (a.from ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const rec = this.d.creations.start('batch', 'Creating - Batch', project, r.lines.length);
    const batchId = rec.number;
    this.d.creations.update(batchId, { title: creatingTitle(batchId) });
    this.d.book.add({ id: batchId, project, label, ...(from ? { from } : {}), source: a.text, lineCount: r.lines.length });
    const ids: string[] = [];
    for (const l of r.lines) {
      const id = this.d.numbers.next('ticket');
      ids.push(id);
      const title = sanitizeTitle(l.text);
      this.d.store.addBatchTicket(id, project, { id: batchId, line: l.text, order: l.order, ...(l.mergedInto !== undefined ? { mergedInto: ids[l.mergedInto]! } : {}) }, 'Story', title);
    }
    // the read-only "maybe existing" search, one per line that is not a repeat; a failure finds nothing
    for (const l of r.lines) {
      if (l.mergedInto !== undefined) continue;
      const found = this.d.jira ? await findPossible({ jira: this.d.jira }, project, l.text, l.maybe) : l.maybe ? { key: l.maybe, summary: '' } : undefined;
      if (found) this.d.store.setBatch(ids[l.order]!, { maybe: { key: found.key, ...(found.summary ? { summary: found.summary } : {}) } });
    }
    this.sync(batchId);
    return { ok: true, batchId, message: `${batchId} is started in ${project}: ${r.lines.length} ticket${r.lines.length === 1 ? '' : 's'} (${ids[0]} to ${ids[ids.length - 1]}) are drafts on this machine; nothing is in Jira. Next: the type for all.` };
  }

  get(batchId: string): BatchViewData | undefined {
    const record = this.d.book.get(batchId);
    if (!record) return undefined;
    const items = this.d.store.itemsOf(batchId);
    const counts: BatchCounts = { lines: items.length, ready: 0, gap: 0, duplicate: 0, dropped: 0, created: 0, refused: 0 };
    for (const t of items) {
      if (t.status === 'created') counts.created += 1;
      else if (t.batch?.dropped) counts.dropped += 1;
      else if (t.batch?.mergedInto) counts.duplicate += 1;
      else if (t.refused) counts.refused += 1;
      else if (batchGaps(t).some((g) => g.required) || !typeChosen(t, record.issueType)) counts.gap += 1;
      else counts.ready += 1;
    }
    const groups = this.groupsOf(record, items);
    const open = items.some((t) => isOpenItem(t));
    // Standardise is optional (a ticket can be created without it), so the bar goes from the type to the questions to Review & create
    const stage = groups.some((g) => g.id === 'type') ? 1 : groups.some((g) => g.required) ? 3 : 4;
    return { record, items, counts, groups, stage, open, calls: this.callsFor(items) };
  }

  /** The batch a ticket belongs to, or undefined for a ticket on its own. */
  batchOfTicket(id: string): string | undefined {
    return this.d.store.get(id)?.batch?.id;
  }

  info(batchId: string): BatchInfo | undefined {
    const v = this.get(batchId);
    return v ? { id: batchId, project: v.record.project, label: v.record.label, lines: v.counts.lines, ready: v.counts.ready, gap: v.counts.gap, created: v.counts.created, open: v.open, ...(v.record.issueType ? { issueType: v.record.issueType } : {}) } : undefined;
  }

  /** The questions that apply to several tickets, each asked once. The type comes first, asked once for the whole batch. */
  private groupsOf(record: BatchRecord, items: readonly TicketDraft[]): GapGroup[] {
    const open = items.filter(isOpenItem);
    const out: GapGroup[] = [];
    // The type is asked for the tickets whose type nobody chose yet (a ticket typed in its row is not asked again)
    const untyped = open.filter((t) => !typeChosen(t, record.issueType));
    if (untyped.length) out.push({ id: 'type', label: 'Type', question: `What type are these ${untyped.length} tickets?`, required: true, ids: untyped.map((t) => t.id) });
    const by = new Map<string, GapGroup>();
    for (const t of open) {
      for (const g of batchGaps(t)) {
        const cur = by.get(g.id);
        if (cur) cur.ids.push(t.id);
        else by.set(g.id, { id: g.id, label: g.label, question: g.id === 'maybe' ? g.question : this.questionFor(g, open.filter((x) => x.issueType === t.issueType).length), required: g.required, ids: [t.id] });
      }
    }
    const order = ['maybe', 'title', 'why', ...DEFECT_FIELDS];
    out.push(...[...by.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)));
    return out;
  }

  private questionFor(g: BatchGap, n: number): string {
    return g.id === 'why' ? 'Why are these needed? One answer for the tickets you tick; the ones it does not fit stay open.' : g.id === 'title' ? g.question : `${g.label}? One answer for the ${n > 1 ? 'tickets you tick' : 'ticket'}${g.required ? '' : ' (optional)'}.`;
  }

  private callsFor(items: readonly TicketDraft[]): number {
    let n = 0;
    for (const t of items) {
      if (!isOpenItem(t)) continue;
      n += 1; // the title
      if ((t.issueType ?? 'Story') === 'Story') n += 1; // the criteria, when What and Why are confirmed by then
    }
    return n;
  }

  /** How many model calls Standardise will make, said before it starts. */
  standardisePlan(batchId: string): { calls: number; tickets: number; message: string } {
    const v = this.get(batchId);
    if (!v) return { calls: 0, tickets: 0, message: `There is no batch ${batchId}.` };
    const tickets = v.items.filter(isOpenItem).length;
    return { calls: v.calls, tickets, message: `Standardise will make up to ${v.calls} model call${v.calls === 1 ? '' : 's'} for ${tickets} ticket${tickets === 1 ? '' : 's'}: one call per ticket and section, each seeing only that ticket's own text. Nothing is written to Jira.` };
  }

  // ---- the person's answers --------------------------------------------------------------------------------------------------------

  /** The type for all (or for the tickets named). The person's act. */
  setType(batchId: string, type: string, ids?: readonly string[]): { ok: boolean; message: string } {
    if (!isIssueType(type)) return { ok: false, message: `"${type}" is not a ticket type (Story, Defect or Task).` };
    const v = this.get(batchId);
    if (!v) return { ok: false, message: `There is no batch ${batchId}.` };
    const targets = (ids?.length ? v.items.filter((t) => ids.includes(t.id)) : v.items).filter((t) => t.status !== 'created');
    for (const t of targets) {
      this.d.store.applyPerson(t.id, { type: 'person-set-type', issueType: type });
      if (t.batch) this.d.store.setBatch(t.id, { typed: true });
    }
    // the answer covers the whole batch when no ticket was named, or every open ticket was: then the type is no longer a question
    const open = v.items.filter(isOpenItem).map((t) => t.id);
    if (!ids?.length || open.every((id) => ids.includes(id))) this.d.book.patch(batchId, { issueType: type });
    this.sync(batchId);
    return { ok: true, message: `${targets.length} ticket${targets.length === 1 ? '' : 's'} of ${batchId} ${targets.length === 1 ? 'is' : 'are'} now ${type}.` };
  }

  /** One answer for several tickets (a Why, a Defect field, a title, or a "maybe" choice). Hardline 1: the words are the person's, and What/Why take them only here. */
  answer(batchId: string, gapId: string, text: string, ids: readonly string[], origin: 'panel' | 'chat' = 'panel'): { ok: boolean; message: string } {
    const v = this.get(batchId);
    if (!v) return { ok: false, message: `There is no batch ${batchId}.` };
    if (gapId === 'type') return this.setType(batchId, text.trim(), ids.length === v.items.filter(isOpenItem).length ? undefined : ids);
    const stray = ids.filter((id) => !v.items.some((t) => t.id === id && isOpenItem(t)));
    if (stray.length) return { ok: false, message: `${stray.join(', ')} ${stray.length === 1 ? 'is' : 'are'} not an open ticket of ${batchId}.` };
    if (ids.length === 0) return { ok: false, message: 'Tick at least one ticket the answer applies to.' };
    const words = text.trim();
    if (!words) return { ok: false, message: 'An answer needs words. Nothing was changed.' };
    const done: string[] = [];
    for (const id of ids) {
      const t = this.d.store.get(id)!;
      if (gapId === 'why') {
        this.d.store.applyPerson(id, { type: 'person-typed', section: 'why', text: words });
        this.d.store.applyPerson(id, { type: 'person-confirmed-intent' });
      } else if (gapId === 'title') {
        const ok = validateTitle(words);
        if (!ok.ok) return { ok: false, message: ok.why };
        this.d.store.applyPerson(id, { type: 'person-typed', section: 'title', text: ok.title });
      } else if (gapId === 'maybe') {
        if (words !== 'new' && words !== 'skip') return { ok: false, message: 'Answer new (create it anyway) or skip (it already exists, leave this line out).' };
        this.d.store.applyPerson(id, { type: 'person-resolved-maybe', choice: words });
      } else if (isDefectField(gapId)) {
        this.d.store.applyPerson(id, { type: 'person-set-defect', field: gapId, text: words });
        const after = this.d.store.get(id)!;
        // a Defect's intent is its What (the line); once the person has answered what it needs, that is confirmed with the same act
        if (!after.intentConfirmed && DEFECT_REQUIRED.every((f) => (after.defect?.[f] ?? '').trim())) this.d.store.applyPerson(id, { type: 'person-confirmed-intent' });
      } else {
        return { ok: false, message: `"${gapId}" is not a question of this batch.` };
      }
      if (origin === 'chat') this.d.store.setBatch(id, { fromChat: [...new Set([...(t.batch?.fromChat ?? []), gapId])] });
      done.push(id);
    }
    this.sync(batchId);
    return { ok: true, message: `Answered ${gapId} for ${done.length} ticket${done.length === 1 ? '' : 's'} of ${batchId}: ${done.join(', ')}.` };
  }

  /** Epic, Labels or Components for the whole batch, set once. A ticket's own choice (in its expanded row) overrides it. */
  setShared(batchId: string, field: 'epic' | 'labels' | 'components', values: readonly string[], epicSummary?: string): { ok: boolean; message: string } {
    const b = this.d.book.get(batchId);
    if (!b) return { ok: false, message: `There is no batch ${batchId}.` };
    const shared: BatchShared = { ...b.shared };
    if (field === 'epic') {
      const key = (values[0] ?? '').trim();
      if (key) shared.epic = { key, ...(epicSummary ? { summary: epicSummary } : {}) };
      else delete shared.epic;
    } else shared[field] = [...new Set(values.map((s) => String(s).trim()).filter(Boolean))];
    this.d.book.patch(batchId, { shared });
    this.sync(batchId);
    return { ok: true, message: `${field === 'epic' ? 'Epic' : field === 'labels' ? 'Labels' : 'Components'} of ${batchId} set for every ticket.` };
  }

  /** The person drops a line (it is not created) or takes it back. */
  drop(draftId: string, dropped: boolean): { ok: boolean; message: string } {
    const t = this.d.store.get(draftId);
    if (!t?.batch) return { ok: false, message: `${draftId} is not a ticket of a batch.` };
    this.d.store.applyPerson(draftId, { type: 'person-dropped-line', dropped });
    this.sync(t.batch.id);
    return { ok: true, message: dropped ? `${draftId} is dropped: it will not be created.` : `${draftId} is back in the batch.` };
  }

  /** The person discards the batch: its local drafts are deleted, nothing in Jira is touched. */
  discard(batchId: string): { ok: boolean; message: string; removed?: number } {
    const b = this.d.book.get(batchId);
    if (!b) return { ok: false, message: `There is no batch ${batchId}.` };
    const removed = this.d.store.discardBatch(batchId);
    this.d.book.patch(batchId, { state: 'discarded' });
    this.d.creations.update(batchId, { status: 'abandoned' });
    this.resolveDecisions(batchId, []);
    return { ok: true, removed, message: `${batchId} is discarded: ${removed} local draft${removed === 1 ? '' : 's'} deleted. Nothing was in Jira, so nothing changed there.` };
  }

  // ---- Standardise: one agent per ticket ---------------------------------------------------------------------------------------

  /**
   * Proposes the title (and, for a Story whose intent is confirmed, the criteria) of each open ticket, ONE model call per ticket and section, each with only that
   * ticket's text (`proposeSection` builds its prompt from that one draft). A proposal never writes What or Why (the writer has no door for it). Stops when the model
   * says a cap was reached; says how many calls it made.
   */
  async standardise(batchId: string): Promise<{ ok: boolean; message: string; calls: number }> {
    const v = this.get(batchId);
    if (!v) return { ok: false, message: `There is no batch ${batchId}.`, calls: 0 };
    let calls = 0;
    let stopped: string | undefined;
    const notes: string[] = [];
    outer: for (const t of v.items) {
      if (!isOpenItem(t)) continue;
      const sections = (t.issueType ?? 'Story') === 'Story' ? STANDARDISE_SECTIONS : (['title'] as const);
      for (const s of sections) {
        const cur = this.d.store.get(t.id)!;
        if (s === 'accs' && !(cur.intentConfirmed && cur.what.trim() && cur.why.trim())) continue; // no criteria before the person confirmed What and Why
        if (s === 'title' && cur.title.trim() && cur.titleBy === 'person') continue; // the person's own title stays
        calls += 1;
        const r = await proposeSection({ writer: this.d.store, model: this.d.model(), lists: this.d.lists, ...(this.d.research ? { research: this.d.research } : {}) }, t.id, s);
        if (!r.ok) {
          notes.push(`${t.id} ${s}: ${r.message}`);
          if (/budget|credit|quota|cap\b|stopped|no model/i.test(r.message)) {
            stopped = r.message;
            break outer;
          }
        }
      }
    }
    this.d.book.patch(batchId, { standardised: true, modelCalls: v.record.modelCalls + calls });
    this.sync(batchId);
    return { ok: !stopped, calls, message: `Standardise made ${calls} model call${calls === 1 ? '' : 's'} for ${batchId}${stopped ? `, then stopped: ${stopped}` : ''}.${notes.length ? ` ${notes.slice(0, 3).join(' ')}` : ''}` };
  }

  /** The store changed a ticket: when it is a line of a batch, the batch's record follows (its count, its status, closed when no draft is left). */
  onTicketChange(d: TicketDraft): void {
    if (d.batch) this.sync(d.batch.id);
  }

  // ---- state kept in step ----------------------------------------------------------------------------------------------------------

  /** After every change: the tracker's record of the batch (its count and status, closed when no draft is left) and the decisions the chat answers. */
  sync(batchId: string): void {
    const v = this.get(batchId);
    if (!v) return;
    const left = v.items.some((t) => isOpenItem(t));
    if (!left && v.record.state === 'open') {
      this.d.book.patch(batchId, { state: 'closed' });
      this.d.creations.update(batchId, { status: 'created', count: v.counts.lines });
    } else if (left) {
      this.d.creations.update(batchId, { status: v.counts.created > 0 || v.record.standardised ? 'drafting' : 'chat', count: v.counts.lines, gapsOpen: v.groups.length });
    }
    if (v.record.state === 'open') this.resolveDecisions(batchId, v.groups);
  }

  private resolveDecisions(batchId: string, groups: readonly GapGroup[]): void {
    const dec = this.d.decisions;
    if (!dec) return;
    const want = new Set(groups.map((g) => `po-grouped-gap:${batchId}:${g.id}`));
    for (const g of ['type', 'why', 'title', 'maybe', ...DEFECT_FIELDS]) if (!want.has(`po-grouped-gap:${batchId}:${g}`)) dec.resolve(`po-grouped-gap:${batchId}:${g}`);
    for (const g of groups) {
      dec.open({
        id: `po-grouped-gap:${batchId}:${g.id}`,
        key: batchId,
        text: `${g.question} (applies to ${g.ids.length} item${g.ids.length === 1 ? '' : 's'})`,
        kind: 'po-grouped-gap',
        at: this.now(),
        options: g.id === 'type' ? [{ id: 'Story', label: 'Story' }, { id: 'Defect', label: 'Defect' }, { id: 'Task', label: 'Task' }] : g.id === 'maybe' ? [{ id: 'new', label: 'New ticket' }, { id: 'skip', label: 'Leave it out' }] : [],
        multi: false,
        appliesTo: g.ids,
      });
    }
  }

  /** Where a batch stands, as plain sentences for the chat (the `focus` tool). The person's words are quoted, never invented. */
  summary(batchId: string): string | undefined {
    const v = this.get(batchId);
    if (!v) return undefined;
    const c = v.counts;
    const gaps = v.groups.map((g) => `${g.label} (${g.ids.length})`).join(', ');
    return [
      `${batchId} is a batch in ${v.record.project}: ${c.lines} lines, ${c.ready} ready, ${c.gap} with a gap, ${c.duplicate} repeats merged, ${c.dropped} dropped, ${c.created} created. The tickets are local drafts until the person creates them.`,
      v.record.issueType ? `Type for all: ${v.record.issueType}.` : 'The type is not chosen yet: ask the person once, for all.',
      gaps ? `Open questions, each asked once for the tickets it applies to: ${gaps}. Answer with jobs_poAnswerGap (the person's own words, the tickets ticked).` : 'No question is open.',
      v.open ? '' : 'No draft is left: the batch is closed.',
    ]
      .filter(Boolean)
      .join(' ');
  }
}

export type { IssueType };
