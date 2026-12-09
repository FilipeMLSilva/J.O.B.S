//

import type { TicketDraft } from '../viewers/handoff.js';
import type { CriteriaPlacement } from '../viewers/jira.js';
import type { ModelAsk } from '../viewers/modelAsk.js';
import { draftTicketWith, findCandidates, keysIn, type WorkFacts } from '../viewers/promote.js';
import type { TicketFinder } from '../viewers/ticketFinder.js';
import type { SuggestedTicket, TicketChoicePort, WorkRef } from './engine.js';

export interface PromotionTicketsDeps {
  finder: TicketFinder;
  ask: ModelAsk | undefined;
  handoff: { createTicket(projectKey: string, draft: TicketDraft, opts?: { byPerson?: boolean }): Promise<{ status: 'created'; key: string; criteria?: CriteriaPlacement } | { status: string; message: string }> };
  /** `jobs.jira.projectKey`. */
  projectKey: () => string | undefined;
  /** The work's commit subjects and changed files against its default branch (read-only git); its diff, and the person's messages in its chat. */
  facts(work: WorkRef): Promise<{ subjects: string[]; files: string[]; diff?: string; intent?: string[] }>;
  trace?: (line: string) => void;
}

/** At most this many suggestions are offered. */
export const MAX_SUGGESTIONS = 10;

export class PromotionTickets implements TicketChoicePort {
  constructor(private readonly deps: PromotionTicketsDeps) {}

  private async factsOf(work: WorkRef): Promise<WorkFacts> {
    const { subjects, files, diff, intent } = await this.deps.facts(work);
    return { repo: work.repo, branch: work.branch, base: work.base, subjects, files, ...(diff ? { diff } : {}), ...(intent?.length ? { intent } : {}) };
  }

  async suggest(work: WorkRef): Promise<SuggestedTicket[]> {
    const facts = await this.factsOf(work);
    // The title the person gave the work says what it is about as well as any commit does.
    const { list } = await findCandidates(this.deps.finder, this.deps.projectKey, { ...facts, subjects: [work.title, ...facts.subjects] });
    this.deps.trace?.(`[jobs-adhoc] suggestions for ${work.branch}: ${list.length ? list.map((c) => c.key).join(', ') : 'none'}`);
    return list.slice(0, MAX_SUGGESTIONS).map((c) => ({ key: c.key, title: c.title, status: c.status, reason: c.reason }));
  }

  async create(work: WorkRef): Promise<{ key: string; title: string; criteria?: CriteriaPlacement } | { error: string }> {
    const facts = await this.factsOf(work);
    const project = this.deps.projectKey()?.trim() || keysIn(`${work.branch} ${facts.subjects.join(' ')}`)[0]?.split('-')[0];
    if (!project) return { error: 'Set jobs.jira.projectKey so J.O.B.S knows which Jira project the new ticket belongs to. No ticket was created.' };
    const drafted = await draftTicketWith(this.deps.ask, { ...facts, title: work.title });
    if (drafted.kind !== 'draft') return { error: `The ticket could not be drafted, so none was created: ${drafted.message}` };
    const draft: TicketDraft = { ...drafted.draft, title: work.title.trim() || drafted.draft.title, ...(work.repo ? { repo: work.repo } : {}) };
    const made = await this.deps.handoff.createTicket(project, draft, { byPerson: true });
    if (made.status !== 'created' || !('key' in made)) return { error: 'message' in made ? made.message : 'The ticket was not created.' };
    this.deps.trace?.(`[jobs-adhoc] created ${made.key} in ${project} for ${work.branch}`);
    const criteria = 'criteria' in made ? made.criteria : undefined;
    return { key: made.key, title: draft.title, ...(criteria ? { criteria } : {}) };
  }
}
