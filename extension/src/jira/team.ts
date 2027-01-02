// The team of a new ticket: the Team field of Jira's Plans tab (Advanced Roadmaps, `com.atlassian.teams:rm-teams-custom-field-team`). Tickets J.O.B.S
// created had none, and nobody was asked. The team of a project comes from, in this order:
//   1. `jobs.jira.teams` (project key -> team id, or { id, name }): the person's own word, always first;
//   2. what was learned for this Jira and project (a sister ticket's team, or a team the person picked), remembered on this machine;
//   3. the project's recent tickets that have a team: the most frequent one (a tie goes to the most recent), remembered with the ticket it came from.
// Best effort: a failure is "no team found", never a blocked create. Read-only on Jira. `vscode`-free (the memory is injected; VS Code passes globalState).

import type { JiraField, JiraRawIssue, JiraReadPort } from './types.js';
import { forTicket } from '../projects/projects.js';

export const TEAM_PLUGIN = 'com.atlassian.teams:rm-teams-custom-field-team';
/** How many recent tickets of a project are read to find its team. */
export const SISTER_SAMPLE = 25;
/** How many recent tickets of the instance are read to list the teams in use (a team named by the person is found there). */
export const KNOWN_SAMPLE = 200;
/** A team derived from sister tickets is looked up again after this long (a team the person picked stays). */
export const DERIVED_TTL_MS = 30 * 24 * 60 * 60_000;
const MEMORY_KEY = 'jobs.jira.teams.learned';

export interface Team {
  id: string;
  name: string;
}

export interface ResolvedTeam extends Team {
  source: 'setting' | 'learned' | 'derived';
  /** The ticket it was read from (a sister ticket), when there is one. */
  from?: string;
}

/** `jobs.jira.teams`: project key -> a team id, or `{ id, name }`. */
export type TeamSetting = Record<string, unknown>;

/** The small persistent store the learned mapping lives in (VS Code's `globalState` has this shape). */
export interface TeamMemory {
  get(key: string): unknown;
  update(key: string, value: unknown): unknown;
}

interface Learned {
  id: string;
  name: string;
  from?: string;
  by: 'derived' | 'person';
  at: number;
}

/** The Plans Team field of a site: the Advanced Roadmaps team plugin, else a custom field named exactly "Team" whose type is `any`. */
export function teamField(fields: readonly JiraField[]): JiraField | undefined {
  return fields.find((f) => f.plugin === TEAM_PLUGIN) ?? fields.find((f) => /^customfield_\d+$/.test(f.id) && f.name.trim() === 'Team' && f.type === 'any');
}

const teamFields = new WeakMap<object, Map<string, Promise<string | undefined>>>();

/** The id of the site's Team field (read once per Jira instance, like the Flagged field); undefined when the site has none or the fields cannot be read. */
export function teamFieldId(jira: Pick<JiraReadPort, 'fields'> & { baseUrl?: () => string }): Promise<string | undefined> {
  let per = teamFields.get(jira);
  if (!per) teamFields.set(jira, (per = new Map()));
  let instance = '';
  try {
    instance = jira.baseUrl?.() ?? '';
  } catch {
    instance = '';
  }
  let hit = per.get(instance);
  if (!hit) {
    hit = jira.fields().then(
      (fs) => teamField(fs)?.id,
      () => {
        per.delete(instance); // a failed read is not an answer: the next call asks again
        return undefined;
      },
    );
    per.set(instance, hit);
  }
  return hit;
}

/** A team value as Jira gives it: `{ id, name }` (Data Center), `{ id, title }` (Cloud), or a bare id. */
export function teamOf(value: unknown): Team | undefined {
  if (typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim()))) return { id: String(value).trim(), name: String(value).trim() };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const o = value as Record<string, unknown>;
  const id = typeof o.id === 'number' || typeof o.id === 'string' ? String(o.id).trim() : '';
  if (!id) return undefined;
  const name = [o.name, o.title, o.displayName].find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim() ?? id;
  return { id, name };
}

/** "Falcon Team, from ACME-2084": where a resolved team came from, in plain words. */
export function teamSourceText(t: ResolvedTeam, project?: string): string {
  if (t.source === 'setting') return `${t.name}, from jobs.jira.teams`;
  if (t.from) return `${t.name}, from ${t.from}`;
  return `${t.name}, remembered for ${project ?? 'this project'}`;
}

/** The team `asked` names among `teams`: by id, else by name (any case); a bare number is taken as an id. A name two teams share picks neither: it says so. */
export function pickTeam(teams: readonly Team[], asked: string): Team | { several: Team[] } | undefined {
  const want = asked.trim();
  if (!want) return undefined;
  const byId = teams.find((t) => t.id === want);
  if (byId) return byId;
  const named = teams.filter((t) => t.name.toLowerCase() === want.toLowerCase());
  if (named.length > 1) return { several: named };
  return named[0] ?? (/^\d+$/.test(want) ? { id: want, name: want } : undefined);
}

/** "two teams are called Falcon Team (ids 501, 777): give the id". */
export const sameNameText = (asked: string, several: readonly Team[]): string => `${several.length} teams are called "${asked.trim()}" (ids ${several.map((t) => t.id).join(', ')}): give the id of the one you mean`;

/** The teams of a page of tickets, the most frequent first (a tie: the one seen first, i.e. the most recent in a newest-first search), each with the newest ticket that has it. */
export function rankTeams(issues: readonly JiraRawIssue[], fieldId: string): (Team & { count: number; from: string })[] {
  const seen = new Map<string, Team & { count: number; from: string; first: number }>();
  issues.forEach((issue, n) => {
    const t = teamOf(((issue.fields as Record<string, unknown> | undefined) ?? {})[fieldId]);
    if (!t) return;
    const had = seen.get(t.id);
    if (had) {
      had.count += 1;
      if (had.name === had.id && t.name !== t.id) had.name = t.name;
    } else seen.set(t.id, { ...t, count: 1, from: String(issue.key ?? ''), first: n });
  });
  return [...seen.values()].sort((a, b) => b.count - a.count || a.first - b.first).map(({ first: _first, ...t }) => t);
}

export interface TeamResolverDeps {
  jira: Pick<JiraReadPort, 'fields' | 'search'> & Partial<Pick<JiraReadPort, 'baseUrl'>>;
  /** `jobs.jira.teams`. */
  setting?: () => TeamSetting | undefined;
  memory?: TeamMemory;
  now?: () => number;
  trace?: (line: string) => void;
}

export class TeamResolver {
  private readonly local = new Map<string, Learned>();
  /** The teams in use, per Jira instance (its host). */
  private readonly knownCache = new Map<string, { at: number; teams: Team[] }>();

  constructor(private readonly d: TeamResolverDeps) {}

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  /** The site's Team field, or undefined (none, or the field list could not be read; `strict`: that failure is thrown, so the caller can say it). */
  async field(strict = false): Promise<{ id: string; name: string } | undefined> {
    try {
      const f = teamField(await this.d.jira.fields());
      return f ? { id: f.id, name: f.name } : undefined;
    } catch (err) {
      if (strict) throw err;
      return undefined;
    }
  }

  /** The team a new ticket of `project` gets, or undefined when none is known and none can be derived. Never throws, unless `strict`: then a failed lookup does. */
  async forProject(project: string, strict = false): Promise<ResolvedTeam | undefined> {
    const key = project.trim().toUpperCase();
    if (!key) return undefined;
    // the project's own Jira instance: its field list, its tickets, and its host in the learned mapping
    return forTicket(key, () => this.lookUp(key, strict));
  }

  private async lookUp(key: string, strict: boolean): Promise<ResolvedTeam | undefined> {
    try {
      const set = await this.fromSetting(key);
      if (set) return set;
      const learned = this.learned(key);
      if (learned && (learned.by === 'person' || this.now() - learned.at < DERIVED_TTL_MS)) return { id: learned.id, name: learned.name, source: 'learned', ...(learned.from ? { from: learned.from } : {}) };
      const field = await this.field();
      if (!field) return undefined;
      const page = await this.searchTeams(field, `project = ${key} AND`, 'created', SISTER_SAMPLE);
      const best = page ? rankTeams(page, field.id)[0] : undefined;
      if (!best) return learned ? { id: learned.id, name: learned.name, source: 'learned', ...(learned.from ? { from: learned.from } : {}) } : undefined;
      await this.remember(key, { id: best.id, name: best.name, ...(best.from ? { from: best.from } : {}), by: 'derived', at: this.now() });
      this.d.trace?.(`[jobs-jira] the team of ${key} is ${best.name} (${best.count} of the last ${page!.length} tickets with a team, newest ${best.from})`);
      return { id: best.id, name: best.name, source: 'derived', ...(best.from ? { from: best.from } : {}) };
    } catch (err) {
      this.d.trace?.(`[jobs-jira] the team of ${key} could not be found: ${err instanceof Error ? err.message : String(err)}`);
      if (strict) throw err;
      return undefined;
    }
  }

  /** The teams in use on the instance's recently updated tickets, most frequent first (call it inside `forTicket` for a project's instance). Empty on any failure (`strict`: thrown). */
  async known(strict = false): Promise<Team[]> {
    const host = this.host();
    const hit = this.knownCache.get(host);
    if (hit && this.now() - hit.at < 10 * 60_000) return hit.teams;
    try {
      const field = await this.field(strict);
      if (!field) return [];
      const page = await this.searchTeams(field, '', 'updated', KNOWN_SAMPLE);
      const teams = page ? rankTeams(page, field.id).map(({ id, name }) => ({ id, name })) : [];
      this.knownCache.set(host, { at: this.now(), teams });
      return teams;
    } catch (err) {
      if (strict) throw err;
      return [];
    }
  }

  /** A team named by the person (`pickTeam`) among the teams in use. Throws in words when the name is two teams', or when the teams could not be read. */
  async named(nameOrId: string): Promise<Team | undefined> {
    if (!nameOrId.trim()) return undefined;
    // an id needs no list
    const got = pickTeam(await this.known(!/^\d+$/.test(nameOrId.trim())), nameOrId);
    if (got && 'several' in got) throw new Error(sameNameText(nameOrId, got.several));
    return got;
  }

  /** The person picked this team for a ticket of `project`: it is what the project's next tickets get (until `jobs.jira.teams` says otherwise). */
  async learn(project: string, team: Team, from?: string): Promise<void> {
    const key = project.trim().toUpperCase();
    await forTicket(key, () => this.remember(key, { id: team.id, name: team.name, ...(from ? { from } : {}), by: 'person', at: this.now() })).catch(() => undefined);
  }

  private async fromSetting(project: string): Promise<ResolvedTeam | undefined> {
    const all = this.d.setting?.() ?? {};
    const raw = Object.entries(all).find(([k]) => k.trim().toUpperCase() === project)?.[1];
    const t = teamOf(raw);
    if (!t) return undefined;
    // a bare id in the setting: its name from the teams in use, when it is there
    const name = t.name === t.id && raw !== null && typeof raw !== 'object' ? ((await this.known()).find((k) => k.id === t.id)?.name ?? t.name) : t.name;
    return { id: t.id, name, source: 'setting' };
  }

  private host(): string {
    try {
      return new URL(this.d.jira.baseUrl?.() ?? '').host || 'jira';
    } catch {
      return 'jira';
    }
  }

  private slot(project: string): string {
    return `${this.host()}|${project}`;
  }

  private learned(project: string): Learned | undefined {
    const stored = this.d.memory?.get(MEMORY_KEY);
    const all = stored && typeof stored === 'object' ? (stored as Record<string, Learned>) : {};
    const hit = all[this.slot(project)] ?? this.local.get(this.slot(project));
    return hit && typeof hit.id === 'string' && hit.id ? hit : undefined;
  }

  private async remember(project: string, entry: Learned): Promise<void> {
    this.local.set(this.slot(project), entry);
    if (!this.d.memory) return;
    const stored = this.d.memory.get(MEMORY_KEY);
    const all = stored && typeof stored === 'object' ? { ...(stored as Record<string, Learned>) } : {};
    all[this.slot(project)] = entry;
    await Promise.resolve(this.d.memory.update(MEMORY_KEY, all)).catch(() => undefined);
  }

  /** Tickets with a team, newest first. The field by its `cf[n]` clause; a Jira that refuses that is asked by the field's name. */
  private async searchTeams(field: { id: string; name: string }, scope: string, order: 'created' | 'updated', maxResults: number): Promise<JiraRawIssue[] | undefined> {
    const clauses = [`cf[${field.id.replace(/^customfield_/, '')}]`, `"${field.name.replace(/["\\]/g, '')}"`];
    let last: unknown;
    for (const clause of clauses) {
      try {
        const page = await this.d.jira.search({ jql: `${scope ? `${scope} ` : ''}${clause} is not EMPTY ORDER BY ${order} DESC`, fields: [field.id], maxResults });
        return page.issues;
      } catch (err) {
        last = err;
      }
    }
    throw last;
  }
}

// ---- the process-wide resolver every create path uses (jira/createIssue.ts), configured once by the extension's activation ----------------------------------

let defaults: Omit<TeamResolverDeps, 'jira'> | undefined;
let resolvers = new WeakMap<object, TeamResolver>();

/** Called once at activation (jira/teamVscode.ts): the setting and the memory every create path's resolver reads. Tests leave it unset (no team lookup). */
export function configureTeams(d: Omit<TeamResolverDeps, 'jira'> | undefined): void {
  defaults = d;
  resolvers = new WeakMap();
}

/** The resolver over this Jira port, or undefined when teams are not configured or the port cannot search. */
export function defaultTeamResolver(jira: object): TeamResolver | undefined {
  const port = jira as Partial<TeamResolverDeps['jira']>;
  if (!defaults || typeof port.search !== 'function' || typeof port.fields !== 'function') return undefined;
  let r = resolvers.get(jira);
  if (!r) {
    r = new TeamResolver({ ...defaults, jira: port as TeamResolverDeps['jira'] });
    resolvers.set(jira, r);
  }
  return r;
}
