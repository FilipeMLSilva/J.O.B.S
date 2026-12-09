// The Watching source: every backlog ticket the PO can see on the configured boards (`jobs.po.projects`, each project's board). It reuses
// 's reads and settings instead of inventing its own: `boards` / `boardConfig` / `boardBacklog` (the board's planning view, below its sprints),
// `pickBoard` (`jobs.jira.boardId`), Board only (`jobs.jira.boardOnly`) and the Hide switches (`jobs.jira.hide.*`, via `hiddenTypes`). A Kanban board,
// or one whose backlog cannot be read, falls back to the project's open tickets in the board's own scope. Pure over a port; `vscode`-free.

import { forTicket, projectMap } from '../../projects/projects.js';
import { boardScope, openJql, pickBoard } from '../../inbox/board.js';
import type { JiraPort } from '../../jira/types.js';
import { DONE_RE } from '../../queue/states.js';
import { hasProvenanceMarker } from '../../provenance/marker.js';
import { ticketTextFromIssue } from '../../research/po/ticketText.js';
import { normalizeIssue, TRACKER_FIELDS, type TrackerContext } from './jira.js';
import type { TrackerIssue } from './types.js';

export type WatchingJiraPort = Pick<JiraPort, 'searchAll'> & Partial<Pick<JiraPort, 'boards' | 'boardConfig' | 'boardBacklog' | 'priorities'>>;

export interface WatchingDeps {
  jira: WatchingJiraPort;
  projects: readonly string[];
  ctx: Pick<TrackerContext, 'me' | 'priorities' | 'now'>;
  /** `jobs.jira.boardId` (0 or absent: the project's first Scrum board). */
  boardId?: () => number | undefined;
  /** `jobs.jira.boardOnly` (default on). */
  boardOnly?: () => boolean;
  /** Issue types the Hide switches leave out. */
  hiddenTypes: () => readonly string[];
  trace?: (line: string) => void;
  /** At most this many backlog tickets per project (default 300). */
  perProject?: number;
  /** The Acceptance Criteria field ids and the lifecycle labels, so each ticket's own text can be judged without another request. */
  textFields?: () => Promise<{ acFields: readonly string[]; lifecycleLabels: readonly string[] }>;
}

/** The Watching read's fields: the tracker's own, plus what the Definition of Ready needs (they ride along in the same search, one per page, never one per ticket). */
const WATCH_FIELDS = [...TRACKER_FIELDS, 'description', 'components', 'parent'];

const CHUNK = 100;

async function projectBacklog(d: WatchingDeps, project: string, extra?: readonly string[]): Promise<Record<string, unknown>[]> {
  const max = d.perProject ?? 300;
  const { jira } = d;
  let scopeJql = `project = ${project}`;
  let boardId: number | undefined;
  let kanban = false;
  if (jira.boards) {
    try {
      const board = pickBoard(await jira.boards(project), projectMap()?.byProjectKey(project)?.board || d.boardId?.());
      if (board) {
        boardId = board.id;
        kanban = board.type === 'kanban';
        if (jira.boardConfig) {
          const cfg = await jira.boardConfig(board.id);
          scopeJql = boardScope(project, cfg);
        }
      }
    } catch (err) {
      d.trace?.(`[jobs-po] ${project}: the board could not be read (${err instanceof Error ? err.message : String(err)}); using the project's open tickets`);
    }
  }
  if ((d.boardOnly?.() ?? true) && boardId && !kanban && jira.boardBacklog) {
    try {
      const keys = (await jira.boardBacklog(boardId, max)).map((k) => k.toUpperCase()).slice(0, max);
      const out: Record<string, unknown>[] = [];
      for (let i = 0; i < keys.length; i += CHUNK) {
        out.push(...(await jira.searchAll({ jql: `key in (${keys.slice(i, i + CHUNK).join(', ')}) ORDER BY updated DESC`, fields: [...WATCH_FIELDS, ...(extra ?? [])] }, CHUNK)));
      }
      return out;
    } catch (err) {
      d.trace?.(`[jobs-po] ${project}: the backlog of board ${boardId} could not be read (${err instanceof Error ? err.message : String(err)}); using the project's open tickets`);
    }
  }
  return jira.searchAll({ jql: openJql(project, scopeJql), fields: [...WATCH_FIELDS, ...(extra ?? [])] }, max);
}

/** The backlog tickets of every configured project, as TrackerIssues: no Done ones, none of a hidden issue type. One project failing does not hide the others. */
export async function readWatching(d: WatchingDeps): Promise<TrackerIssue[]> {
  const hidden = new Set(d.hiddenTypes().map((t) => t.toLowerCase()));
  const out: TrackerIssue[] = [];
  for (const project of d.projects) {
    let raws: Record<string, unknown>[];
    // Each project on its own Jira (Alpha or Beta): its fields (the acceptance criteria field ids) are that instance's.
    const tf = await forTicket(project, () => d.textFields?.() ?? Promise.resolve(undefined)).catch(() => undefined);
    try {
      raws = await forTicket(project, () => projectBacklog(d, project, tf?.acFields));
    } catch (err) {
      d.trace?.(`[jobs-po] ${project}: the backlog could not be read (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    for (const raw of raws) {
      const issue = normalizeIssue(raw, d.ctx);
      if (!issue.key || issue.statusCategory === 'done' || DONE_RE.test(issue.status.trim())) continue;
      if (issue.issueType && hidden.has(issue.issueType.toLowerCase())) continue;
      const description = typeof (raw['fields'] as { description?: unknown } | undefined)?.description === 'string' ? ((raw['fields'] as { description: string }).description) : '';
      out.push({ ...issue, ...(tf ? { text: ticketTextFromIssue(issue.key, raw as never, tf.acFields, tf.lifecycleLabels) } : {}), ...(hasProvenanceMarker(description) ? { viaJobs: true } : {}) });
    }
  }
  return out;
}
