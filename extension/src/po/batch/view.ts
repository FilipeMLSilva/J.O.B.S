// The Batch view's behaviour: the state the view needs beside the batch (the ticked tickets, which picker is open, the last plain sentence) and what each click does.
// Free of `vscode`: every effect is a port. A click is ONE registry call (the same entries the chat tools and the commands run), so the panel cannot drift from them. A write to
// Jira (Create selected / all / this one) reaches the registry with the panel's yes for exactly the text the registry asks, which names the count and the tickets; typing is saved
// when the box loses focus, through the person's door.

import { consentFor } from '../actions/registry.js';
import type { PoCall, PoParams, PoResult, ProjectLists } from '../actions/types.js';
import type { FilledFromChat } from '../cockpit/types.js';
import type { PickerId } from '../create/render.js';
import { DRAFT_NUMBER_RE } from '../tracker/creations.js';
import { isDefectField, typeChosen } from '../create/model.js';
import { renderBatch, renderBatchTicket, rowState } from './render.js';
import type { BatchViewData } from './service.js';

export interface BatchViewPorts {
  registry: { invoke(id: string, raw: unknown, call: PoCall): Promise<PoResult>; confirmationFor(id: string, raw: unknown): { ok: true; text: string; params: PoParams } | { ok: false; message: string } };
  batches: { get(id: string): BatchViewData | undefined; batchOfTicket(id: string): string | undefined };
  lists: { peek(project: string): ProjectLists | undefined; read(project: string, force?: boolean): Promise<ProjectLists> };
  /** Asks the person in plain words before something the click alone does not cover (a modal in the editor). */
  confirm(text: string): Promise<boolean>;
  /** The page should be drawn again. */
  changed(): void;
  /** Tickets were created in Jira: the tracker should be read again. */
  created(batchId: string, keys: string[]): void;
  /** Show another item of the tracker (the whole batch, from a followed ticket). */
  open(key: string): void;
  projectName?(project: string): string | undefined;
  /** The Create view's template sections for a ticket (S4 M0b item 4). */
  template?(ticketId: string): string | undefined;
}

export const BATCH_ID_RE = /^Batch #\d+$/;

export class BatchView {
  private selected = new Map<string, Set<string>>();
  private open = new Map<string, PickerId | undefined>();
  private adding = new Map<string, 'label' | undefined>();
  private rowOpen = new Map<string, string | undefined>();
  private rowAdding = new Map<string, string | undefined>();
  private busy: string | undefined;
  private message: string | undefined;
  private loading = new Set<string>();
  /** Per batch, the row the person opened (one at a time), the question they picked in What's left, and what runs now. */
  private expanded = new Map<string, string | undefined>();
  private asking = new Map<string, string | undefined>();
  private running = new Map<string, 'create' | 'standardise'>();

  constructor(private readonly p: BatchViewPorts) {}

  /** The batch this key is (a "Batch #3"), or the batch a "Ticket #14" belongs to; undefined for anything else. */
  batchOf(key: string): string | undefined {
    if (BATCH_ID_RE.test(key)) return this.p.batches.get(key) ? key : undefined;
    return DRAFT_NUMBER_RE.test(key) ? this.p.batches.batchOfTicket(key) : undefined;
  }

  /** The ticket whose row is open on this batch's page (its template's clicks are the Create view's, for that ticket); undefined for anything else. */
  expandedOf(key: string): string | undefined {
    if (!BATCH_ID_RE.test(key)) return undefined;
    const id = this.expanded.get(key);
    const t = id ? this.p.batches.get(key)?.items.find((x) => x.id === id) : undefined;
    return t && t.status !== 'created' && !t.batch?.dropped && !t.batch?.mergedInto ? t.id : undefined;
  }

  has(key: string): boolean {
    const b = this.batchOf(key);
    return b !== undefined && this.p.batches.get(b)?.record.state !== 'discarded';
  }

  html(key: string, filled?: FilledFromChat, backTo?: string): string {
    const batchId = this.batchOf(key);
    const data = batchId ? this.p.batches.get(batchId) : undefined;
    if (!batchId || !data) return '';
    const project = data.record.project;
    const lists = this.p.lists.peek(project);
    if (!lists && !this.loading.has(project)) this.load(project);
    const state = {
      data,
      ...(backTo ? { backTo } : {}),
      ...(this.p.projectName?.(project) ? { projectName: this.p.projectName(project)! } : {}),
      ...(lists ? { lists } : {}),
      ...(this.loading.has(project) ? { listsLoading: true } : {}),
      selected: this.pickable(batchId, data),
      ...(this.open.get(batchId) ? { open: this.open.get(batchId)! } : {}),
      ...(this.adding.get(batchId) ? { adding: this.adding.get(batchId)! } : {}),
      ...(this.rowOpen.get(batchId) ? { rowOpen: this.rowOpen.get(batchId)! } : {}),
      ...(this.rowAdding.get(batchId) ? { rowAdding: this.rowAdding.get(batchId)! } : {}),
      ...(this.busy ? { busy: this.busy } : {}),
      ...(this.message ? { message: this.message } : {}),
      ...(filled ? { filled } : {}),
      ...(this.asking.get(batchId) ? { asking: this.asking.get(batchId)! } : {}),
      ...(this.running.get(batchId) ? { running: this.running.get(batchId)! } : {}),
    };
    if (BATCH_ID_RE.test(key)) {
      const row = this.expandedOf(batchId);
      const template = row ? this.p.template?.(row) : undefined;
      return renderBatch({ ...state, ...(row ? { expanded: row } : {}), ...(template ? { template } : {}) });
    }
    const template = this.p.template?.(key);
    return renderBatchTicket({ ...state, ticket: key, ...(template ? { template } : {}) });
  }

  /** The ticks that still mean something: a ticket created, dropped or no longer creatable drops out. */
  private pickable(batchId: string, data: BatchViewData): ReadonlySet<string> {
    const ok = new Set(data.items.filter((t) => rowState(t, typeChosen(t, data.record.issueType)).pickable).map((t) => t.id));
    const now = new Set([...(this.selected.get(batchId) ?? [])].filter((id) => ok.has(id)));
    this.selected.set(batchId, now);
    return now;
  }

  private load(project: string, force = false): void {
    this.loading.add(project);
    void this.p.lists
      .read(project, force)
      .catch(() => undefined)
      .finally(() => {
        this.loading.delete(project);
        this.p.changed();
      });
  }

  private say(text: string): void {
    this.message = text;
    this.p.changed();
  }

  private async run(action: string, params: PoParams, call: PoCall = { origin: 'panel' }): Promise<PoResult> {
    this.busy = undefined;
    const r = await this.p.registry.invoke(action, params, call);
    // A success shows itself in the panel (the row changed); its sentence is for the chat. A refusal is said here.
    // (the result of a Create is drawn by the panel itself: Created / Refused / Still drafts)
    this.message = r.ok && !['openInChat'].includes(action) ? undefined : r.message;
    this.p.changed();
    return r;
  }

  /** The panel's own yes for exactly the text the registry would ask: the click on a button that says what it will do. */
  private async consented(action: string, params: PoParams, ask = false): Promise<PoResult | undefined> {
    const asked = this.p.registry.confirmationFor(action, params);
    if (!asked.ok) return { ok: false, id: action, refusal: 'invalid', message: asked.message };
    if (ask && !(await this.p.confirm(asked.text))) {
      this.say('Nothing was changed.');
      return undefined;
    }
    return this.run(action, params, { origin: 'panel', consent: consentFor('panel-click', asked.text) });
  }

  /** The tickets that were created by this call, for the tracker. */
  private async createCall(batchId: string, action: 'createBatch' | 'createDraft', params: PoParams): Promise<void> {
    // one run at a time per batch: a second click (or a double click) while one runs starts nothing
    if (this.running.has(batchId)) return;
    this.busy = action === 'createDraft' ? 'Creating the ticket in Jira.' : 'Creating the tickets in Jira, one at a time.';
    this.message = undefined;
    this.running.set(batchId, 'create');
    this.p.changed();
    let r: PoResult | undefined;
    try {
      r = await this.consented(action, params);
    } finally {
      // However it ends (done, refused, declined, thrown), nothing spins any more
      this.running.delete(batchId);
      this.busy = undefined;
    }
    if (r?.ok) {
      const created = Array.isArray(r.data?.created) ? (r.data!.created as { key: string }[]).map((c) => c.key) : [];
      if (created.length) this.p.created(batchId, created);
      this.selected.set(batchId, new Set());
    }
    this.p.changed();
  }

  /** One click of the batch view. `ids` are the tickets the page found ticked in a question's list. */
  async handle(key: string, op: string, arg: string | undefined, text: string | undefined, ids: readonly string[] = []): Promise<void> {
    const batchId = this.batchOf(key);
    if (!batchId) return;
    const data = this.p.batches.get(batchId);
    if (!data) return;
    const base = { batchId };
    switch (op) {
      case 'whole':
        this.p.open(batchId);
        return;
      case 'chat':
        await this.run('openInChat', { key: DRAFT_NUMBER_RE.test(key) ? key : batchId });
        return;
      case 'chat-one':
        if (arg) await this.run('openInChat', { key: arg });
        return;
      case 'discard':
        await this.consented('discardBatch', base, true);
        return;
      case 'type':
        if (arg) await this.run('setBatchType', { ...base, type: arg, ...(ids.length ? { ids: [...ids] } : {}) }, { origin: 'panel' });
        return;
      case 'row-type': {
        const [id, type] = String(arg).split(':');
        if (id && type) await this.run('setBatchType', { ...base, type, ids: [id] });
        return;
      }
      case 'answer':
        if (!arg) return;
        if (!(text ?? '').trim()) return this.say('Write your answer first. Nothing was changed.');
        if (ids.length === 0) return this.say('Tick at least one ticket the answer applies to.');
        await this.run('answerGap', { draftId: batchId, gapId: arg, answer: 'typed', text: text!, items: [...ids] });
        return;
      case 'maybe':
        if (arg !== 'new' && arg !== 'skip') return;
        if (ids.length === 0) return this.say('Tick at least one ticket the answer applies to.');
        await this.run('answerGap', { draftId: batchId, gapId: 'maybe', answer: 'typed', text: arg, items: [...ids] });
        return;
      case 'maybe-one': {
        const [id, choice] = String(arg).split(':');
        if (id && (choice === 'new' || choice === 'skip')) await this.run('answerGap', { draftId: batchId, gapId: 'maybe', answer: 'typed', text: choice, items: [id] });
        return;
      }
      case 'tick': {
        if (!arg) return;
        const set = new Set(this.selected.get(batchId) ?? []);
        if (set.has(arg)) set.delete(arg);
        else set.add(arg);
        this.selected.set(batchId, set);
        this.p.changed();
        return;
      }
      case 'tick-all': {
        const ready = data.items.filter((t) => rowState(t, typeChosen(t, data.record.issueType)).pickable && !t.refused).map((t) => t.id);
        const cur = this.selected.get(batchId) ?? new Set();
        this.selected.set(batchId, ready.every((id) => cur.has(id)) ? new Set() : new Set(ready));
        this.p.changed();
        return;
      }
      case 'create-selected': {
        const picked = [...(this.selected.get(batchId) ?? [])];
        if (picked.length === 0) return this.say('Tick the tickets to create now. Nothing was written.');
        await this.createCall(batchId, 'createBatch', { ...base, itemIds: picked });
        return;
      }
      case 'create-all':
        await this.createCall(batchId, 'createBatch', base);
        return;
      case 'create-one':
        if (arg) await this.createCall(batchId, 'createDraft', { draftId: arg });
        return;
      case 'create-one-without': {
        // "<draft id>:<field>": the person's click to leave out the field Jira's refusal named
        const at = String(arg ?? '').indexOf(':');
        const id = at > 0 ? String(arg).slice(0, at) : '';
        const without = at > 0 ? String(arg).slice(at + 1) : '';
        if (id && without) await this.createCall(batchId, 'createDraft', { draftId: id, without });
        return;
      }
      case 'standardise': {
        if (this.running.has(batchId)) return;
        this.message = undefined;
        this.running.set(batchId, 'standardise');
        this.p.changed();
        try {
          await this.run('standardiseBatch', base);
        } finally {
          this.running.delete(batchId);
          this.p.changed();
        }
        return;
      }
      case 'save':
        // drafts are saved on every change; this only says so (the single page's Save draft)
        this.say(`${batchId} is saved on this machine: ${data.items.filter((t) => t.status !== 'created').length} drafts. Nothing is in Jira.`);
        return;
      case 'row':
        // The person opens or closes a ticket's row; one is open at a time, kept across redraws
        if (!arg) return;
        this.expanded.set(batchId, this.expanded.get(batchId) === arg ? undefined : arg);
        this.rowOpen.set(batchId, undefined);
        this.p.changed();
        return;
      case 'ask':
        this.asking.set(batchId, arg);
        this.p.changed();
        return;
      case 'drop':
      case 'restore':
        if (arg) await this.run('dropTicket', { draftId: arg, dropped: op === 'drop' });
        return;
      case 'field': {
        // typing is saved when the box loses focus: "Ticket #14:why"
        const at = String(arg).lastIndexOf(':');
        const id = String(arg).slice(0, at);
        const f = String(arg).slice(at + 1);
        const t = data.items.find((x) => x.id === id);
        if (!t || t.status === 'created') return;
        const value = (text ?? '').trim();
        if (f === 'title') {
          if (value === t.title) return;
          if (!value) return;
          return void (await this.run('answerGap', { draftId: batchId, gapId: 'title', answer: 'typed', text: value, items: [id] }));
        }
        if (f === 'why' || isDefectField(f)) {
          const cur = f === 'why' ? t.why : (t.defect?.[f] ?? '');
          if (!value || value === cur.trim()) return;
          return void (await this.run('answerGap', { draftId: batchId, gapId: f, answer: 'typed', text: value, items: [id] }));
        }
        return;
      }
      case 'row-pick-open':
        this.rowOpen.set(batchId, this.rowOpen.get(batchId) === arg ? undefined : arg);
        this.rowAdding.set(batchId, undefined);
        this.p.changed();
        return;
      case 'row-adding':
        this.rowAdding.set(batchId, this.rowAdding.get(batchId) === arg ? undefined : arg);
        this.rowOpen.set(batchId, undefined);
        this.p.changed();
        return;
      case 'row-pick-epic': {
        const at = String(arg ?? '').indexOf(':');
        const tid = at > 0 ? String(arg).slice(0, at) : '';
        const epic = at > 0 ? String(arg).slice(at + 1) : '';
        if (!tid) return;
        this.rowOpen.set(batchId, undefined);
        await this.run('classify', { draftId: tid, field: 'epic', ...(epic ? { values: [epic] } : {}) });
        return;
      }
      case 'row-pick-labels':
      case 'row-pick-components':
      case 'row-pick-remove':
      case 'row-new-label': {
        const parts = String(arg ?? '');
        const at = parts.indexOf(':');
        const tid = at > 0 ? parts.slice(0, at) : parts;
        const rest = at > 0 ? parts.slice(at + 1) : '';
        const t = data.items.find((x) => x.id === tid);
        if (!t) return;
        let field: 'labels' | 'components';
        let name: string;
        if (op === 'row-pick-remove') {
          const cut = rest.indexOf(':');
          field = rest.slice(0, cut) === 'components' ? 'components' : 'labels';
          name = rest.slice(cut + 1);
        } else if (op === 'row-new-label') {
          field = 'labels';
          name = (text ?? '').trim();
          if (!name) return this.say('Write the label first. Nothing was added.');
          this.rowAdding.set(batchId, undefined);
        } else {
          field = op === 'row-pick-labels' ? 'labels' : 'components';
          name = rest;
        }
        const now = t.classification[field];
        const values = op === 'row-pick-remove' ? now.filter((x) => x !== name) : op === 'row-new-label' ? [...now, name] : !name ? [] : now.includes(name) ? now.filter((x) => x !== name) : [...now, name];
        await this.run('classify', { draftId: tid, field, values });
        return;
      }
      case 'pick-open': {
        const which = arg as PickerId;
        this.open.set(batchId, this.open.get(batchId) === which ? undefined : which);
        this.adding.set(batchId, undefined);
        this.p.changed();
        return;
      }
      case 'adding':
        this.adding.set(batchId, this.adding.get(batchId) === 'label' ? undefined : 'label');
        this.open.set(batchId, undefined);
        this.p.changed();
        return;
      case 'pick-epic': {
        this.open.set(batchId, undefined);
        const summary = arg ? this.p.lists.peek(data.record.project)?.epics.find((e) => e.key === arg)?.summary : undefined;
        await this.run('batchShared', { ...base, field: 'epic', ...(arg ? { values: [arg] } : {}), ...(summary ? { epicSummary: summary } : {}) });
        return;
      }
      case 'pick-labels':
      case 'pick-components': {
        const field = op === 'pick-labels' ? 'labels' : 'components';
        const now = data.record.shared[field];
        await this.run('batchShared', { ...base, field, values: !arg ? [] : now.includes(arg) ? now.filter((x) => x !== arg) : [...now, arg] });
        return;
      }
      case 'pick-remove': {
        const [field, name] = String(arg).split(/:(.*)/s);
        if (field !== 'labels' && field !== 'components') return;
        await this.run('batchShared', { ...base, field, values: data.record.shared[field].filter((x) => x !== name) });
        return;
      }
      case 'new-label': {
        const name = (text ?? '').trim();
        if (!name) return this.say('Write the label first. Nothing was added.');
        this.adding.set(batchId, undefined);
        await this.run('batchShared', { ...base, field: 'labels', values: [...data.record.shared.labels, name] });
        return;
      }
      default:
        return;
    }
  }

  /** The batch changed under the view (a chat answer): the ticks keep only what still can be created. */
  forget(batchId: string): void {
    this.selected.delete(batchId);
    this.open.delete(batchId);
    this.adding.delete(batchId);
    this.rowOpen.delete(batchId);
    this.rowAdding.delete(batchId);
    this.asking.delete(batchId);
  }
}
