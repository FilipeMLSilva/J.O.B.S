// S2: the Create service: what the registry's Create actions and the cockpit's template view talk to (`PoTicketPort`). It owns the pairing of the draft
// store with the creation book (a draft is a "Ticket #n" whose tracker row follows every change), the project lists and the model proposals. `vscode`-free.

import type { CreationBook } from '../tracker/creations.js';
import type { CreationRecord } from '../tracker/types.js';
import type { EditSeed, PoTicketPort, ProjectLists } from '../actions/types.js';
import { gapsToFill, intentReady, openSections, readyToCreate, requiredOpen, SECTION_LABEL, teamAsk, teamLine, type EdgeState, type TicketDraft } from './model.js';

const EDGE_STATES: ReadonlySet<string> = new Set<EdgeState>(['open', 'settled', 'inconclusive']);
import { proposeGaps, proposeSection, workText, type AdhocWork, type PoModelPort, type ProposeDeps } from './propose.js';
import { type PersonEvent, type TicketDraftStore } from './store.js';

/** What the tracker's record of a draft says now: its title, what it waits on, and the status that decides the group (Needs you or Running). */
export function creationPatch(d: TicketDraft): Pick<CreationRecord, 'title' | 'status' | 'gapsOpen' | 'refusedReason' | 'createdKey'> {
  const title = d.title.trim() || d.what.trim().replace(/\s+/g, ' ').slice(0, 70) || 'New ticket';
  if (d.status === 'created') return { title, status: 'created', ...(d.createdKey ? { createdKey: d.createdKey } : {}), gapsOpen: 0 };
  if (d.status === 'creating') return { title, status: 'drafting', gapsOpen: 0 };
  if (d.working) return { title, status: 'drafting', gapsOpen: 0 };
  if (d.refused) return { title, status: 'refused', refusedReason: d.refused, gapsOpen: 0 };
  if (readyToCreate(d)) return { title, status: 'review', gapsOpen: 0 };
  // waiting on the person: the Decide pill, with how many of the template's parts are still open (the same count the store's `gaps` lists and the Board's pill uses)
  return { title, status: 'gaps', gapsOpen: Math.max(1, requiredOpen(d).length + (intentReady(d) ? 0 : 1)) }; // Only what Create waits for
}

/** Where a draft stands, as plain sentences for the chat: what the person wrote, what waits beside it, what is left. The chat reads it; it is not pushed anywhere. */
export function draftSummary(d: TicketDraft, lists?: ProjectLists): string {
  // The team it will be created with, or the question Create asks
  const team = teamLine(d, lists);
  const ask = teamAsk(d, lists);
  if (d.status === 'created') return `${d.id} is created as ${d.createdKey ?? 'a ticket'}.`;
  const say = (label: string, t: string): string => (t.trim() ? `${label}: "${t.trim().replace(/\s+/g, ' ').slice(0, 300)}".` : `${label}: not written yet.`);
  const open = openSections(d).map((s) => SECTION_LABEL[s]);
  return [
    `${d.id} is a draft in ${d.project}, not in Jira.`,
    say('What', d.what),
    say('Why', d.why),
    intentReady(d) ? 'The person confirmed What and Why.' : d.what.trim() && d.why.trim() ? 'The person has not confirmed What and Why yet: other sections wait for that.' : 'Ask the person for What and Why in their own words, one question at a time.',
    d.suggestions.what || d.suggestions.why ? `A suggestion waits beside the person's text for ${[d.suggestions.what ? 'What' : '', d.suggestions.why ? 'Why' : ''].filter(Boolean).join(' and ')}: only the person accepts it.` : '',
    d.title ? `Title: "${d.title}".` : '',
    d.edgeCases.length ? `Edge cases: ${d.edgeCases.map((e, n) => `${n + 1}. ${e.text} (${e.state === 'open' ? 'not marked' : e.state})`).join(' ')}` : '',
    d.accs.length ? `${d.accs.length} acceptance criteri${d.accs.length === 1 ? 'on' : 'a'} written.` : '',
    d.classification.priority ? `Priority ${d.classification.priority.value}${d.classification.priority.inferred ? ' (inferred)' : ''}.` : '',
    team ? `Team: ${team}.` : d.classification.team ? 'No team (the person said so).' : '',
    ask ? `${ask} Ask the person, then set it with jobs_poSetTeam.` : '',
    d.refused ? `Jira refused the last Create: ${d.refused}` : '',
    // The chat may fill every empty section at once; for a draft started from ad-hoc work the suggestions draw on that work
    d.adhoc ? `It was started from the ad-hoc work "${d.adhoc.title ?? d.adhoc.id}": suggestions draw on its chat, commits and diff.` : '',
    gapsToFill(d).length ? `Empty sections the agent can suggest now: ${gapsToFill(d).map((s) => SECTION_LABEL[s]).join(', ')} (jobs_poProposeSection with section gaps suggests them all).` : '',
    open.length ? `Still to do: ${open.join(', ')}.` : readyToCreate(d) ? 'Everything is complete: the person can create it (jobs_poCreateDraft asks them first).' : '',
  ]
    .filter(Boolean)
    .join(' ');
}

export interface TicketServiceDeps {
  store: TicketDraftStore;
  creations: Pick<CreationBook, 'start' | 'update'>;
  projects: () => string[];
  lists: (project: string) => Promise<ProjectLists>;
  /** The project's lists as last read (the team the summary says), without reading. */
  peekLists?: (project: string) => ProjectLists | undefined;
  model: () => PoModelPort | undefined;
  /** S5 finish: what research found on a draft (Propose then reads it, not What and Why alone). */
  research?: (id: string) => string | undefined;
  /** The ad-hoc work of this window: which item a name or id means, and what was done in it (its chat's messages, commits, files, diff). */
  adhoc?: {
    find(hint: string): { id: string; title?: string } | undefined;
    context(id: string): Promise<AdhocWork | undefined>;
  };
}

/** How long the read of an ad-hoc work's context is reused (one Fill the gaps asks for it once per section). */
const WORK_TTL_MS = 60_000;

export class TicketService implements PoTicketPort {
  private readonly works = new Map<string, { at: number; text: Promise<string | undefined> }>();

  constructor(private readonly d: TicketServiceDeps) {}

  projects(): string[] {
    return this.d.projects();
  }

  start(project?: string, from?: { updates?: string; updatesBase?: string; adhoc?: string }): TicketDraft {
    const p = (project ?? this.d.projects()[0] ?? '').toUpperCase();
    if (!p) throw new Error('No project is configured (jobs.po.projects).');
    // A draft started from ad-hoc work records it (found before the number is taken, so an unknown one starts nothing)
    const adhoc = from?.adhoc ? this.d.adhoc?.find(from.adhoc) : undefined;
    if (from?.adhoc && !adhoc) throw new Error(`No ad-hoc work "${from.adhoc}" is known in this window, so no draft was started. Name it as the cockpit shows it, or leave it out.`);
    const rec = this.d.creations.start('ticket', 'New ticket', p);
    if (adhoc) return this.d.store.addFromAdhoc(rec.number, p, adhoc);
    return this.d.store.add(rec.number, p, from?.updates ? { updates: from.updates, ...(from.updatesBase !== undefined ? { updatesBase: from.updatesBase } : {}) } : undefined);
  }

  editing(key: string): TicketDraft | undefined {
    const k = key.toUpperCase();
    return this.d.store.all().find((d) => d.updates?.toUpperCase() === k && d.status !== 'created');
  }

  /**
   * The ticket's words go in as the
   * person's (they are the ticket's own, not a model's), unconfirmed: the person confirms What and Why again, and Create UPDATES the ticket.
   */
  startEdit(key: string, seed: EditSeed): TicketDraft {
    const had = this.editing(key);
    if (had) return had;
    const d = this.start(seed.project, { updates: key.toUpperCase(), updatesBase: seed.base });
    const put = (e: Parameters<TicketDraftStore['applyPerson']>[1]): void => void this.d.store.applyPerson(d.id, e);
    if (seed.title.trim()) put({ type: 'person-typed', section: 'title', text: seed.title.trim() });
    if (seed.what.trim()) put({ type: 'person-typed', section: 'what', text: seed.what.trim() });
    if (seed.why.trim()) put({ type: 'person-typed', section: 'why', text: seed.why.trim() });
    for (const e of seed.edge) if (e.text.trim()) put({ type: 'person-added-edge', text: e.text.trim(), ...(EDGE_STATES.has(e.state) ? { state: e.state as EdgeState } : {}) });
    for (const a of seed.accs) if (a.trim()) put({ type: 'person-added-acc', text: a.trim() });
    if (seed.priority) put({ type: 'person-set-priority', value: seed.priority });
    if (seed.labels?.length) put({ type: 'person-set-labels', labels: seed.labels });
    if (seed.components?.length) put({ type: 'person-set-components', components: seed.components });
    return this.d.store.get(d.id) ?? d;
  }

  /** A draft filled from an ITSM ticket (Create story), in `project`. Local only: nothing is in Jira until the person creates it. */
  startFromItsm(project: string, seed: { itsm: string; title: string; what: string; why: string }): TicketDraft {
    const p = project.toUpperCase();
    if (!this.d.projects().includes(p)) throw new Error(`${p} is not one of the configured projects (jobs.po.projects).`);
    const rec = this.d.creations.start('ticket', seed.title.trim().slice(0, 70) || `Story from ${seed.itsm}`, p);
    return this.d.store.addFromItsm(rec.number, p, seed);
  }

  /** The follow-ups a Dev run hands over, as local drafts in the source ticket's project (else the first configured one). Each once: one already handed over is reused. */
  handoverFromDev(source: string, items: readonly { title: string; what: string; why: string }[]): { id: string; title: string; reused: boolean }[] {
    const own = source.split('-')[0]!.toUpperCase();
    const project = this.d.projects().includes(own) ? own : this.d.projects()[0]?.toUpperCase();
    if (!project) throw new Error('No PO project is configured (jobs.po.projects), so nothing was handed over.');
    return items.map((it) => {
      const had = this.d.store.byDev(source, it.title);
      if (had) return { id: had.id, title: had.title, reused: true };
      const rec = this.d.creations.start('ticket', it.title.trim().slice(0, 70) || `Follow-up of ${source}`, project);
      const d = this.d.store.addFromDev(rec.number, project, { source, ...it });
      return { id: d.id, title: d.title, reused: false };
    });
  }

  /** The draft made from an ITSM ticket, when there is one. */
  byItsm(number: string): TicketDraft | undefined {
    return this.d.store.byItsm(number);
  }

  get(id: string): TicketDraft | undefined {
    return this.d.store.get(id);
  }

  person(id: string, event: unknown): TicketDraft {
    return this.d.store.applyPerson(id, event as PersonEvent);
  }

  private proposeDeps(): ProposeDeps {
    return { writer: this.d.store, model: this.d.model(), lists: this.d.lists, ...(this.d.research ? { research: this.d.research } : {}), work: (id) => this.work(id) };
  }

  /** What was done in the ad-hoc work the draft was started from, read once a minute at most; undefined for any other draft. */
  private work(id: string): Promise<string | undefined> {
    const adhoc = this.d.store.get(id)?.adhoc;
    if (!adhoc || !this.d.adhoc) return Promise.resolve(undefined);
    const now = Date.now();
    const had = this.works.get(adhoc.id);
    if (had && now - had.at < WORK_TTL_MS) return had.text;
    const text = this.d.adhoc
      .context(adhoc.id)
      .then((w) => workText(w))
      .catch(() => undefined);
    this.works.set(adhoc.id, { at: now, text });
    return text;
  }

  async propose(id: string, section: string): Promise<{ ok: boolean; message: string }> {
    return proposeSection(this.proposeDeps(), id, section);
  }

  /** Fill the gaps: every empty section proposed in turn (What and Why only as suggestions). */
  async proposeGaps(id: string): Promise<{ ok: boolean; message: string }> {
    return proposeGaps(this.proposeDeps(), id);
  }

  lists(project: string): Promise<ProjectLists> {
    return this.d.lists(project);
  }

  summary(id: string): string | undefined {
    const d = this.d.store.get(id);
    return d ? draftSummary(d, this.d.peekLists?.(d.project)) : undefined;
  }

  /** The person discards a ticket draft: deleted here, its tracker row marked abandoned. Nothing in Jira is touched. */
  discard(id: string): { ok: boolean; message: string } {
    const d = this.d.store.get(id);
    if (!d) return { ok: false, message: `There is no draft ${id}.` };
    if (d.status === 'created') return { ok: false, message: `${id} is already created${d.createdKey ? ` as ${d.createdKey}` : ''}: it is a Jira ticket, not a draft. Close it from its Jira card.` };
    if (d.batch) return { ok: false, message: `${id} is a ticket of ${d.batch.id}: drop it from the batch, or discard the whole batch.` };
    if (!this.d.store.discard(id)) return { ok: false, message: `${id} is being created in Jira right now, so it was not discarded.` };
    this.d.creations.update(id, { status: 'abandoned' });
    return { ok: true, message: `${id} is discarded: the draft is deleted on this machine. Nothing was in Jira, so nothing changed there.` };
  }
}
