// The Ticket Viewer's Jira writes, and the one read that decides them (the ticket's transitions). Every write method takes the
// `Approved` the approval port gave (a compile-time proof), and goes through J.O.B.S's own Jira client, which puts the "Written by
// J.O.B.S - run <id>" marker (wiki format) on every text it sends. The marker rides on the transition's comment (an assignment is a
// field change with no text to carry one). Nothing here decides whether to ask: that is the port.

import type { JiraPort } from '../jira/types.js';
import { AcceptanceFieldResolver } from '../live/acceptanceField.js';
import type { Approved } from './approvals.js';

export type { JiraTransition } from '../jira/types.js';
import type { JiraTransition } from '../jira/types.js';

import { createIssue, type CriteriaPlacement } from '../jira/createIssue.js';
import { jiraWrites } from '../jira/writeFunnel.js';
export { criteriaSection, withCriteriaSection, type CriteriaPlacement } from '../jira/createIssue.js';

export interface TicketInput {
  projectKey: string;
  summary: string;
  description: string;
  /** Written to the site's Acceptance Criteria field when it has a text one, else as the description's "Acceptance Criteria" section. */
  criteria?: readonly string[];
  onPlaced?: (where: CriteriaPlacement) => void;
}

export interface ViewerJira {
  /** The transitions Jira offers this ticket right now (a read). */
  transitions(key: string): Promise<JiraTransition[]>;
  assign(approved: Approved, key: string, user: string, runId: string): Promise<void>;
  transition(approved: Approved, key: string, transition: JiraTransition, runId: string): Promise<void>;
  /** The PO hand-off's one write: a new ticket. Resolves to its key when the connector says it. */
  create(approved: Approved, input: TicketInput, runId: string): Promise<string | undefined>;
}

/** The backlog refine's two writes (a comment listing the questions, the refined story text). Same rule as `ViewerJira`: an `Approved` of the right kind, the provenance marker on it. */
export interface BacklogJira {
  comment(approved: Approved, key: string, text: string, runId: string): Promise<void>;
  updateDescription(approved: Approved, key: string, text: string, runId: string): Promise<void>;
  /** Takes a label off (the Refine by Devs tag, once the technical refinement is posted), under the same yes as the comment. */
  removeLabel?(approved: Approved, key: string, label: string, runId: string): Promise<void>;
}

export class PortViewerJira implements ViewerJira, BacklogJira {
  private readonly acceptance: AcceptanceFieldResolver;

  /** `acceptanceField`: `jobs.jira.acceptanceCriteriaField` (an id or a name; empty: the field named "Acceptance Criteria", looked up). */
  constructor(
    private readonly jira: JiraPort,
    acceptanceField: () => string | undefined = () => undefined,
  ) {
    this.acceptance = new AcceptanceFieldResolver(jira, acceptanceField);
  }

  transitions(key: string): Promise<JiraTransition[]> {
    return this.jira.transitions(key);
  }

  private async write<T>(approved: Approved, kinds: readonly string[], call: () => Promise<T>): Promise<T> {
    if (!kinds.includes(approved.kind)) throw new Error(`refused: a '${approved.kind}' approval cannot make this Jira write`);
    return call();
  }

  assign(approved: Approved, key: string, user: string, runId: string): Promise<void> {
    return this.write(approved, ['jira-assign-start'], () => jiraWrites(this.jira).assign(key, user, { runId }));
  }

  transition(approved: Approved, key: string, transition: JiraTransition, runId: string): Promise<void> {
    return this.write(approved, ['jira-assign-start'], async () => {
      await jiraWrites(this.jira).transition(key, { id: transition.id }, { runId });
    });
  }

  create(approved: Approved, input: TicketInput, runId: string): Promise<string | undefined> {
    return this.write(approved, ['po-handoff-create'], async () => {
      const made = await createIssue(
        { jira: this.jira, acceptance: this.acceptance },
        { projectKey: input.projectKey, summary: input.summary, description: input.description, issueType: 'Story', ...(input.criteria ? { criteria: input.criteria } : {}), ...(input.onPlaced ? { onPlaced: input.onPlaced } : {}) },
        runId,
      );
      return made.key;
    });
  }

  comment(approved: Approved, key: string, text: string, runId: string): Promise<void> {
    return this.write(approved, ['backlog-comment'], () => jiraWrites(this.jira).comment(key, text, { runId }));
  }

  updateDescription(approved: Approved, key: string, text: string, runId: string): Promise<void> {
    return this.write(approved, ['backlog-text'], () => jiraWrites(this.jira).editIssue(key, { description: text }, { runId }));
  }

  removeLabel(approved: Approved, key: string, label: string, runId: string): Promise<void> {
    return this.write(approved, ['backlog-comment'], async () => {
      const w = jiraWrites(this.jira);
      if (!w.updateFields) throw new Error('this Jira connection cannot change labels');
      await w.updateFields(key, { update: { labels: [{ remove: label }] } }, { runId });
    });
  }
}
