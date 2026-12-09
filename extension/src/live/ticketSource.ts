// Production TicketSource: reads one Jira issue through J.O.B.S's own Jira client (jira/client.ts, REST v2 with the
// personal access token). The extension owns that connection; Rust never sees the tracker. Read-only: this file has no
// Jira write.

import { acceptanceSection, withAcceptance, type AcceptanceFieldResolver } from './acceptanceField.js';
import { assertRepo } from './allowList.js';
import { qualifyRepo } from '../githubHost.js';
import type { JiraReadPort } from '../jira/types.js';
import { readIssue } from './issueShape.js';
import type { CommandRunner, RepoResolver, TicketDto, TicketSourcePort } from './ports.js';

/** Jira-style issue key, e.g. `ABC-123` (placeholder shape only). */
export const TICKET_KEY_RE = /^[A-Z][A-Z0-9_]*-\d+$/;

interface RawIssue {
  key?: unknown;
}

/** A custom field's value: top level on Data Center, under `fields` on Cloud. */
function readCustomField(issue: object, id: string): unknown {
  const flat = issue as Record<string, unknown>;
  const nested = (flat.fields && typeof flat.fields === 'object' ? flat.fields : {}) as Record<string, unknown>;
  return flat[id] ?? nested[id];
}

export class JiraTicketSource implements TicketSourcePort {
  constructor(
    private readonly jira: JiraReadPort,
    private readonly repos: RepoResolver,
    private readonly acceptance?: AcceptanceFieldResolver,
  ) {}

  async getTicket(ticketKey: string): Promise<TicketDto> {
    if (!TICKET_KEY_RE.test(ticketKey)) {
      throw new Error(`'${ticketKey}' is not a ticket key like ABC-123`);
    }
    const { fields, ids: acceptanceIds } = this.acceptance ? await this.acceptance.fieldsFor('summary', 'description', 'labels', 'issuetype') : { fields: ['summary', 'description', 'labels', 'issuetype'], ids: [] as string[] };
    const issue = (await this.jira.issue(ticketKey, fields)) as RawIssue | null;
    if (!issue || typeof issue !== 'object') {
      throw new Error(`the tracker returned nothing for ${ticketKey}`);
    }
    if (typeof issue.key === 'string' && issue.key !== ticketKey) {
      throw new Error(`the tracker answered for ${issue.key}, not ${ticketKey}`);
    }
    const { summary: title, description: body, labels, type } = readIssue(issue);
    // The first candidate field that holds criteria (an empty legacy field or a proxy placeholder is passed over).
    const acceptanceValue = acceptanceIds.map((id) => readCustomField(issue, id)).find((v) => acceptanceSection(v) !== '');
    const description = acceptanceValue !== undefined ? withAcceptance(body, acceptanceValue) : body;
    if (title.length === 0) {
      throw new Error(`ticket ${ticketKey} has no summary`);
    }
    // Labels travel as their own field: the Rust sensitive-ticket scan treats
    // a curated label as its strongest signal (jobs-guard sensitive_ticket).
    const repo = assertRepo(await this.repos.resolveRepo());
    return { id: ticketKey, title, description, repo, labels, ...(type ? { type } : {}) };
  }
}

/** `gh repo view` in the workspace folder, unless a repo was configured. */
export class GhRepoResolver implements RepoResolver {
  constructor(
    private readonly runner: CommandRunner,
    /** The workspace folder `gh repo view` runs in. A function is read at each call (stage L: a changed workspace folder needs no reload). */
    private readonly cwd: string | undefined | (() => string | undefined),
    /** `jobs.repo`. A function is read at each call, so a change in settings is used by the next call without a reload (stage L). */
    private readonly configured?: string | (() => string | undefined),
    /** The host a bare `owner/name` belongs to (the Enterprise host); without it a bare name means github.com. */
    private readonly defaultHost?: { resolve(): Promise<string | undefined> },
  ) {}

  async resolveRepo(): Promise<string> {
    const host = await this.defaultHost?.resolve();
    const configured = typeof this.configured === 'function' ? this.configured() : this.configured;
    if (configured && configured.trim().length > 0) {
      return assertRepo(qualifyRepo(configured.trim(), host));
    }
    const result = await this.runner.run('gh', ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], {
      cwd: typeof this.cwd === 'function' ? this.cwd() : this.cwd,
    });
    if (result.code !== 0) {
      throw new Error(`could not tell which GitHub repository this workspace is: ${result.stderr.trim().slice(0, 200)}`);
    }
    return assertRepo(qualifyRepo(result.stdout.trim(), host));
  }
}
