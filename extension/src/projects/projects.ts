// Projects across several Atlassian/GitHub instances (Alpha and Beta side by side). One entry per project of `jobs.projects` says
// where its tickets, its code and its documentation live:
//   { name, jiraUrl, jiraProjects, board, repos, confluenceUrl, confluenceSpaces }
// Setup builds an entry from three links the person pastes (a Jira board or ticket, a GitHub repository, a Confluence page), see `projectFromLinks`.
// Everything else asks this module which instance a ticket key, a project key, a board or a Confluence space belongs to; the clients route by it.
// The single-instance settings (`jobs.jira.url`, `jobs.jira.projectKey`, `jobs.po.projects`, `jobs.repo`, `jobs.confluence.url`, ...) still work: they
// make the PRIMARY instance, and a project entry naming no address belongs to it. vscode-free.

import { AsyncLocalStorage } from 'node:async_hooks';
import { parseRepoRef } from '../repoRef.js';

export interface ProjectEntry {
  /** What the person calls it ("Acme", "Widget Interaction"). */
  name: string;
  /** The Jira address with any context path (`https://alpha.example.net/jira`, `https://jira.beta.example.net`). Empty: the primary Jira. */
  jiraUrl: string;
  /** The Jira project keys of this project (`ACME`, `WIDG`). */
  jiraProjects: string[];
  /** The Jira board (`rapidView`), 0 when none. */
  board: number;
  /** `host/owner/name` of the project's repositories. */
  repos: string[];
  /** The Confluence address with any context path. Empty: the primary Confluence. */
  confluenceUrl: string;
  confluenceSpaces: string[];
}

/** What the legacy single-instance settings say (the primary instance). */
export interface LegacySettings {
  jiraUrl?: string;
  jiraProjectKey?: string;
  poProjects?: readonly string[];
  boardId?: number;
  repo?: string;
  routingRepos?: readonly string[];
  confluenceUrl?: string;
  confluenceSpaces?: readonly string[];
}

const KEY = /^[A-Z][A-Z0-9_]{1,19}$/;
const ISSUE = /^([A-Z][A-Z0-9_]{1,19})-\d{1,9}$/;

/** `https://host/jira/` and `https://host/jira/rest/api/2` both give `https://host/jira` (lower-cased host, no trailing slash). */
export function normalizeInstanceUrl(raw: string | undefined): string {
  const t = (raw ?? '').trim().replace(/\/+$/, '').replace(/\/rest\/.*$/i, '').replace(/\/+$/, '');
  if (!t) return '';
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

/** The host of an instance address, lower case; '' when it is not one. */
export function hostOf(url: string): string {
  try {
    return new URL(normalizeInstanceUrl(url)).host;
  } catch {
    return '';
  }
}

export const projectOfIssueKey = (key: string): string | undefined => ISSUE.exec(key.trim().toUpperCase())?.[1];

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(str).filter(Boolean) : typeof v === 'string' && v.trim() ? v.split(/[\s,]+/).filter(Boolean) : []);

/** One entry of `jobs.projects` as the person (or the wizard) wrote it; junk is dropped, never thrown. */
export function readProjectEntry(raw: unknown): ProjectEntry | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const jiraProjects = [...new Set(strs(o.jiraProjects ?? o.jiraProject).map((k) => k.toUpperCase()).filter((k) => KEY.test(k)))];
  const repos = [...new Set(strs(o.repos ?? o.repo).filter((r) => parseRepoRef(r) !== undefined))];
  const board = Math.trunc(Number(o.board ?? 0));
  const entry: ProjectEntry = {
    name: str(o.name) || jiraProjects[0] || repos[0] || '',
    jiraUrl: normalizeInstanceUrl(str(o.jiraUrl)),
    jiraProjects,
    board: Number.isFinite(board) && board > 0 ? board : 0,
    repos,
    confluenceUrl: normalizeInstanceUrl(str(o.confluenceUrl)),
    confluenceSpaces: [...new Set(strs(o.confluenceSpaces ?? o.confluenceSpace))],
  };
  return entry.jiraProjects.length || entry.repos.length || entry.confluenceSpaces.length || entry.board ? entry : undefined;
}

export function readProjects(raw: unknown): ProjectEntry[] {
  return (Array.isArray(raw) ? raw : []).map(readProjectEntry).filter((e): e is ProjectEntry => e !== undefined);
}

// ------------------------------------------------------------------------------------------------------------------- links

export interface JiraLink {
  baseUrl: string;
  board?: number;
  projectKey?: string;
  issueKey?: string;
}

/** The address up to the first segment that is Jira's own (`/secure`, `/browse`, `/projects`, `/rest`, ...): that is the context path. */
const JIRA_APP = /\/(secure|browse|projects|issues|rest|plugins|software|servicedesk|login\.jsp|dashboard\.jspa)(\/|$|\?)/i;

/** A Jira board, backlog, ticket or project link: `.../secure/RapidBoard.jspa?rapidView=90305&selectedIssue=WIDG-728809`, `.../browse/ACME-12`. */
export function parseJiraLink(link: string): JiraLink | undefined {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return undefined;
  }
  if (!/^https?:$/.test(u.protocol)) return undefined;
  const path = u.pathname;
  const m = JIRA_APP.exec(path);
  const ctx = (m ? path.slice(0, m.index) : path).replace(/\/+$/, '');
  const out: JiraLink = { baseUrl: `${u.protocol}//${u.host.toLowerCase()}${ctx}` };
  const board = Number(u.searchParams.get('rapidView') ?? /\/boards\/(\d+)/.exec(path)?.[1] ?? NaN);
  if (Number.isInteger(board) && board > 0) out.board = board;
  const issue = (u.searchParams.get('selectedIssue') ?? /\/browse\/([A-Za-z][A-Za-z0-9_]*-\d+)/.exec(path)?.[1] ?? '').toUpperCase();
  if (ISSUE.test(issue)) {
    out.issueKey = issue;
    out.projectKey = projectOfIssueKey(issue);
  }
  const project = (u.searchParams.get('projectKey') ?? /\/(?:projects|browse)\/([A-Za-z][A-Za-z0-9_]{1,19})(?:\/|$)/.exec(path)?.[1] ?? '').toUpperCase();
  if (!out.projectKey && KEY.test(project)) out.projectKey = project;
  return out;
}

export interface ConfluenceLink {
  baseUrl: string;
  spaceKey?: string;
  pageId?: string;
  title?: string;
}

const CONFLUENCE_APP = /\/(pages|display|spaces|rest|plugins|x|dashboard\.action|login\.action)(\/|$|\?)/i;

/** A Confluence page or space link: `.../pages/viewpage.action?spaceKey=widgets&title=...`, `.../display/KEY/Title`, `.../spaces/KEY/pages/123/...`. */
export function parseConfluenceLink(link: string): ConfluenceLink | undefined {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    return undefined;
  }
  if (!/^https?:$/.test(u.protocol)) return undefined;
  const path = u.pathname;
  const m = CONFLUENCE_APP.exec(path);
  // Cloud keeps everything under /wiki: that stays part of the address.
  const ctx = (m ? path.slice(0, m.index) : path).replace(/\/+$/, '');
  const out: ConfluenceLink = { baseUrl: `${u.protocol}//${u.host.toLowerCase()}${ctx}` };
  const space = u.searchParams.get('spaceKey') ?? /\/(?:display|spaces)\/([^/?#]+)/.exec(path)?.[1] ?? u.searchParams.get('key');
  if (space && /^~?[A-Za-z0-9_.-]{1,255}$/.test(space)) out.spaceKey = space;
  const pageId = u.searchParams.get('pageId') ?? /\/pages\/(\d+)/.exec(path)?.[1];
  if (pageId && /^\d+$/.test(pageId)) out.pageId = pageId;
  const display = /\/display\/[^/]+\/([^/?#]+)/.exec(path)?.[1];
  const title = u.searchParams.get('title') ?? (display ? decodeURIComponent(display).replace(/\+/g, ' ') : undefined);
  if (title) out.title = title;
  return out;
}

/** `https://beta-github.example.net/widgets/widget-app/tree/main` gives `beta-github.example.net/widgets/widget-app`. */
export function parseGithubLink(link: string): string | undefined {
  const t = link.trim();
  const url = /^https?:\/\/([^/]+)\/([^/?#]+)\/([^/?#]+)/i.exec(t);
  const ref = parseRepoRef(url ? `https://${url[1]}/${url[2]}/${url[3]}` : t);
  return ref ? `${ref.host}/${ref.owner}/${ref.repo}` : undefined;
}

export interface ProjectLinks {
  name?: string;
  jira?: string;
  /** One or more repository links (a project often has several). */
  github?: string | readonly string[];
  confluence?: string;
}

export interface ParsedProject {
  entry: ProjectEntry;
  /** What could not be read from the links, in words (for the setup question). */
  missing: string[];
  /** The Confluence page the link named (its space is looked up when the link names only the page). */
  confluencePage?: ConfluenceLink;
}

/** The project entry the pasted links make. The Jira project key may still be missing (a board link without `selectedIssue`): the
 * caller asks the board (`GET /rest/agile/1.0/board/{id}/project`) or the person. */
export function projectFromLinks(links: ProjectLinks): ParsedProject {
  const missing: string[] = [];
  const jira = links.jira ? parseJiraLink(links.jira) : undefined;
  if (links.jira && !jira) missing.push(`the Jira link is not an address (${links.jira})`);
  const githubList: readonly string[] = typeof links.github === 'string' ? [links.github] : (links.github ?? []);
  const repos = githubList.map((g) => ({ g, r: parseGithubLink(g) }));
  for (const bad of repos.filter((x) => !x.r)) missing.push(`the GitHub link does not name a repository (${bad.g})`);
  const confluence = links.confluence ? parseConfluenceLink(links.confluence) : undefined;
  if (links.confluence && !confluence) missing.push(`the Confluence link is not an address (${links.confluence})`);
  if (jira && !jira.projectKey) missing.push('the Jira project key (the board link names no ticket)');
  if (confluence && !confluence.spaceKey) missing.push('the Confluence space (the link names a page id only)');
  const entry: ProjectEntry = {
    name: links.name?.trim() || jira?.projectKey || repos.find((x) => x.r)?.r?.split('/').pop() || '',
    jiraUrl: jira ? normalizeInstanceUrl(jira.baseUrl) : '',
    jiraProjects: jira?.projectKey ? [jira.projectKey] : [],
    board: jira?.board ?? 0,
    repos: [...new Set(repos.map((x) => x.r).filter((r): r is string => !!r))],
    confluenceUrl: confluence ? normalizeInstanceUrl(confluence.baseUrl) : '',
    confluenceSpaces: confluence?.spaceKey ? [confluence.spaceKey] : [],
  };
  return { entry, missing, ...(confluence && (confluence.pageId || confluence.title) ? { confluencePage: confluence } : {}) };
}

/** The list with `entry` added, or merged into the entry of the same name, or of the same Jira instance and project. */
export function upsertProject(list: readonly ProjectEntry[], entry: ProjectEntry): ProjectEntry[] {
  const same = (p: ProjectEntry): boolean =>
    (p.name !== '' && p.name.toLowerCase() === entry.name.toLowerCase()) || (p.jiraUrl === entry.jiraUrl && p.jiraProjects.some((k) => entry.jiraProjects.includes(k)));
  const i = list.findIndex(same);
  if (i < 0) return [...list, entry];
  const old = list[i]!;
  const merged: ProjectEntry = {
    name: entry.name || old.name,
    jiraUrl: entry.jiraUrl || old.jiraUrl,
    jiraProjects: [...new Set([...old.jiraProjects, ...entry.jiraProjects])],
    board: entry.board || old.board,
    repos: [...new Set([...old.repos, ...entry.repos])],
    confluenceUrl: entry.confluenceUrl || old.confluenceUrl,
    confluenceSpaces: [...new Set([...old.confluenceSpaces, ...entry.confluenceSpaces])],
  };
  return list.map((p, n) => (n === i ? merged : p));
}

/**
 * The addresses `entry` would CHANGE on the project it merges into (upsertProject keeps the old address only when the new one is empty).
 * The approval card says each as "replaces <old> with <new>", so a moved Jira or Confluence address is never a silent merge.
 */
export function projectAddressChanges(list: readonly ProjectEntry[], entry: ProjectEntry): { project: string; what: 'Jira' | 'Confluence'; old: string; next: string }[] {
  const merged = upsertProject(list, entry);
  const old = list.find((p) => !merged.includes(p));
  const now = merged.find((p) => !list.includes(p));
  if (!old || !now) return [];
  const out: { project: string; what: 'Jira' | 'Confluence'; old: string; next: string }[] = [];
  if (old.jiraUrl && now.jiraUrl !== old.jiraUrl) out.push({ project: old.name, what: 'Jira', old: old.jiraUrl, next: now.jiraUrl });
  if (old.confluenceUrl && now.confluenceUrl !== old.confluenceUrl) out.push({ project: old.name, what: 'Confluence', old: old.confluenceUrl, next: now.confluenceUrl });
  return out;
}

/** The entry as it is saved in `jobs.projects` (empty parts left out). */
export function projectToSetting(p: ProjectEntry): Record<string, unknown> {
  return {
    name: p.name,
    ...(p.jiraUrl ? { jiraUrl: p.jiraUrl } : {}),
    ...(p.jiraProjects.length ? { jiraProjects: p.jiraProjects } : {}),
    ...(p.board ? { board: p.board } : {}),
    ...(p.repos.length ? { repos: p.repos } : {}),
    ...(p.confluenceUrl ? { confluenceUrl: p.confluenceUrl } : {}),
    ...(p.confluenceSpaces.length ? { confluenceSpaces: p.confluenceSpaces } : {}),
  };
}

// ------------------------------------------------------------------------------------------------------------------- the map

/**
 * Which instance a ticket, a project, a board or a space belongs to. Built from `jobs.projects` and the legacy settings, read through
 * functions so a changed setting is used by the next call. What a search learns (a project only instance B answered for) is remembered.
 */
export class ProjectMap {
  private readonly learnedProjects = new Map<string, string>();
  private readonly learnedBoards = new Map<string, string>();

  constructor(
    private readonly projects: () => readonly ProjectEntry[],
    private readonly legacy: () => LegacySettings,
  ) {}

  /** The primary Jira: `jobs.jira.url`, else the first project's. */
  primaryJira(): string {
    return normalizeInstanceUrl(this.legacy().jiraUrl) || this.projects().find((p) => p.jiraUrl)?.jiraUrl || '';
  }

  primaryConfluence(): string {
    return normalizeInstanceUrl(this.legacy().confluenceUrl) || this.projects().find((p) => p.confluenceUrl)?.confluenceUrl || '';
  }

  /** Every project. The legacy settings make one more, first, for the project keys no entry of the primary Jira lists. */
  all(): ProjectEntry[] {
    const primary = this.primaryJira();
    const primaryWiki = this.primaryConfluence();
    const list = this.projects().map((p) => ({ ...p, jiraUrl: p.jiraUrl || primary, confluenceUrl: p.confluenceUrl || primaryWiki }));
    const l = this.legacy();
    const keys = [...new Set([l.jiraProjectKey ?? '', ...(l.poProjects ?? [])].map((k) => k.trim().toUpperCase()).filter((k) => KEY.test(k)))];
    const covered = new Set(list.filter((p) => p.jiraUrl === primary).flatMap((p) => p.jiraProjects));
    const fresh = keys.filter((k) => !covered.has(k));
    if (fresh.length === 0) return list;
    const repos = [...new Set([l.repo ?? '', ...(l.routingRepos ?? [])].map((r) => r.trim()).filter((r) => parseRepoRef(r) !== undefined))];
    const legacyEntry: ProjectEntry = {
      name: fresh[0]!,
      jiraUrl: primary,
      jiraProjects: fresh,
      board: l.boardId && l.boardId > 0 ? l.boardId : 0,
      repos,
      confluenceUrl: primaryWiki,
      confluenceSpaces: [...(l.confluenceSpaces ?? [])],
    };
    return [legacyEntry, ...list];
  }

  /** Every Jira instance, the primary first. */
  jiraInstances(): string[] {
    return [...new Set([this.primaryJira(), ...this.all().map((p) => p.jiraUrl)].filter(Boolean))];
  }

  confluenceInstances(): string[] {
    return [...new Set([this.primaryConfluence(), ...this.all().map((p) => p.confluenceUrl)].filter(Boolean))];
  }

  byProjectKey(projectKey: string): ProjectEntry | undefined {
    const k = projectKey.trim().toUpperCase();
    return this.all().find((p) => p.jiraProjects.includes(k));
  }

  byIssueKey(issueKey: string): ProjectEntry | undefined {
    const p = projectOfIssueKey(issueKey);
    return p ? this.byProjectKey(p) : undefined;
  }

  /** The Jira instance of a project key; a project only a search found is remembered there. */
  jiraOfProject(projectKey: string): string | undefined {
    const k = projectKey.trim().toUpperCase();
    return this.byProjectKey(k)?.jiraUrl || this.learnedProjects.get(k);
  }

  jiraOfIssue(issueKey: string): string | undefined {
    const p = projectOfIssueKey(issueKey);
    return p ? this.jiraOfProject(p) : undefined;
  }

  jiraOfBoard(board: number): string | undefined {
    return this.all().find((p) => p.board === board)?.jiraUrl || this.learnedBoards.get(String(board));
  }

  /** The instance whose address has this host; undefined for a host J.O.B.S does not know (it never sends a token there). */
  jiraOfHost(host: string): string | undefined {
    const h = host.toLowerCase();
    return this.jiraInstances().find((u) => hostOf(u) === h);
  }

  confluenceOfSpace(space: string): string | undefined {
    const s = space.trim().toLowerCase();
    return this.all().find((p) => p.confluenceSpaces.some((x) => x.toLowerCase() === s))?.confluenceUrl || undefined;
  }

  confluenceOfHost(host: string): string | undefined {
    const h = host.toLowerCase();
    return this.confluenceInstances().find((u) => hostOf(u) === h);
  }

  /** The Confluence of a ticket's project (its documentation). */
  confluenceOfIssue(issueKey: string): string | undefined {
    return this.byIssueKey(issueKey)?.confluenceUrl || undefined;
  }

  /** The Confluence spaces of a ticket's project. */
  spacesOfIssue(issueKey: string): string[] {
    return this.byIssueKey(issueKey)?.confluenceSpaces ?? [];
  }

  /** The repositories of a ticket's project: empty when its project names none. */
  reposOfIssue(issueKey: string): string[] {
    return this.byIssueKey(issueKey)?.repos ?? [];
  }

  /** Every Jira project key J.O.B.S knows, in order. */
  jiraProjectKeys(): string[] {
    return [...new Set(this.all().flatMap((p) => p.jiraProjects))];
  }

  /** The project keys of `jobs.projects` alone (the legacy settings left out). */
  configuredProjectKeys(): string[] {
    return [...new Set(this.projects().flatMap((p) => p.jiraProjects))];
  }

  learnProject(projectKey: string, jiraUrl: string): void {
    const k = projectKey.trim().toUpperCase();
    if (KEY.test(k) && jiraUrl && !this.byProjectKey(k)) this.learnedProjects.set(k, normalizeInstanceUrl(jiraUrl));
  }

  learnBoard(board: number, jiraUrl: string): void {
    if (Number.isInteger(board) && board > 0 && jiraUrl && !this.all().some((p) => p.board === board)) this.learnedBoards.set(String(board), normalizeInstanceUrl(jiraUrl));
  }
}

// --------------------------------------------------------------------------------------------------- the one map, the scope

let current: ProjectMap | undefined;

/** The window's one map (the host sets it at activation; a test sets its own). Without one, everything is the single instance of old. */
export function setProjectMap(map: ProjectMap | undefined): void {
  current = map;
}

export function projectMap(): ProjectMap | undefined {
  return current;
}

const scope = new AsyncLocalStorage<string>();

/** Runs `fn` on behalf of a ticket (or a project key): a Jira or Confluence call inside it with nothing else to route by goes to that ticket's instance. */
export function forTicket<T>(keyOrProject: string | undefined, fn: () => T): T {
  const k = (keyOrProject ?? '').trim().toUpperCase();
  return k ? scope.run(k, fn) : fn();
}

/** The ticket (or project key) the current call runs for, if any. */
export function ticketInScope(): string | undefined {
  return scope.getStore();
}
