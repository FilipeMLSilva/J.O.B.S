// The Classification lists of a project: its priorities, its epics, the labels in use and the components it defines. READ-ONLY, kept for a few
// minutes, and each list that cannot be read says so in plain words instead of coming back empty without a reason. "None" and "New ..." are the panel's own
// rows, not part of a list. `vscode`-free.

import type { JiraPort } from '../../jira/types.js';
import type { ProjectLists } from '../actions/types.js';
import type { TeamResolver } from '../../jira/team.js';
import { forTicket } from '../../projects/projects.js';

export const LISTS_TTL_MS = 5 * 60_000;
export const MAX_EPICS = 50;
export const LABEL_SAMPLE = 100;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const say = (what: string, err: unknown): string => `${what} could not be read: ${err instanceof Error ? err.message : String(err)}`.slice(0, 220);

export interface ListsDeps {
  jira: Pick<JiraPort, 'priorities' | 'searchAll' | 'search'> & Partial<Pick<JiraPort, 'projectComponents'>>;
  /** The Plans team of the project and the teams in use (jira/team.ts). Absent: no team is shown or asked. */
  team?: () => Pick<TeamResolver, 'field' | 'forProject' | 'known'> | undefined;
  now?: () => number;
  ttlMs?: number;
}

export class ProjectListsReader {
  private readonly cache = new Map<string, { at: number; lists: ProjectLists }>();
  private readonly inflight = new Map<string, Promise<ProjectLists>>();

  constructor(private readonly d: ListsDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** The lists of `project`: from the cache while it is fresh, else read (four reads at most, none of them writes). */
  read(project: string, force = false): Promise<ProjectLists> {
    const key = project.toUpperCase();
    const hit = this.cache.get(key);
    if (hit && !force && this.now() - hit.at < (this.d.ttlMs ?? LISTS_TTL_MS)) return Promise.resolve(hit.lists);
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.load(key)
      .then((lists) => {
        // a list that failed is not kept: the next ask tries again
        if (lists.problems.length === 0) this.cache.set(key, { at: this.now(), lists });
        return lists;
      })
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /** The cached lists, if any, without reading (the first paint of a panel). */
  peek(project: string): ProjectLists | undefined {
    return this.cache.get(project.toUpperCase())?.lists;
  }

  forget(project?: string): void {
    if (project) this.cache.delete(project.toUpperCase());
    else this.cache.clear();
  }

  private async load(project: string): Promise<ProjectLists> {
    const problems: string[] = [];
    const [priorities, epics, labels, components] = await Promise.all([
      (this.d.jira.priorities ? this.d.jira.priorities() : Promise.resolve([])).then(
        (l) => l.map((p) => p.name),
        (e) => (problems.push(say('Priorities', e)), [] as string[]),
      ),
      this.d.jira
        .search({ jql: `project = ${project} AND issuetype = Epic AND resolution = Unresolved ORDER BY updated DESC`, fields: ['summary'], maxResults: MAX_EPICS })
        .then(
          (page) => page.issues.map((i) => ({ key: str(i.key), summary: str(obj(i.fields).summary) })).filter((e) => e.key),
          (e) => (problems.push(say('Epics', e)), [] as { key: string; summary: string }[]),
        ),
      this.d.jira.search({ jql: `project = ${project} AND labels is not EMPTY ORDER BY updated DESC`, fields: ['labels'], maxResults: LABEL_SAMPLE }).then(
        (page) => {
          const count = new Map<string, number>();
          for (const i of page.issues) for (const l of arr(obj(i.fields).labels)) if (typeof l === 'string' && l) count.set(l, (count.get(l) ?? 0) + 1);
          return [...count.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([l]) => l);
        },
        (e) => (problems.push(say('Labels', e)), [] as string[]),
      ),
      this.d.jira.projectComponents ? this.d.jira.projectComponents(project).catch((e) => (problems.push(say('Components', e)), [] as string[])) : Promise.resolve([] as string[]),
    ]);
    const team = await this.team(project);
    return { priorities, epics, labels, components: [...components].sort((a, b) => a.localeCompare(b)), ...(team ? { team } : {}), problems };
  }

  /** Best effort, never a problem line: no Team field (or a lookup that failed) is no team to show. */
  private async team(project: string): Promise<ProjectLists['team']> {
    const r = this.d.team?.();
    if (!r) return undefined;
    try {
      // the project's own Jira instance (Alpha or Beta)
      return await forTicket(project, async () => {
        const field = await r.field();
        if (!field) return undefined;
        const [own, known] = await Promise.all([r.forProject(project), r.known()]);
        return { field: field.name, ...(own ? { project: own } : {}), known };
      });
    } catch {
      return undefined;
    }
  }
}
