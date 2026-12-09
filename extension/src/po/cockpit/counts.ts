// The Overview's numbers, and the fetch policy behind them. Pure over a Jira port (a test passes a fake). `vscode`-free.
//

import type { JiraPort, JiraProject } from '../../jira/types.js';
import type { PoLifecycleConfig } from '../actions/types.js';
import type { ProjectCounts } from './types.js';

export const COUNTS_TTL_MS = 5 * 60_000;
/** "Done" counts what was resolved in this window: all-time would only ever grow. */
export const DONE_WINDOW_DAYS = 30;

export const BUCKETS = ['backlog', 'ready', 'inProgress', 'inReview', 'done'] as const;
export type Bucket = (typeof BUCKETS)[number];

const PROJECT_KEY = /^[A-Z][A-Z0-9_]{1,19}$/;
const q = (s: string): string => `"${s.replace(/["\\]/g, '')}"`;

/** The JQL of one bucket of one project. The project key is validated (never interpolated raw); a lifecycle name is quoted. */
export function bucketJql(project: string, bucket: Bucket, lc: Pick<PoLifecycleConfig, 'mode' | 'backlogReady' | 'readyStatuses'>): string | undefined {
  if (!PROJECT_KEY.test(project)) return undefined;
  // Ready is also the board's Ready (Prioritized) column: Mark as Ready moves a ticket there
  const cols = (lc.readyStatuses ?? []).filter(Boolean);
  const inCols = cols.length ? `status in (${cols.map(q).join(', ')})` : '';
  const ready = lc.mode === 'statuses' ? `status in (${[lc.backlogReady, ...cols].map(q).join(', ')})` : `(labels = ${q(lc.backlogReady)}${inCols ? ` OR ${inCols}` : ''}) AND statusCategory = "To Do"`;
  const notReady = lc.mode === 'statuses' ? `status not in (${[lc.backlogReady, ...cols].map(q).join(', ')})` : `(labels is EMPTY OR labels != ${q(lc.backlogReady)})${cols.length ? ` AND status not in (${cols.map(q).join(', ')})` : ''}`;
  const where: Record<Bucket, string> = {
    backlog: `statusCategory = "To Do" AND ${notReady}`,
    ready,
    inProgress: 'statusCategory = "In Progress" AND status != "In Review"',
    inReview: 'status = "In Review"',
    done: `statusCategory = Done AND resolved >= -${DONE_WINDOW_DAYS}d`,
  };
  return `project = ${project} AND ${where[bucket]}`;
}

/** What to read: counts for the configured projects, detail for the expanded ones among them (a stray key is dropped). */
export function fetchPlan(configured: readonly string[], expanded: readonly string[] = []): { counts: string[]; detail: string[] } {
  const counts = [...new Set(configured.map((p) => p.trim().toUpperCase()).filter((p) => PROJECT_KEY.test(p)))];
  const detail = [...new Set(expanded.map((p) => p.trim().toUpperCase()))].filter((p) => counts.includes(p));
  return { counts, detail };
}

export type CountsJira = Pick<JiraPort, 'search'> & Partial<Pick<JiraPort, 'projects'>>;

export interface ProjectsRead {
  counts: Record<string, ProjectCounts>;
  names: Record<string, string>;
  at: number;
  /** Projects whose counts could not be read, with the reason in plain words. */
  failed: Record<string, string>;
}

export async function readProjectCounts(d: { jira: CountsJira; projects: readonly string[]; lifecycle: PoLifecycleConfig; now: () => number; trace?: (line: string) => void }): Promise<ProjectsRead> {
  const plan = fetchPlan(d.projects);
  const out: ProjectsRead = { counts: {}, names: {}, at: d.now(), failed: {} };
  if (plan.counts.length === 0) return out;
  try {
    const all: JiraProject[] = (await d.jira.projects?.()) ?? [];
    for (const p of all) if (plan.counts.includes(p.key.toUpperCase())) out.names[p.key.toUpperCase()] = p.name;
  } catch (err) {
    d.trace?.(`[jobs-po] the project names could not be read: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const project of plan.counts) {
    try {
      const n = await Promise.all(
        BUCKETS.map(async (b) => {
          const jql = bucketJql(project, b, d.lifecycle);
          return jql ? (await d.jira.search({ jql, fields: ['key'], maxResults: 0 })).total : 0;
        }),
      );
      out.counts[project] = { backlog: n[0]!, ready: n[1]!, inProgress: n[2]!, inReview: n[3]!, done: n[4]! };
    } catch (err) {
      out.failed[project] = err instanceof Error ? err.message : String(err);
      d.trace?.(`[jobs-po] ${project}: the counts could not be read`);
    }
  }
  return out;
}

/** The counts, kept for a while: one read in flight, re-read on `force` or when the configured projects changed. */
export class OverviewCounts {
  private read: ProjectsRead | undefined;
  private forProjects = '';
  private inflight: Promise<ProjectsRead> | undefined;

  constructor(private readonly load: (projects: readonly string[]) => Promise<ProjectsRead>, private readonly now: () => number = Date.now) {}

  get latest(): ProjectsRead | undefined {
    return this.read;
  }

  get(projects: readonly string[], force = false): Promise<ProjectsRead> {
    const key = fetchPlan(projects).counts.join(',');
    const fresh = this.read && key === this.forProjects && this.now() - this.read.at < COUNTS_TTL_MS;
    if (!force && fresh) return Promise.resolve(this.read!);
    this.inflight ??= this.load(projects)
      .then((r) => ((this.read = r), (this.forProjects = key), r))
      .finally(() => (this.inflight = undefined));
    return this.inflight;
  }
}
