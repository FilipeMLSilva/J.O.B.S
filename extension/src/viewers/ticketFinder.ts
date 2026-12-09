// The ad-hoc promotion's two Jira reads: look one ticket up by key, and search the project's open tickets by text. Both are
// reads through J.O.B.S's own Jira client; neither writes.

import { readIssue } from '../live/issueShape.js';
import type { JiraReadPort } from '../jira/types.js';

export interface TicketHit {
  key: string;
  title: string;
  status: string;
  assignee?: string | null;
  description: string;
}

export interface TicketFinder {
  /** The ticket, or `undefined` when Jira does not know it (or says no). */
  lookup(key: string): Promise<TicketHit | undefined>;
  search(jql: string, limit: number): Promise<TicketHit[]>;
}

const FIELDS = ['summary', 'status', 'assignee', 'description'] as const;

function nameOf(v: unknown): string | null {
  if (typeof v === 'string') return v || null;
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const n = typeof o.displayName === 'string' ? o.displayName : typeof o.name === 'string' ? o.name : '';
  return n || null;
}

function hitOf(issue: Record<string, unknown>): TicketHit | undefined {
  const key = typeof issue.key === 'string' ? issue.key : '';
  const view = readIssue(issue);
  if (!key || !view.summary) return undefined;
  const assignee = nameOf(issue.assignee ?? (issue.fields as Record<string, unknown> | undefined)?.assignee);
  return { key, title: view.summary, status: view.status, assignee, description: view.description };
}

export class JiraTicketFinder implements TicketFinder {
  constructor(private readonly jira: JiraReadPort) {}

  async lookup(key: string): Promise<TicketHit | undefined> {
    try {
      return hitOf({ key, ...(await this.jira.issue(key, FIELDS)) });
    } catch {
      return undefined;
    }
  }

  async search(jql: string, limit: number): Promise<TicketHit[]> {
    const issues = await this.jira.searchAll({ jql, fields: FIELDS }, limit);
    return issues.map(hitOf).filter((h): h is TicketHit => h !== undefined);
  }
}
