// Where the inbox's data comes from. Pull requests: `gh pr list` (read-only,
// already on the live allow-list). Tickets: J.O.B.S's own Jira client (a JQL search, a read). Neither
// writes anything.

import { assertRepo } from '../live/allowList.js';
import { readIssue } from '../live/issueShape.js';
import type { JiraReadPort } from '../jira/types.js';
import type { CommandRunner } from '../live/ports.js';
import type { PrDto, PrListPort, TicketRow, TicketSearchPort } from './types.js';

export const ASSIGNED_JQL = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC';
export const NEW_JQL = 'created >= -7d AND statusCategory != Done ORDER BY created DESC';
const SEARCH_LIMIT = 50;
const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{1,19}$/;

/** `jql` limited to `projects` (the usual project and those of `jobs.projects`); none configured leaves it as it is. Pure. */
export function scopedJql(jql: string, projects: readonly string[]): string {
  const keys = [...new Set(projects.map((p) => p.trim().toUpperCase()).filter((p) => PROJECT_KEY_RE.test(p)))];
  return keys.length ? `project in (${keys.join(', ')}) AND ${jql}` : jql;
}
const PR_LIMIT = 100;

export class GhPrLister implements PrListPort {
  constructor(
    private readonly runner: CommandRunner,
    private readonly cwd: string | undefined,
    /** A bare `owner/name` gets the host its checkout names (github/gh.ts `qualify`); without it the name is used as given. */
    private readonly qualify?: (repo: string) => Promise<string>,
  ) {}

  async list(repo: string): Promise<PrDto[]> {
    const result = await this.runner.run(
      'gh',
      ['pr', 'list', '--repo', assertRepo(this.qualify ? await this.qualify(repo) : repo), '--state', 'open', '--json', 'number,title,url,headRefName,author', '--limit', String(PR_LIMIT)],
      { cwd: this.cwd },
    );
    if (result.code !== 0) {
      throw new Error(`gh pr list failed: ${result.stderr.trim().slice(0, 300)}`);
    }
    const raw = JSON.parse(result.stdout || '[]') as unknown;
    if (!Array.isArray(raw)) throw new Error('gh pr list did not return a list');
    const prs: PrDto[] = [];
    for (const entry of raw as Record<string, unknown>[]) {
      if (typeof entry?.number !== 'number' || typeof entry.url !== 'string') continue;
      prs.push({
        number: entry.number,
        title: typeof entry.title === 'string' ? entry.title : '',
        url: entry.url,
        repo,
        branch: typeof entry.headRefName === 'string' ? entry.headRefName : undefined,
        author: typeof (entry.author as { login?: unknown } | undefined)?.login === 'string' ? (entry.author as { login: string }).login : undefined,
      });
    }
    return prs;
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Reads issues from a search result (the client's list, or a page), tolerating the nested and the flat shape. */
export function issuesFromSearch(raw: unknown, kind: TicketRow['kind']): TicketRow[] {
  const body = raw as { issues?: unknown } | unknown[] | null;
  const list = Array.isArray(body) ? body : Array.isArray(body?.issues) ? body.issues : [];
  const rows: TicketRow[] = [];
  for (const issue of list as Record<string, unknown>[]) {
    const key = text(issue?.key);
    const { summary, status } = readIssue(issue);
    if (key.length === 0 || summary.length === 0) continue;
    const p = (issue?.fields as { priority?: { name?: unknown } | string } | undefined)?.priority ?? (issue as { priority?: unknown }).priority;
    const priority = typeof p === 'string' ? p : text((p as { name?: unknown } | undefined)?.name);
    const fields = issue?.fields as { issuetype?: { name?: unknown } | string; labels?: unknown } | undefined;
    const t = fields?.issuetype ?? (issue as { issuetype?: unknown }).issuetype;
    const issuetype = typeof t === 'string' ? t : text((t as { name?: unknown } | undefined)?.name);
    const l = fields?.labels ?? (issue as { labels?: unknown }).labels;
    const labels = Array.isArray(l) ? l.filter((x): x is string => typeof x === 'string' && x !== '') : [];
    rows.push({ key, summary, status: status || undefined, ...(priority ? { priority } : {}), ...(issuetype ? { issuetype } : {}), ...(labels.length ? { labels } : {}), kind });
  }
  return rows;
}

export class JiraTicketSearch implements TicketSearchPort {
  constructor(
    private readonly jira: JiraReadPort,
    /** The project keys the searches are limited to; empty: the whole site. */
    private readonly projects: () => readonly string[] = () => [],
  ) {}

  ready(): boolean {
    return this.jira.baseUrl() !== '';
  }

  assigned(): Promise<TicketRow[]> {
    return this.search(ASSIGNED_JQL, 'assigned');
  }

  recentlyCreated(): Promise<TicketRow[]> {
    return this.search(NEW_JQL, 'new');
  }

  private async search(jql: string, kind: TicketRow['kind']): Promise<TicketRow[]> {
    return issuesFromSearch(await this.jira.searchAll({ jql: scopedJql(jql, this.projects()), fields: ['summary', 'status', 'priority', 'issuetype', 'labels'] }, SEARCH_LIMIT), kind);
  }
}
