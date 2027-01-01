// The Create view's behaviour: the state the template view needs beside the draft (which picker is open, the "New ..." box, the last plain sentence) and what
// each click does. Free of `vscode`: every effect is a port. A click is ONE registry call (the same entries the chat tool and the command run), so the panel
// cannot drift from them; typing is autosaved straight into the store as the person's own words (`person-typed`), quietly (no redraw while they type).
//
// The one rule that decides where a consent comes from: a write to Jira (Create, a new epic, a new component) reaches the registry with the panel's yes for exactly
// the text the registry asks. Create's text is on the line under the header (title, project, backlog, classification; not a card of its own), and the
// click on "Create ticket" is the yes; a new epic or component asks in a modal first, because its button is small and what it writes is not on the card.

import { busyLine } from '../../ui/busy.js';
import { esc } from '../../cockpit/focus.js';
import { consentFor } from '../actions/registry.js';
import type { PoCall, PoParams, PoResult, PoTicketPort, ProjectLists } from '../actions/types.js';
import { DRAFT_NUMBER_RE } from '../tracker/creations.js';
import { renderCreate, intentCardIfTyped, templateBody, type CreateRun, type CreateViewState, type PickerId } from './render.js';
import { DEFECT_REQUIRED, gapsToFill, isDefectField, isIssueType, isSectionId, SECTION_LABEL, stepsOf, type DefectField, type PageId, type SectionId, type TicketDraft } from './model.js';

export interface CreateViewPorts {
  registry: { invoke(id: string, raw: unknown, call: PoCall): Promise<PoResult>; confirmationFor(id: string, raw: unknown): { ok: true; text: string; params: PoParams } | { ok: false; message: string } };
  tickets: Pick<PoTicketPort, 'get' | 'person' | 'editing' | 'startEdit'>;
  /** The project's lists: the cached ones now, or read them (a fresh read after `force`). */
  lists: { peek(project: string): ProjectLists | undefined; read(project: string, force?: boolean): Promise<ProjectLists> };
  /** Asks the person in plain words before a write (a modal in the editor). */
  confirm(text: string): Promise<boolean>;
  /** The page should be drawn again. */
  changed(): void;
  /** A draft was created as this key: show the ticket. */
  created(draftId: string, key: string): void;
  projectName?(project: string): string | undefined;
  /** finish: the Definition of Ready (as last read) and the live research of a draft. */
  readiness?(id: string): import('../cockpit/types.js').ReadinessView | undefined;
  research?(id: string): import('../cockpit/types.js').PoResearchPatch | undefined;
  /** Fill the gaps starts by itself once the person confirms What and Why (`jobs.po.fillGapsOnConfirm`). Absent: off. */
  autoFill?(): boolean;
}

const FIELDS_SAVED = ['what', 'why', 'title'] as const;

/** The clicks that run a while (a model call, or Jira): one at a time per draft. */
const RUNS: ReadonlySet<string> = new Set(['propose', 'fill', 'accept-all', 'create', 'create-without']);

const EDGE_OPS: ReadonlySet<string> = new Set(['edge-add', 'edge-mark', 'edge-none', 'edge-accept', 'edge-keep']);
const DETAIL_OPS: ReadonlySet<string> = new Set(['pick-open', 'adding', 'pick-priority', 'pick-epic', 'pick-team', 'pick-labels', 'pick-components', 'pick-remove', 'new-label', 'new-epic', 'new-component']);

/** The section a click of the template works in (it stays open: the person is in it). */
function sectionOfOp(op: string, arg: string | undefined): PageId | undefined {
  if (op === 'acc-add') return 'accs';
  if (op === 'step-add' || op === 'step-remove') return 'steps';
  if (op === 'pick-severity' || (op === 'pick-open' && arg === 'severity')) return 'severity';
  if (EDGE_OPS.has(op)) return 'edgeCases';
  if (DETAIL_OPS.has(op)) return 'classification';
  const head = op === 'remove' ? String(arg ?? '').split(':')[0] : op === 'propose' || op === 'accept' || op === 'dismiss' ? arg : undefined;
  return head && isSectionId(head) ? head : undefined;
}

export class CreateView {
  private open = new Map<string, PickerId | undefined>();
  private adding = new Map<string, 'epic' | 'label' | 'component' | undefined>();
  private busy: string | undefined;
  private message: string | undefined;
  private loading = new Set<string>();
  /** The drafts Fill the gaps is running for (the What's left panel's progress line; a second click waits for the first). */
  private filling = new Set<string>();
  /** Set while the person's typing is saved: the surface must not redraw for it (the sections would collapse under their hands). */
  quiet = false;
  /**
   * Per draft, the sections the person opened or closed (a click on its header, a jump to it, or
   * working in it). A redraw never changes them; a section not in here follows its completeness.
   */
  private sections = new Map<string, Partial<Record<PageId, boolean>>>();
  /**
   * Per draft, the action running now (its button spins; ONE at a time, so a
   * double click starts one call) and how the last one ended (a note in place until the next click).
   */
  private running = new Map<string, CreateRun>();
  private ended = new Map<string, NonNullable<CreateViewState['ended']>>();

  private keep(id: string, section: PageId, open: boolean): void {
    this.sections.set(id, { ...(this.sections.get(id) ?? {}), [section]: open });
  }

  constructor(private readonly p: CreateViewPorts) {}

  /** True when this key is a Create-template draft that is not created yet. */
  has(key: string): boolean {
    const d = DRAFT_NUMBER_RE.test(key) ? this.p.tickets.get(key) : undefined;
    return d !== undefined && d.status !== 'created';
  }

  html(id: string, backTo?: string): string {
    const st = this.state(id);
    return st ? renderCreate(backTo ? { ...st, backTo } : st) : '';
  }

  /** The template's sections alone, for a batch ticket followed on its own (its header and decision card are the batch's). */
  template(id: string): string | undefined {
    const st = this.state(id);
    return st ? `${st.busy ? busyLine(st.busy) : ''}${st.message ? `<p class="msg" role="status">${esc(st.message)}</p>` : ''}${intentCardIfTyped(st)}${templateBody(st)}` : undefined;
  }

  private state(id: string): CreateViewState | undefined {
    const d = this.p.tickets.get(id) as TicketDraft | undefined;
    if (!d) return undefined;
    const lists = this.p.lists.peek(d.project);
    if (!lists && !this.loading.has(d.project)) this.load(d.project);
    return {
      draft: d,
      ...(this.p.projectName?.(d.project) ? { projectName: this.p.projectName(d.project)! } : {}),
      ...(lists ? { lists } : {}),
      ...(this.loading.has(d.project) ? { listsLoading: true } : {}),
      ...(this.open.get(id) ? { open: this.open.get(id)! } : {}),
      ...(this.adding.get(id) ? { adding: this.adding.get(id)! } : {}),
      ...(this.busy ? { busy: this.busy } : {}),
      ...(this.message ? { message: this.message } : {}),
      ...(this.p.readiness?.(id) ? { readiness: this.p.readiness(id)! } : {}),
      ...(this.p.research?.(id) ? { research: this.p.research(id)! } : {}),
      ...(this.filling.has(id) ? { filling: true } : {}),
      ...(this.sections.get(id) ? { sections: { ...this.sections.get(id)! } } : {}),
      ...(this.running.get(id) ? { running: this.running.get(id)! } : {}),
      ...(this.ended.get(id) ? { ended: this.ended.get(id)! } : {}),
    };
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

  /** The person's typing, saved as it goes. Only What, Why and Title are kept this way; nothing else is typed into the draft by a keystroke. */
  autosave(id: string, field: string, text: string): void {
    // A Defect's text fields ("df-expected") are the reporter's words, saved the same way
    if (field.startsWith('df-') && isDefectField(field.slice(3)) && this.has(id)) {
      this.keep(id, field.slice(3) as DefectField, true);
      this.quiet = true;
      try {
        this.setDefect(id, field.slice(3) as DefectField, text);
      } catch {
        // a draft that is gone or created: nothing to save
      } finally {
        this.quiet = false;
      }
      return;
    }
    if (!(FIELDS_SAVED as readonly string[]).includes(field) || !this.has(id)) return;
    // the person is writing in it: it stays open when it becomes complete
    this.keep(id, field as SectionId, true);
    this.quiet = true;
    try {
      this.p.tickets.person(id, { type: 'person-typed', section: field, text });
    } catch {
      // a draft that is gone or created: nothing to save
    } finally {
      this.quiet = false;
    }
  }

  /**
   * A Defect field, the person's own words (as their typing of What is): the store's person event. A batch ticket's intent is its line: once the
   * fields Create needs are written, that is confirmed with the same act (as the batch's own answer does).
   */
  private setDefect(id: string, f: DefectField, text: string): void {
    this.p.tickets.person(id, { type: 'person-set-defect', field: f, text });
    const d = this.p.tickets.get(id) as TicketDraft | undefined;
    if (d?.batch && !d.intentConfirmed && DEFECT_REQUIRED.every((x) => (d.defect?.[x] ?? '').trim())) this.p.tickets.person(id, { type: 'person-confirmed-intent' });
  }

  /** The text boxes lost focus: draw again (a section the person wrote in stays open; What's left and the steps follow). */
  flush(): void {
    this.p.changed();
  }

  forget(id: string): void {
    this.open.delete(id);
    this.adding.delete(id);
    this.sections.delete(id);
  }

  private async run(id: string, action: string, params: PoParams, call: PoCall = { origin: 'panel' }): Promise<PoResult> {
    this.busy = undefined;
    const r = await this.p.registry.invoke(action, params, call);
    // A success is shown by the panel itself (the field changed); its sentence is for the chat. A refusal is said here, and so are the two that have nothing else to show.
    this.message = r.ok && action !== 'saveDraft' && action !== 'openInChat' ? undefined : r.message;
    this.p.changed();
    return r;
  }

  /** The panel's own yes for exactly the text the registry would ask. */
  private async consented(action: string, params: PoParams, ask: boolean): Promise<PoResult | undefined> {
    const asked = this.p.registry.confirmationFor(action, params);
    if (!asked.ok) return { ok: false, id: action, refusal: 'invalid', message: asked.message };
    if (ask && !(await this.p.confirm(asked.text))) {
      this.message = 'Nothing was written.';
      this.p.changed();
      return undefined;
    }
    return this.run(String(params.draftId), action, params, { origin: 'panel', consent: consentFor('panel-click', asked.text) });
  }

  /** One click of the template view. */
  async handle(id: string, op: string, arg: string | undefined, text: string | undefined): Promise<void> {
    if (!this.has(id)) return;
    const d = this.p.tickets.get(id) as TicketDraft;
    const base = { draftId: id };
    const inside = sectionOfOp(op, arg);
    if (inside) this.keep(id, inside, true);
    if (op !== 'sec') this.ended.delete(id);
    // one action at a time: a second click (or a double click) while one runs starts nothing
    if (RUNS.has(op) && this.running.has(id)) return;
    const go = (action: string, extra: PoParams = {}): Promise<PoResult> => this.run(id, action, { ...base, ...extra });
    switch (op) {
      case 'chat':
        await this.run(id, 'openInChat', { key: id });
        return;
      case 'save':
        await go('saveDraft');
        return;
      case 'discard': {
        // The person's yes first (the registry's own words); once discarded the view forgets the draft and the tracker drops its row.
        const r = await this.consented('discardDraft', base, true);
        if (r?.ok) {
          this.forget(id);
          this.message = r.message;
          this.p.changed();
        }
        return;
      }
      case 'sec': {
        // the page already shows it opened or closed (the person's click on a header, or a jump): kept, with no redraw
        const [section, on] = String(arg ?? '').split(':');
        if (section && (isSectionId(section) || isDefectField(section))) this.keep(id, section, on === '1');
        return;
      }
      case 'confirm':
        // the person's "this is what I mean": What and Why close on their words (written ones only; the registry says what is missing otherwise)
        if (d.what.trim() && (d.why.trim() || d.issueType === 'Defect')) for (const sec of ['what', 'why'] as const) this.keep(id, sec, false);
        {
          const r = await go('confirmWhatWhy');
          // The OK is the start of Fill the gaps, when the setting says so and there is something to fill
          const after = this.p.tickets.get(id) as TicketDraft | undefined;
          if (r.ok && this.p.autoFill?.() && after && gapsToFill(after).length) await this.handle(id, 'fill', undefined, undefined);
        }
        return;
      case 'propose': {
        if (!arg) return;
        this.message = undefined;
        const r = await this.track(id, { op: 'propose', ...(isSectionId(arg) ? { section: arg } : {}) }, () => go('proposeSection', { section: arg }));
        // the answer is in place: the section's note (a failure with Try again), not a line on top
        this.ended.set(id, { op: 'propose', ...(isSectionId(arg) ? { section: arg } : {}), ok: r.ok, text: r.ok ? '' : r.message });
        if (!r.ok) this.message = undefined;
        this.p.changed();
        return;
      }
      case 'fill': {
        // Fill the gaps: ONE registry call (the chat tool's too) proposes every empty section in turn; What's left says which one is being written
        if (this.filling.has(id)) return;
        this.filling.add(id);
        this.message = undefined;
        const total = gapsToFill(d).length;
        try {
          const r = await this.track(id, { op: 'fill', total }, () => go('proposeSection', { section: 'gaps' }));
          const left = gapsToFill(this.p.tickets.get(id) as TicketDraft).length;
          this.ended.set(id, { op: 'fill', ok: r.ok, text: r.ok ? `Filled ${total - left} of ${total}: check each, then keep it or change it.` : r.message });
          if (!r.ok) this.message = undefined;
        } finally {
          this.filling.delete(id);
          this.p.changed();
        }
        return;
      }
      case 'accept':
        if (arg === 'what' || arg === 'why') await go('acceptSuggestion', { section: arg });
        return;
      case 'accept-all': {
        // The person's one click for every suggestion on the page: What and Why take the suggested words (still to confirm), each suggested edge case its lean
        await this.track(id, { op: 'accept-all' }, async () => {
          for (const section of ['what', 'why'] as const) if (d.suggestions[section]) await go('acceptSuggestion', { section });
          await this.markLeans(id);
          return { ok: true } as PoResult;
        });
        this.p.changed();
        return;
      }
      case 'edge-accept':
        await this.markLeans(id);
        return;
      case 'edge-keep': {
        // the suggested edge cases nobody marked go; the person's own (and those already marked) stay. From the last, so the numbers hold.
        const gone = d.edgeCases.map((e, n) => (e.by === 'proposed' && e.state === 'open' ? n + 1 : 0)).filter((n) => n > 0);
        for (const n of gone.reverse()) await go('removeItem', { section: 'edgeCases', number: String(n) });
        return;
      }
      case 'dismiss':
        if (arg === 'what' || arg === 'why') {
          this.p.tickets.person(id, { type: 'person-dismissed-suggestion', section: arg });
          this.message = undefined;
          this.p.changed();
        }
        return;
      case 'edge-mark': {
        const [n, state] = String(arg).split(':');
        // the segment already selected: nothing changes
        if (d.edgeCases[Number(n) - 1]?.state === state) return;
        await go('markEdgeCase', { number: n ?? '', state: state ?? '' });
        return;
      }
      case 'edge-add':
        if (!(text ?? '').trim()) return this.say('Write the edge case first. Nothing was added.');
        await go('addItem', { section: 'edgeCases', text: text! });
        return;
      case 'edge-none':
        await go('markNoEdgeCases', { none: arg !== 'off' });
        return;
      case 'acc-add':
        if (!(text ?? '').trim()) return this.say('Write the acceptance criterion first. Nothing was added.');
        await go('addItem', { section: 'accs', text: text! });
        return;
      case 'remove': {
        const [section, n] = String(arg).split(':');
        await go('removeItem', { section: section ?? '', number: n ?? '' });
        return;
      }
      case 'pick-open': {
        const which = arg as PickerId;
        this.open.set(id, this.open.get(id) === which ? undefined : which);
        this.adding.set(id, undefined);
        this.p.changed();
        return;
      }
      case 'adding':
        this.adding.set(id, this.adding.get(id) === arg ? undefined : (arg as 'epic' | 'label' | 'component'));
        this.open.set(id, undefined);
        this.p.changed();
        return;
      case 'pick-severity':
        this.open.set(id, undefined);
        this.setDefect(id, 'severity', arg ?? '');
        this.p.changed();
        return;
      case 'step-add': {
        const step = (text ?? '').trim();
        if (!step) return this.say('Write the step first. Nothing was added.');
        this.setDefect(id, 'steps', [...stepsOf(d), step].join('\n'));
        this.p.changed();
        return;
      }
      case 'step-remove': {
        const n = Number(arg);
        const steps = stepsOf(d);
        if (!(n >= 1 && n <= steps.length)) return;
        this.setDefect(id, 'steps', steps.filter((_, i) => i !== n - 1).join('\n'));
        this.p.changed();
        return;
      }
      case 'set-type':
        // The person's choice of type for a draft on its own page; what is typed stays in the draft (Title is the Summary either way)
        if (!arg || !isIssueType(arg) || d.batch || (d.issueType ?? 'Story') === arg) return;
        this.p.tickets.person(id, { type: 'person-set-type', issueType: arg });
        this.p.changed();
        return;
      case 'pick-priority':
        this.open.set(id, undefined);
        await go('classify', { field: 'priority', ...(arg ? { values: [arg] } : {}) });
        return;
      case 'pick-epic':
        this.open.set(id, undefined);
        await go('classify', { field: 'epic', ...(arg ? { values: [arg] } : {}) });
        return;
      case 'pick-team': {
        // '' = back to the project's own team (nothing to ask: it is the draft's own field); a team or "none" is the registry's setTeam, the click its yes
        this.open.set(id, undefined);
        if (!arg) {
          this.p.tickets.person(id, { type: 'person-set-team', team: undefined });
          this.message = undefined;
          this.p.changed();
          return;
        }
        await this.consented('setTeam', { key: id, team: arg }, false);
        return;
      }
      case 'pick-labels':
      case 'pick-components': {
        const field = op === 'pick-labels' ? 'labels' : 'components';
        const now = field === 'labels' ? d.classification.labels : d.classification.components;
        const next = !arg ? [] : now.includes(arg) ? now.filter((x) => x !== arg) : [...now, arg];
        await go('classify', { field, values: next });
        return;
      }
      case 'pick-remove': {
        const [field, name] = String(arg).split(/:(.*)/s);
        const now = field === 'labels' ? d.classification.labels : d.classification.components;
        await go('classify', { field: field ?? '', values: now.filter((x) => x !== name) });
        return;
      }
      case 'new-label': {
        const name = (text ?? '').trim();
        if (!name) return this.say('Write the label first. Nothing was added.');
        this.adding.set(id, undefined);
        await go('classify', { field: 'labels', values: [...d.classification.labels, name] });
        return;
      }
      case 'new-epic':
      case 'new-component': {
        const name = (text ?? '').trim();
        if (!name) return this.say(`Write the name first. Nothing was created in Jira.`);
        this.adding.set(id, undefined);
        const r = await this.consented(op === 'new-epic' ? 'createEpic' : 'createComponent', { ...base, name }, true);
        if (r?.ok) this.load(d.project, true);
        return;
      }
      case 'create':
      case 'create-without': {
        this.message = undefined;
        // the header's Create ticket says "Creating…" and spins, and the Create step runs, until Jira answers
        const r = await this.track(id, { op: 'create' }, async () => (await this.consented('createDraft', op === 'create-without' && arg ? { ...base, without: arg } : base, false)) ?? ({ ok: false, message: 'Nothing was written.' } as PoResult));
        if (r?.ok) {
          const key = typeof r.data?.key === 'string' ? r.data.key : undefined;
          if (key) this.p.created(id, key);
        }
        this.p.changed();
        return;
      }
      default:
        return;
    }
  }

  /** Runs one action with its running state drawn (and cleared after, whatever happens). */
  private async track(id: string, run: CreateRun, go: () => Promise<PoResult>): Promise<PoResult> {
    this.running.set(id, run);
    this.p.changed();
    try {
      return await go();
    } finally {
      this.running.delete(id);
    }
  }

  /** Each edge case not marked yet that carries the agent's lean is marked that way: the person's click on Use this / Accept all. */
  private async markLeans(id: string): Promise<void> {
    const d = this.p.tickets.get(id) as TicketDraft | undefined;
    if (!d) return;
    for (const [n, e] of d.edgeCases.entries()) if (e.state === 'open' && e.leaning) await this.run(id, 'markEdgeCase', { draftId: id, number: String(n + 1), state: e.leaning });
  }

  private say(text: string): void {
    this.message = text;
    this.p.changed();
  }
}
