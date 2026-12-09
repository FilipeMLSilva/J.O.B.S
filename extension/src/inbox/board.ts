//

import { forTicket } from '../projects/projects.js';
import { readIssue } from '../live/issueShape.js';
import { setKnownProjects } from '../live/knownProjects.js';
import type { JiraBoardRef, JiraPriority, JiraReadPort } from '../jira/types.js';
import { flagFieldId, isFlagged } from '../jira/flag.js';
import { teamFieldId, teamOf } from '../jira/team.js';
import type { BoardPort, BoardTicket, IssueDetail } from './feedTypes.js';
import { mapColumns, type StatusCategory } from '../po/boards/stages.js';

export const BOARD_FIELDS: readonly string[] = ['summary', 'status', 'assignee', 'updated', 'created', 'priority', 'issuetype', 'reporter', 'labels', 'components'];
export const WINDOW_DAYS = 7;
const WINDOW_MS = WINDOW_DAYS * 24 * 60 * 60 * 1000;
const LIMIT = 100;
/** the open tickets of the project, most recently updated first (Jira pages them; a few pages a board read). */
export const OPEN_LIMIT = 500;

/** The tickets the board reads from: the project, or (2026-10-23, the user) what its agile board shows (`boardScope`). */
export const sprintJql = (key: string, scope = `project = ${key}`): string => `${scope} AND sprint in openSprints() ORDER BY status ASC, updated DESC`;
export const recentJql = (key: string, scope = `project = ${key}`): string => `${scope} AND (updated >= -${WINDOW_DAYS}d OR created >= -${WINDOW_DAYS}d) ORDER BY updated DESC`;
export const MINE_JQL = 'assignee = currentUser() ORDER BY updated DESC';
/**
 */
export const openJql = (key: string, scope = `project = ${key}`): string => `${scope} AND statusCategory != Done ORDER BY updated DESC`;

/**
 */
export function boardScope(key: string, cfg: { filterId: string; statusIds: readonly string[] }): string {
  return [`project = ${key}`, ...(cfg.filterId ? [`filter = ${cfg.filterId}`] : []), ...(cfg.statusIds.length ? [`status in (${cfg.statusIds.join(', ')})`] : [])].join(' AND ');
}

/** The board to read: the one the setting names, else the project's first Scrum board, else its first board. */
export function pickBoard(boards: readonly JiraBoardRef[], wanted?: number): JiraBoardRef | undefined {
  if (wanted && wanted > 0) return boards.find((b) => b.id === wanted) ?? { id: wanted, name: `board ${wanted}`, type: '' };
  return boards.find((b) => b.type === 'scrum') ?? boards[0];
}

const SCOPE_TTL_MS = 60 * 60 * 1000;

/** the "Hide ..." switches of the Jira board settings, and the issue type names each one hides (matched in any case). */
export const HIDE_SWITCHES: Readonly<Record<'epics' | 'sagas' | 'initiatives' | 'tests' | 'subtasks', { types: readonly string[]; default: boolean }>> = {
  epics: { types: ['Epic'], default: true },
  sagas: { types: ['Saga'], default: true },
  initiatives: { types: ['Initiative'], default: true },
  tests: { types: ['Test', 'Test Set', 'Test Plan', 'Test Execution', 'Precondition'], default: true },
  subtasks: { types: ['Sub-task', 'Subtask'], default: false },
};

/** The issue types to hide from the settings: each switch that is on (`jobs.jira.hide.<name>`, else its default) and `jobs.jira.hide.otherTypes`. Pure. */
export function hiddenTypesFrom(read: (key: string) => unknown): string[] {
  const out: string[] = [];
  for (const [name, sw] of Object.entries(HIDE_SWITCHES)) {
    const v = read(`jira.hide.${name}`);
    if (typeof v === 'boolean' ? v : sw.default) out.push(...sw.types);
  }
  const other = read('jira.hide.otherTypes');
  if (Array.isArray(other)) out.push(...other.filter((t): t is string => typeof t === 'string' && t.trim() !== '').map((t) => t.trim()));
  return out;
}

/** The issue types hidden with every switch at its default. */
export const BACKLOG_HIDDEN_TYPES: readonly string[] = hiddenTypesFrom(() => undefined);

/**
 * marks the tickets that are not rows of the board's planning view. A hidden issue type is never a row. When the board's backlog
 * could be read (`backlog`), a ticket in none of its open sprints and not on that backlog is not a row either: an Epic's other stories, work
 * that only matches the project, stories in progress elsewhere. With the backlog unknown only the type decides. Pure.
 */
export function markOffBacklog<T extends { key: string; sprint: boolean; issuetype?: string }>(tickets: readonly T[], backlog: ReadonlySet<string> | undefined, hiddenTypes: readonly string[]): (T & { offBacklog?: boolean })[] {
  const hidden = new Set(hiddenTypes.map((t) => t.trim().toLowerCase()).filter(Boolean));
  return tickets.map((t) => {
    const typeHidden = !!t.issuetype && hidden.has(t.issuetype.trim().toLowerCase());
    const offBoard = backlog !== undefined && !t.sprint && !backlog.has(t.key.toUpperCase());
    return typeHidden || offBoard ? { ...t, offBacklog: true } : t;
  });
}

const DONE_RE = /^(done|closed|resolved|complete|completed|released)$/i;

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A name that is a plain string (flat) or `{displayName}` / `{name}` (nested, or flat on some servers). */
function nameOf(value: unknown): string | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  const o = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const n = text(o.displayName) || text(o.name);
  return n.length > 0 ? n : null;
}

/** The Jira id of a `{id, name}` value (priority), or null. */
function idOf(value: unknown): string | null {
  const o = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const id = typeof o.id === 'string' ? o.id : typeof o.id === 'number' ? String(o.id) : '';
  return id.length > 0 ? id : null;
}

function field(issue: Record<string, unknown>, name: string): unknown {
  const flat = issue[name];
  if (flat !== undefined && flat !== null) return flat;
  return ((issue.fields && typeof issue.fields === 'object' ? issue.fields : {}) as Record<string, unknown>)[name];
}

/** The issues of a search answer: the client's list, or a page `{issues}`. */
export function issuesOf(raw: unknown): Record<string, unknown>[] {
  const body = raw as { issues?: unknown } | unknown[] | null;
  const list = Array.isArray(body) ? body : Array.isArray(body?.issues) ? body.issues : [];
  return list as Record<string, unknown>[];
}

/** A key/value pair only when there is a value (the board object never carries `undefined`). */
function optional<K extends string, V>(key: K, value: V | null | undefined | []): { [P in K]?: V } {
  return value === null || value === undefined || (Array.isArray(value) && value.length === 0) ? {} : ({ [key]: value } as { [P in K]?: V });
}

/** A list of plain names from `['a', 'b']` or `[{name: 'a'}]` (labels and components). */
function names(value: unknown): string[] {
  return (Array.isArray(value) ? value : []).map((v) => nameOf(v)).filter((n): n is string => n !== null);
}

/** `teamField`, the site's Team field id: the ticket then carries its team, or `null` for none (`team:` in jobs.tickets.ignore). */
export function readBoardIssue(issue: Record<string, unknown>, flagField?: string, teamField?: string): Omit<BoardTicket, 'sprint' | 'recent'> | undefined {
  const key = text(issue.key);
  const { summary, status } = readIssue(issue);
  if (!key || !summary) return undefined;
  return {
    key,
    summary,
    status: status || 'Unknown',
    assignee: nameOf(field(issue, 'assignee')),
    url: text(issue.url),
    updated: text(field(issue, 'updated')) || undefined,
    created: text(field(issue, 'created')) || undefined,
    priority: nameOf(field(issue, 'priority')) ?? undefined,
    ...optional('priorityId', idOf(field(issue, 'priority'))),
    issuetype: nameOf(field(issue, 'issuetype')) ?? undefined,
    ...optional('reporter', nameOf(field(issue, 'reporter'))),
    ...optional('labels', names(field(issue, 'labels'))),
    ...optional('components', names(field(issue, 'components'))),
    ...(teamField ? { team: teamOf(field(issue, teamField)) ?? null } : {}),
    ...(isFlagged((issue.fields && typeof issue.fields === 'object' ? issue.fields : {}) as Record<string, unknown>, flagField) ? { flagged: true } : {}),
  };
}

/**
 * M6: each ticket's place in Jira's own priority list (0 = the highest, as `GET /rest/api/2/priority` returns them), matched by id, else by name.
 * A ticket with no priority, or one the list does not hold, gets no position (the queue then falls back to the NAME). Pure.
 */
export function annotatePriorities<T extends { priority?: string; priorityId?: string }>(tickets: readonly T[], scheme: readonly JiraPriority[]): (T & { priorityPos?: number; priorityCount?: number })[] {
  return tickets.map((t) => {
    if (scheme.length === 0) return t;
    let at = t.priorityId !== undefined ? scheme.findIndex((p) => p.id === t.priorityId) : -1;
    if (at < 0 && t.priority) at = scheme.findIndex((p) => p.name.toLowerCase() === t.priority!.toLowerCase());
    return at < 0 ? t : { ...t, priorityPos: at, priorityCount: scheme.length };
  });
}

function time(value: string | undefined): number {
  const t = value ? Date.parse(value) : NaN;
  return Number.isFinite(t) ? t : 0;
}

/** Merges the sprint search, the recent search and the open tickets into board tickets, dropping Done tickets older than the window. */
export function buildBoard(sprintIssues: Record<string, unknown>[], recentIssues: Record<string, unknown>[], now: number, openIssues: Record<string, unknown>[] = [], teamField?: string): BoardTicket[] {
  const byKey = new Map<string, BoardTicket>();
  for (const [list, inSprint] of [[sprintIssues, true], [recentIssues, false], [openIssues, false]] as const) {
    for (const issue of list) {
      const t = readBoardIssue(issue, undefined, teamField);
      if (!t) continue;
      const existing = byKey.get(t.key);
      byKey.set(t.key, { ...(existing ?? t), sprint: inSprint || (existing?.sprint ?? false) });
    }
  }
  const out: BoardTicket[] = [];
  for (const t of byKey.values()) {
    const createdAt = time(t.created);
    const updatedAt = time(t.updated);
    const recentNow = (at: number) => at > 0 && now - at <= WINDOW_MS;
    const recent: BoardTicket['recent'] = recentNow(createdAt) ? 'added' : recentNow(updatedAt) ? 'updated' : undefined;
    // Done tickets older than the window drop off, sprint or not.
    if (DONE_RE.test(t.status) && !recentNow(updatedAt) && !recentNow(createdAt)) continue;
    out.push({ ...t, ...(recent ? { recent } : {}) });
  }
  return out;
}

type BoardScope = { key: string; readAt: number; jql?: string; kanban?: boolean; board?: string; boardId?: number; ready?: string[] };

/**
 * The statuses (lower case) of a Kanban board's columns that PO mode's
 * board reads as Ready (po/boards/stages.ts mapColumns, with the person's jobs.po.stageMap for that board). A Scrum board's Ready is its sprint.
 */
export function readyStatusesOf(columns: readonly { name: string; statusIds: string[] }[], statuses: readonly { id: string; name: string; category: string }[], overrides: Readonly<Record<string, string>> = {}): string[] {
  const byId = new Map(statuses.map((s) => [s.id, s]));
  const cat = (id: string): StatusCategory | undefined => {
    const c = byId.get(id)?.category;
    return c === 'new' || c === 'indeterminate' || c === 'done' ? c : undefined;
  };
  const map = mapColumns(columns, { category: cat, overrides });
  return [...new Set(map.columns.filter((c) => c.stage === 'ready').flatMap((c) => c.statusIds.map((id) => byId.get(id)?.name.trim().toLowerCase() ?? '')).filter(Boolean))];
}

export class JiraBoard implements BoardPort {
  /** The board scope, read once an hour per project and board setting (a site without Jira Software's board API: the project). */
  /** Per project (several projects, each with its board). */
  private readonly scopes = new Map<string, BoardScope>();

  constructor(
    private readonly jira: JiraReadPort,
    private readonly opts: {
      /** The board of a project (`jobs.projects` names one per project; `jobs.jira.boardId` the usual project's). */
      boardId?: (projectKey: string) => number | undefined;
      boardOnly?: () => boolean;
      hiddenTypes?: () => readonly string[];
      trace?: (line: string) => void;
      /** The other projects shown with the usual one (every project of `jobs.projects`, each on its own Jira). */
      moreProjects?: (projectKey: string) => readonly string[];
      /** `jobs.po.stageMap` for a board (by id or name): column name -> stage, as PO mode's board maps it. */
      stageOverrides?: (board: { id: number; name: string }) => Readonly<Record<string, string>>;
    } = {},
  ) {}

  private async scopeOf(projectKey: string, now: number): Promise<{ jql?: string; kanban?: boolean; boardId?: number; ready?: string[] }> {
    const wanted = this.opts.boardId?.(projectKey);
    const id = `${projectKey}|${wanted ?? ''}`;
    const known = this.scopes.get(projectKey);
    if (known && known.key === id && now - known.readAt < SCOPE_TTL_MS) return known;
    let next: BoardScope = { key: id, readAt: now };
    try {
      const listed = (await this.jira.projects()).map((p) => p.key);
      if (listed.length) setKnownProjects([projectKey, ...listed], this.jira.baseUrl());
    } catch {
      // Not known: every prefix keeps counting, as before.
    }
    if (this.jira.boards && this.jira.boardConfig) {
      try {
        // Listed even when the setting names the board: its type says whether it has sprints.
        const board = pickBoard(await this.jira.boards(projectKey), wanted);
        if (board) {
          const cfg = await this.jira.boardConfig(board.id);
          next = { ...next, jql: boardScope(projectKey, cfg), kanban: board.type === 'kanban', board: `${board.name} (${board.id})`, boardId: board.id };
          if (next.kanban && cfg.columns?.length && this.jira.statuses) {
            const statuses = await this.jira.statuses().catch(() => []);
            const ready = statuses.length ? readyStatusesOf(cfg.columns, statuses, this.opts.stageOverrides?.({ id: board.id, name: board.name }) ?? {}) : [];
            if (ready.length) next.ready = ready;
          }
          this.opts.trace?.(`[jobs-jira] board: ${next.board}: its backlog and swimlanes (${cfg.statusIds.length} statuses${cfg.filterId ? `, filter ${cfg.filterId}` : ''})`);
        } else {
          this.opts.trace?.(`[jobs-jira] board: ${projectKey} has no agile board; the whole project is read`);
        }
      } catch (err) {
        this.opts.trace?.(`[jobs-jira] board: the board of ${projectKey} could not be read (${err instanceof Error ? err.message : String(err)}); the whole project is read`);
      }
    }
    this.scopes.set(projectKey, next);
    return next;
  }

  /** True when an address is set. (There is no connector to start, so nothing here can prompt for a token.) */
  ready(): boolean {
    return this.jira.baseUrl() !== '';
  }

  private search(jql: string, fields: readonly string[], limit: number): Promise<Record<string, unknown>[]> {
    // The Flagged field rides along when the site has one; so does the Team field (`team:` in jobs.tickets.ignore)
    return Promise.all([flagFieldId(this.jira), teamFieldId(this.jira)]).then(([flag, team]) => this.jira.searchAll({ jql, fields: [...fields, ...(flag ? [flag] : []), ...(team ? [team] : [])] }, limit));
  }

  /**
   * The board of the usual project and, 2.5.4, of every other configured project (each read on its own Jira, Alpha or Beta), as one list.
   * Another project that cannot be read is said in the warning; it never hides the usual one.
   */
  async load(projectKey: string, now: number, knownMe?: string): Promise<{ tickets: BoardTicket[]; me?: string; warning?: string }> {
    const first = await forTicket(projectKey, () => this.loadOne(projectKey, now, knownMe));
    const more = (this.opts.moreProjects?.(projectKey) ?? []).filter((p) => p !== projectKey);
    if (more.length === 0) return first;
    const tickets = [...first.tickets];
    const warnings = first.warning ? [first.warning] : [];
    for (const p of more) {
      try {
        const r = await forTicket(p, () => this.loadOne(p, now));
        const seen = new Set(tickets.map((t) => t.key));
        tickets.push(...r.tickets.filter((t) => !seen.has(t.key)));
        if (r.warning) warnings.push(`${p}: ${r.warning}`);
      } catch (err) {
        warnings.push(`${p}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return { tickets, ...(first.me ? { me: first.me } : {}), ...(warnings.length ? { warning: warnings.join('; ') } : {}) };
  }

  private async loadOne(projectKey: string, now: number, knownMe?: string): Promise<{ tickets: BoardTicket[]; me?: string; warning?: string }> {
    if (!/^[A-Z][A-Z0-9_]{1,19}$/.test(projectKey)) throw new Error(`'${projectKey}' is not a Jira project key like ABC`);
    let warning: string | undefined;
    let sprint: Record<string, unknown>[] = [];
    const scope = await this.scopeOf(projectKey, now);
    try {
      // A Kanban board has no sprints: nothing to ask.
      if (!scope.kanban) sprint = await this.search(sprintJql(projectKey, scope.jql), BOARD_FIELDS, LIMIT);
    } catch (err) {
      // A project with no sprints (a Kanban board) cannot answer `openSprints()`: still show what moved.
      warning = `the current sprint could not be read: ${err instanceof Error ? err.message : String(err)}`;
    }
    const recent = await this.search(recentJql(projectKey, scope.jql), BOARD_FIELDS, LIMIT);
    let open: Record<string, unknown>[] = [];
    try {
      open = await this.search(openJql(projectKey, scope.jql), BOARD_FIELDS, OPEN_LIMIT);
    } catch (err) {
      const why = `the open tickets could not be read: ${err instanceof Error ? err.message : String(err)}`;
      warning = warning ? `${warning}; ${why}` : why;
    }
    let me = knownMe;
    if (!me) {
      try {
        const who = await this.jira.myself();
        me = who.displayName || who.name || undefined;
      } catch {
        // Not knowing who I am only costs the "assigned to you" event.
      }
    }
    // Board only (`jobs.jira.boardOnly`, on by default): the board's backlog section, so the Backlog shows only what the board's
    // planning view lists. A Kanban board has no planning view of sprints; an unreadable backlog leaves the issue type to decide.
    let backlog: Set<string> | undefined;
    if ((this.opts.boardOnly?.() ?? true) && scope.boardId && !scope.kanban && this.jira.boardBacklog) {
      try {
        backlog = new Set((await this.jira.boardBacklog(scope.boardId, OPEN_LIMIT * 2)).map((k) => k.toUpperCase()));
      } catch (err) {
        this.opts.trace?.(`[jobs-jira] board: the backlog of board ${scope.boardId} could not be read (${err instanceof Error ? err.message : String(err)}); only the issue type keeps tickets out of the Backlog`);
      }
    }
    // The priority scheme in Jira's order, read once (the client remembers it). A site that will not tell leaves the name to decide.
    const scheme = this.jira.priorities ? await this.jira.priorities().catch(() => [] as JiraPriority[]) : [];
    const teamField = await teamFieldId(this.jira);
    const ready = new Set(scope.ready ?? []);
    const tickets = markOffBacklog(buildBoard(sprint, recent, now, open, teamField), backlog, this.opts.hiddenTypes?.() ?? BACKLOG_HIDDEN_TYPES).map((t) => (ready.has(t.status.trim().toLowerCase()) ? { ...t, ready: true } : t));
    return { tickets: annotatePriorities(tickets, scheme), ...(me ? { me } : {}), ...(warning ? { warning } : {}) };
  }

  async issue(key: string): Promise<IssueDetail> {
    const raw = await this.jira.issue(key, ['summary', 'status', 'assignee', 'description', 'priority', 'issuetype', 'updated']);
    const view = readIssue(raw);
    return {
      key,
      summary: view.summary,
      status: view.status,
      assignee: nameOf(field(raw, 'assignee')),
      description: view.description,
      priority: nameOf(field(raw, 'priority')) ?? undefined,
      issuetype: nameOf(field(raw, 'issuetype')) ?? undefined,
      updated: text(field(raw, 'updated')) || undefined,
    };
  }
}
