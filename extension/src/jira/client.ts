// J.O.B.S's own Jira client: REST API v2 (Jira Data Center / Server; Cloud also answers v2) over the shared HTTP layer
// (`github/http.ts`: proxy, CA, retries, "web page instead of JSON"). No Go binary, no MCP. vscode-free.
//
// What came from jira-cli (ankitpokhrel/jira-cli, MIT, Copyright (c) 2022 Ankit Pokhrel: see THIRD-PARTY-NOTICES) and was ported:
//   endpoints and request shapes of pkg/jira (search `GET /search?jql&startAt&maxResults`, `/issue/{key}`, `/issue/{key}/transitions`,
//   `/myself`, `/project`, `/serverInfo`, `/field`), bearer PAT and basic auth (client.go `request`), the `Errors` body, the paging
//   loop idea. Written fresh: `fields=` on search and issue, POST search for a long JQL, the credential chain and live reset, the
//   "HTML not JSON" and "200 that is not JSON" diagnoses, the CAPTCHA and expired-PAT sentences, the browse URL and Markdown description.
// The writes (transition, assign, comment, edit, create, worklog) are in the second half of this class: ported from jira-cli the bodies of
// transition (`transition.id` + `update.comment[].add.body`), assign (`PUT /assignee {name}`), comment, edit (`update.<field>[].set`), create
// and worklog; written fresh the name -> id resolution per ticket, the Markdown -> wiki step, the provenance marker in wiki format on every
// text, the no-retry rule and the Jira `started` format.

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { CredentialChain } from '../github/credentials.js';
import { EpisodeReporter } from '../github/episodes.js';
import { HttpClient, isProxyBlock, looksLikeHtml, type HttpResponse } from '../github/http.js';
import { assertRunId, markWrite } from '../provenance/index.js';
import { JiraApiError, JiraAuthError, JiraCaptchaError, JiraForbiddenError, JiraHtmlError, JiraNotConfigured, JiraNotJsonError, parseErrorBody, UnknownTransitionError } from './errors.js';
import { attachmentSkip, DEFAULT_ATTACHMENT_MAX_BYTES, DEFAULT_MAX_COMMENTS, RESEARCH_FIELDS, researchFromIssue, type JiraAttachment, type JiraResearchContext } from './research.js';
import { markdownToWiki } from './markdownToWiki.js';
import { assertNoSpend } from '../itsm/spendGuard.js';
import { emojiIdsOf, REACTION_ADD_BEST_GUESS, REACTION_EMOJIS_PATH } from './reactions.js';
import type { JiraBoardConfig, JiraBoardRef, JiraCreateInput, JiraField, JiraPort, JiraPriority, JiraProject, JiraRawIssue, JiraSearchPage, JiraSearchQuery, JiraServerInfo, JiraTransition, JiraUser, JiraWrite } from './types.js';
import { wikiToMarkdown } from './wikiToMarkdown.js';
import { hostOf, projectMap, projectOfIssueKey, ticketInScope, type ProjectMap } from '../projects/projects.js';

export const TICKET_KEY = /^[A-Za-z][A-Za-z0-9_]*-\d{1,9}$/;
/** Longest encoded URL a search is sent as a GET with; a longer JQL goes by POST (proxies and servers cap the request line). */
const MAX_GET_URL = 4000;
const PAGE = 100;
/** How many of a ticket's newest comments are read to tell whether a text was posted already. */
const POSTED_SCAN = 100;
/** The same text posted within this long ago is a repeat; an older one is a deliberate new post (unless it is the newest J.O.B.S comment). */
export const REPEAT_WINDOW_MS = 10 * 60_000;
/** Comments being posted now, by ticket and text hash, for the whole process: any two clients asking the same text at once send it once. */
const POSTING = new Map<string, Promise<void>>();
/** A comment's text for comparison: the provenance marker and whitespace aside. */
const commentText = (body: string): string => body.replace(MARKER_TAIL, '').replace(/\s+/g, ' ').trim();

const MARKER_TAIL = /\n*(?:-{3,}\n)?_?Written by J\.O\.B\.S — run [A-Za-z0-9_.-]{1,64}_?\s*$/;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export interface JiraClientOptions {
  http: HttpClient;
  credentials: CredentialChain;
  /** Read at each call, so a changed `jobs.jira.url` is used by the next one. */
  baseUrl: () => string | undefined;
  /** A login name: with it the token is sent as basic auth (Cloud API token, Server password); without it, as a Bearer PAT. */
  user?: () => string | undefined;
  /** For the trace: where the credential came from, never the token. */
  trace?: (line: string) => void;
  /** The the maintainers report per episode of trouble (the factory shares it with the HTTP layer). Default: its own, reporting through the host's sink. */
  episodes?: EpisodeReporter;
  /** The clock of the comment dedupe window (tests). Default: Date.now. */
  now?: () => number;
  /** Which Jira instance a ticket, a project or a board belongs to (several instances: Alpha and Beta). Default: the window's map; none means one instance. */
  route?: () => ProjectMap | undefined;
  /** The login name for basic auth on one instance (by host); absent or empty: `user` for the primary, a Bearer PAT elsewhere. */
  userFor?: (host: string) => string | undefined;
}

/** The ticket keys, project keys or board a request names (its path and body), in the order they decide the instance. */
export function requestTargets(path: string, body?: unknown): { issue?: string; project?: string; board?: number } {
  const issue = /\/issue\/([A-Za-z][A-Za-z0-9_]*-\d+)/.exec(path)?.[1];
  if (issue) return { issue: issue.toUpperCase() };
  const project = /\/project\/([A-Za-z][A-Za-z0-9_]{1,19})(?:\/|$|\?)/.exec(path)?.[1] ?? /[?&]projectKeyOrId=([A-Za-z][A-Za-z0-9_]{1,19})(?:&|$)/.exec(path)?.[1];
  if (project) return { project: project.toUpperCase() };
  const board = /\/rest\/agile\/1\.0\/board\/(\d+)/.exec(path)?.[1];
  if (board) return { board: Number(board) };
  const b = obj(body);
  const first = arr(b.issues).map(str)[0] || str(obj(b.inwardIssue).key) || str(obj(b.outwardIssue).key);
  if (first) return { issue: first.toUpperCase() };
  const created = str(obj(obj(b.fields).project).key) || (typeof b.project === 'string' ? b.project : '');
  if (created) return { project: created.toUpperCase() };
  return {};
}

const PROJECT_LIST = /\bproject\s*(?:=|\bin\b)\s*(\([^)]*\)|"[^"]*"|'[^']*'|[A-Za-z][A-Za-z0-9_]*)/gi;
const KEY_LIST = /\b(?:key|issuekey|issue|id)\s*(?:=|\bin\b)\s*(\([^)]*\)|"[^"]*"|[A-Za-z][A-Za-z0-9_]*-\d+)/gi;
const listItems = (raw: string): string[] => raw.replace(/^\(|\)$/g, '').split(',').map((x) => x.trim().replace(/^["']|["']$/g, '').toUpperCase()).filter(Boolean);

/** The project keys a JQL names in `project = X` / `project in (...)` and through `key in (...)`. Empty: it names none (a fan-out). */
export function jqlProjects(jql: string): string[] {
  const out = new Set<string>();
  for (const m of jql.matchAll(PROJECT_LIST)) for (const k of listItems(m[1]!)) out.add(k);
  for (const m of jql.matchAll(KEY_LIST)) for (const k of listItems(m[1]!)) { const p = projectOfIssueKey(k); if (p) out.add(p); }
  return [...out];
}

/** The JQL for one instance: in `project in (...)` and `key in (...)` lists only what that instance holds. Undefined: nothing of it is left. */
export function jqlForInstance(jql: string, keep: (project: string) => boolean): string | undefined {
  let empty = false;
  const narrow = (re: RegExp, toProject: (item: string) => string | undefined) => (whole: string, list: string): string => {
    if (!list.startsWith('(')) return whole;
    const items = listItems(list).filter((i) => { const p = toProject(i); return p === undefined || keep(p); });
    if (items.length === 0) { empty = true; return whole; }
    return whole.replace(list, `(${items.join(', ')})`);
  };
  const out = jql
    .replace(PROJECT_LIST, narrow(PROJECT_LIST, (i) => i))
    .replace(KEY_LIST, narrow(KEY_LIST, (i) => projectOfIssueKey(i)));
  return empty ? undefined : out;
}

/** `https://host/jira/` and `https://host/jira/rest/api/2` both give `https://host/jira`. */
export function normalizeBaseUrl(raw: string | undefined): string {
  const t = (raw ?? '').trim().replace(/\/+$/, '').replace(/\/rest\/api\/\d+(\/.*)?$/i, '').replace(/\/+$/, '');
  return t;
}

export function checkTicketKey(key: string): string {
  if (!TICKET_KEY.test(key)) throw new Error(`'${key}' is not a ticket key like ABC-123`);
  return key.toUpperCase();
}

/** Every string inside a JSON body, one per line (for the spend guard). */
const NL = String.fromCharCode(10);
function strings(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(strings).join(NL);
  if (v && typeof v === 'object') return Object.values(v as Record<string, unknown>).map(strings).join(NL);
  return '';
}

export class JiraClient implements JiraPort {
  /** Per instance (its address), so a Beta field id is never looked up in Alpha's list. */
  private readonly fieldCache = new Map<string, JiraField[]>();
  private readonly priorityCache = new Map<string, JiraPriority[]>();
  private readonly episodes: EpisodeReporter;
  /** The instance a fan-out search or an attachment read is pinned to for its own calls. */
  private readonly pinned = new AsyncLocalStorage<string>();
  constructor(protected readonly o: JiraClientOptions) {
    this.episodes = o.episodes ?? new EpisodeReporter('jira');
  }

  private map(): ProjectMap | undefined {
    return (this.o.route ?? projectMap)();
  }

  /** The primary Jira: `jobs.jira.url`, else the first project's. */
  private primary(): string {
    return normalizeBaseUrl(this.o.baseUrl()) || normalizeBaseUrl(this.map()?.primaryJira());
  }

  /** The instance of a ticket key, a project key, a board number or an address J.O.B.S knows; undefined when none says. */
  instanceOf(at: string | number): string | undefined {
    const m = this.map();
    if (typeof at === 'number') return m?.jiraOfBoard(at);
    const t = at.trim();
    if (/^https?:\/\//i.test(t)) {
      const host = hostOf(t);
      return host === hostOf(this.primary()) ? this.primary() : m?.jiraOfHost(host);
    }
    if (!m) return undefined;
    return projectOfIssueKey(t) ? m.jiraOfIssue(t) : m.jiraOfProject(t);
  }

  /** Every Jira instance, the primary first. */
  instances(): string[] {
    const primary = this.primary();
    return [...new Set([primary, ...(this.map()?.jiraInstances() ?? [])].map(normalizeBaseUrl).filter(Boolean))];
  }

  /**
   * The Jira address. with `at` (a ticket key, a project key, a board), the instance it belongs to; without, the instance of the call in
   * progress (a pinned search, the ticket the work runs for), else the primary. The browse link of a ticket is `${baseUrl(key)}/browse/${key}`.
   */
  baseUrl(at?: string | number): string {
    if (at !== undefined) return normalizeBaseUrl(this.instanceOf(at)) || this.baseUrl();
    const pinned = this.pinned.getStore();
    if (pinned) return pinned;
    const scoped = ticketInScope();
    return (scoped && normalizeBaseUrl(this.instanceOf(scoped))) || this.primary();
  }

  /** Runs `fn` with every call of this client going to `base` (one instance of a fan-out). */
  private on<T>(base: string, fn: () => Promise<T>): Promise<T> {
    return this.pinned.run(base, fn);
  }

  /** The address, a new token or sign-in, or a changed user: forget what was remembered (stage L calls this). */
  reset(): void {
    this.o.credentials.reset();
    this.fieldCache.clear();
    this.priorityCache.clear();
    this.statusCache.clear();
  }

  sourceOf(): string | undefined {
    const base = this.primary();
    return base ? this.o.credentials.sourceOf(new URL(base).host) : undefined;
  }

  /** The instance a request goes to: what its path or body names, else the call in progress, else the primary. */
  private routeOf(path: string, body: unknown): string {
    const pinned = this.pinned.getStore();
    if (pinned) return pinned;
    const t = requestTargets(path, body);
    const named = t.issue ?? t.project ?? t.board;
    return (named !== undefined && normalizeBaseUrl(this.instanceOf(named))) || this.baseUrl();
  }

  // ------------------------------------------------------------------------------------------------------------------ transport

  /** One authorised call; a 401 asks the credential sources again once. Resolves to the parsed JSON (undefined for an empty body). */
  protected async call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown, opts: { write?: boolean; raw?: boolean; site?: boolean; form?: { bytes: Uint8Array; boundary: string } } = {}): Promise<unknown> {
    // B3 hardline (Enforce): no spend and no remaining budget in any Jira write: a comment, a description, a summary, a field, a transition's note.
    // The marked texts are also checked in markWrite; this covers the unmarked ones too (summary, fields, resolution).
    if (opts.write && body !== undefined) assertNoSpend({ 'Jira write': strings(body) });
    const base = this.routeOf(path, body);
    if (!base) throw new JiraNotConfigured('url');
    if (!/^https?:\/\//i.test(base)) throw new Error(`The Jira address must start with https:// (or http://): "${base}". Check jobs.jira.url.`);
    const host = new URL(base).host;
    const url = opts.site ? `${base}${path}` : `${base}/rest/api/2${path}`;
    for (let pass = 0; ; pass++) {
      const cred = await this.o.credentials.resolve(host);
      if (!cred) {
        this.episodes.file('access', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'no-credential' });
        throw new JiraNotConfigured('token');
      }
      const user = (base === this.primary() ? this.o.user?.() : this.o.userFor?.(host))?.trim();
      const authorization = user ? `Basic ${Buffer.from(`${user}:${cred.token}`).toString('base64')}` : `Bearer ${cred.token}`;
      const res = await this.o.http.request({
        method,
        url,
        headers: { authorization, accept: opts.raw ? '*/*' : 'application/json', 'x-atlassian-token': 'no-check', ...(opts.form ? { 'content-type': `multipart/form-data; boundary=${opts.form.boundary}` } : body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(opts.form ? { bytes: opts.form.bytes } : body !== undefined ? { body: JSON.stringify(body) } : {}),
        // A write that was perhaps applied must never be sent twice by a retry.
        ...(opts.write ? { retries: 0 } : {}),
      });
      if (res.status === 401 && !looksLikeHtml(res)) {
        this.o.trace?.(`[jobs-jira] ${host} refused the credential from ${cred.source} (401)`);
        if (res.headers['x-authentication-denied-reason']?.toUpperCase().includes('CAPTCHA')) {
          this.episodes.file('access', { outcome: 'gave-up', attempts: pass + 1, via: 'none', stage: 'captcha', sample: 'HTTP 401', subject: cred.source });
          throw new JiraCaptchaError(host);
        }
        if (pass === 0 && (await this.o.credentials.refresh(host, cred))) {
          this.episodes.file('access', { outcome: 'recovered', attempts: 2, via: 'next-source', stage: 'refused', sample: 'HTTP 401', subject: cred.source });
          continue;
        }
        this.o.credentials.invalidate(host);
        this.episodes.file('access', { outcome: 'gave-up', attempts: pass + 1, via: 'none', stage: 'refused', sample: 'HTTP 401', subject: cred.source });
        throw new JiraAuthError(host);
      }
      if (opts.raw) return this.interpretRaw(res, host, `${method} ${path.split('?')[0]}`);
      return this.interpret(res, host, `${method} ${path.split('?')[0]}`);
    }
  }

  /** A download: the body as text, whatever it is. Only the failures are diagnosed (a login page where a file was expected is an HTML error). */
  private interpretRaw(res: HttpResponse, host: string, what: string): string {
    if (res.status >= 200 && res.status < 300 && !isProxyBlock(res)) {
      this.episodes.settle();
      return res.text;
    }
    if (isProxyBlock(res)) {
      this.episodes.file('html', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'proxy-or-login', sample: `HTTP ${res.status}` });
      throw new JiraHtmlError(host, res.status);
    }
    if (res.status === 403) {
      this.episodes.file('access', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'permission', sample: 'HTTP 403' });
      throw new JiraForbiddenError(host, describe(res.text));
    }
    throw new JiraApiError(res.status, parseErrorBody(res.text), what);
  }

  private interpret(res: HttpResponse, host: string, what: string): unknown {
    if (res.status >= 200 && res.status < 300 && res.text.trim() === '') {
      this.episodes.settle(); // 204: nothing to read, whatever the headers say
      return undefined;
    }
    if (isProxyBlock(res)) {
      this.episodes.file('html', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'proxy-or-login', sample: `HTTP ${res.status}` });
      throw new JiraHtmlError(host, res.status);
    }
    if (res.status === 403) {
      this.episodes.file('access', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'permission', sample: 'HTTP 403' });
      throw new JiraForbiddenError(host, describe(res.text));
    }
    if (res.status < 200 || res.status >= 300) throw new JiraApiError(res.status, parseErrorBody(res.text), what);
    if (res.text.trim() === '') return undefined;
    try {
      const parsed = JSON.parse(res.text) as unknown;
      this.episodes.settle();
      return parsed;
    } catch {
      this.episodes.file('html', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'not-json', sample: `HTTP ${res.status}` });
      throw new JiraNotJsonError(host, res.status, res.text);
    }
  }

  // ------------------------------------------------------------------------------------------------------------------- reads

  async serverInfo(): Promise<JiraServerInfo> {
    const v = obj(await this.call('GET', '/serverInfo'));
    return { version: str(v.version), deploymentType: str(v.deploymentType), ...(str(v.baseUrl) ? { baseUrl: str(v.baseUrl) } : {}) };
  }

  async myself(): Promise<JiraUser> {
    const v = obj(await this.call('GET', '/myself'));
    return { name: str(v.name) || str(v.accountId), displayName: str(v.displayName), ...(str(v.emailAddress) ? { email: str(v.emailAddress) } : {}), ...(str(v.key) ? { key: str(v.key) } : {}) };
  }

  async projectComponents(projectKey: string): Promise<string[]> {
    if (!/^[A-Za-z][A-Za-z0-9_]{1,19}$/.test(projectKey)) throw new Error(`'${projectKey}' is not a Jira project key like ABC`);
    return arr(await this.call('GET', `/project/${encodeURIComponent(projectKey)}/components`))
      .map((c) => str(obj(c).name))
      .filter(Boolean);
  }

  async projects(): Promise<JiraProject[]> {
    return arr(await this.call('GET', '/project'))
      .map((p) => ({ key: str(obj(p).key), name: str(obj(p).name) }))
      .filter((p) => p.key);
  }

  /** Every field of the site (custom ones included): read once, remembered until `reset()`. */
  async fields(): Promise<JiraField[]> {
    const at = this.baseUrl();
    const known = this.fieldCache.get(at);
    if (known) return known;
    const list = arr(await this.call('GET', '/field')).map((f): JiraField => {
      const o = obj(f);
      const type = str(obj(o.schema).type);
      const plugin = str(obj(o.schema).custom);
      return { id: str(o.id), name: str(o.name), custom: o.custom === true, ...(type ? { type } : {}), ...(plugin ? { plugin } : {}) };
    });
    const kept = list.filter((f) => f.id);
    this.fieldCache.set(at, kept);
    return kept;
  }

  /** The priority scheme, in Jira's order (highest first): read once, remembered until `reset()` like the fields. */
  /** Every status with its category, read once per window (`GET /status`): which of a board's columns are To Do, In Progress or Done. */
  async statuses(): Promise<{ id: string; name: string; category: string }[]> {
    const at = this.baseUrl();
    const known = this.statusCache.get(at);
    if (known) return known;
    const list = arr(await this.call('GET', '/status'))
      .map((s) => ({ id: str(obj(s).id), name: str(obj(s).name), category: str(obj(obj(s).statusCategory).key) }))
      .filter((s) => /^\d+$/.test(s.id));
    this.statusCache.set(at, list);
    return list;
  }
  private readonly statusCache = new Map<string, { id: string; name: string; category: string }[]>();

  async priorities(): Promise<JiraPriority[]> {
    const at = this.baseUrl();
    const known = this.priorityCache.get(at);
    if (known) return known;
    const list = arr(await this.call('GET', '/priority'))
      .map((p): JiraPriority => ({ id: str(obj(p).id), name: str(obj(p).name) }))
      .filter((p) => p.name);
    this.priorityCache.set(at, list);
    return list;
  }

  /** the project's agile boards (Jira Software's REST API; read only). */
  async boards(projectKey: string): Promise<JiraBoardRef[]> {
    const path = `/rest/agile/1.0/board?projectKeyOrId=${encodeURIComponent(projectKey)}&maxResults=50`;
    const raw = obj(await this.call('GET', path, undefined, { site: true }));
    const boards = arr(raw.values)
      .map((b): JiraBoardRef => ({ id: Number(obj(b).id), name: str(obj(b).name), type: str(obj(b).type) }))
      .filter((b) => Number.isInteger(b.id) && b.id > 0);
    // A board found here lives on the project's instance: later reads of it by its number go there.
    const at = this.routeOf(path, undefined);
    for (const b of boards) this.map()?.learnBoard(b.id, at);
    return boards;
  }

  /** The project keys a board shows (`GET /rest/agile/1.0/board/{id}/project`): the setup reads a board link's project with it. */
  async boardProjects(boardId: number): Promise<string[]> {
    const raw = obj(await this.call('GET', `/rest/agile/1.0/board/${Math.trunc(boardId)}/project?maxResults=50`, undefined, { site: true }));
    return arr(raw.values).map((v) => str(obj(v).key).toUpperCase()).filter((k) => /^[A-Z][A-Z0-9_]{1,19}$/.test(k));
  }

  /** a board's saved filter and the statuses of its columns: what its backlog and its swimlanes show. */
  async boardConfig(boardId: number): Promise<JiraBoardConfig> {
    const raw = obj(await this.call('GET', `/rest/agile/1.0/board/${Math.trunc(boardId)}/configuration`, undefined, { site: true }));
    const filterId = String(obj(raw.filter).id ?? '');
    const columns = arr(obj(raw.columnConfig).columns).map((c) => ({ name: str(obj(c).name), statusIds: arr(obj(c).statuses).map((st) => String(obj(st).id ?? '')).filter((id) => /^\d+$/.test(id)) }));
    const statusIds = columns.flatMap((c) => c.statusIds);
    return { filterId: /^\d+$/.test(filterId) ? filterId : '', statusIds: [...new Set(statusIds)], columns };
  }

  /** the keys on a board's backlog section, as Jira Software's planning view lists them (not in an open sprint, not done). */
  async boardBacklog(boardId: number, maxTotal = 1000): Promise<string[]> {
    const keys: string[] = [];
    let startAt = 0;
    while (keys.length < maxTotal) {
      const size = Math.min(50, maxTotal - keys.length);
      const raw = obj(await this.call('GET', `/rest/agile/1.0/board/${Math.trunc(boardId)}/backlog?startAt=${startAt}&maxResults=${size}&fields=issuetype`, undefined, { site: true }));
      const issues = arr(raw.issues);
      keys.push(...issues.map((i) => str(obj(i).key)).filter((k) => k !== ''));
      startAt += issues.length;
      if (issues.length === 0 || startAt >= Number(raw.total ?? 0)) break;
    }
    return keys;
  }

  /**
   * With several instances, a JQL naming projects goes to theirs (each instance gets only its own keys of a mixed list); one naming none
   * goes to the ticket the work runs for, or to every instance: the pages are one list, the instances in order, and `total` is their sum. An
   * instance that fails (no token yet) is left out and traced; only when every one fails is the first failure thrown.
   */
  async search(q: JiraSearchQuery): Promise<JiraSearchPage> {
    const pinned = this.pinned.getStore();
    const instances = this.instances();
    if (pinned || instances.length < 2) return this.searchOne(q);
    const named = jqlProjects(q.jql);
    const scoped = ticketInScope();
    let targets: string[];
    if (named.length) {
      const of = (p: string): string => normalizeBaseUrl(this.instanceOf(p)) || (scoped && normalizeBaseUrl(this.instanceOf(scoped))) || this.primary();
      targets = instances.filter((i) => named.some((p) => of(p) === i));
      const plans = targets.map((i) => ({ i, jql: jqlForInstance(q.jql, (p) => of(p) === i) })).filter((x): x is { i: string; jql: string } => x.jql !== undefined);
      if (plans.length === 1) return this.on(plans[0]!.i, () => this.searchOne({ ...q, jql: plans[0]!.jql }));
      return this.fanOut(q, plans);
    }
    if (scoped && this.instanceOf(scoped)) return this.searchOne(q);
    targets = instances;
    return this.fanOut(q, targets.map((i) => ({ i, jql: q.jql })));
  }

  private async fanOut(q: JiraSearchQuery, plans: { i: string; jql: string }[]): Promise<JiraSearchPage> {
    let skip = q.startAt ?? 0;
    let room = q.maxResults ?? 50;
    let total = 0;
    const issues: JiraRawIssue[] = [];
    const failures: unknown[] = [];
    for (const p of plans) {
      try {
        const page = await this.on(p.i, () => this.searchOne({ ...q, jql: p.jql, startAt: skip, maxResults: room }));
        total += page.total;
        for (const i of page.issues) {
          const proj = projectOfIssueKey(str(i.key));
          if (proj) this.map()?.learnProject(proj, p.i);
        }
        issues.push(...page.issues);
        room -= page.issues.length;
        skip = Math.max(0, skip - page.total);
      } catch (err) {
        failures.push(err);
        this.o.trace?.(`[jobs-jira] ${hostOf(p.i)} left out of a search: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failures.length === plans.length && failures.length > 0) throw failures[0];
    return { startAt: q.startAt ?? 0, maxResults: q.maxResults ?? 50, total, issues };
  }

  private async searchOne(q: JiraSearchQuery): Promise<JiraSearchPage> {
    const startAt = q.startAt ?? 0;
    const maxResults = q.maxResults ?? 50;
    const fields = (q.fields ?? []).join(',');
    const params = new URLSearchParams({ jql: q.jql, startAt: String(startAt), maxResults: String(maxResults), ...(fields ? { fields } : {}) });
    const get = `/search?${params.toString()}`;
    const raw = obj(
      get.length <= MAX_GET_URL
        ? await this.call('GET', get)
        : await this.call('POST', '/search', { jql: q.jql, startAt, maxResults, ...(q.fields && q.fields.length > 0 ? { fields: [...q.fields] } : {}) }),
    );
    const issues = arr(raw.issues).map((i) => this.shape(obj(i)));
    return { startAt: Number(raw.startAt ?? startAt), maxResults: Number(raw.maxResults ?? maxResults), total: Number(raw.total ?? issues.length), issues };
  }

  async searchAll(q: JiraSearchQuery, maxTotal = 200): Promise<JiraRawIssue[]> {
    const out: JiraRawIssue[] = [];
    let startAt = q.startAt ?? 0;
    while (out.length < maxTotal) {
      const page = await this.search({ ...q, startAt, maxResults: Math.min(PAGE, maxTotal - out.length) });
      out.push(...page.issues);
      startAt += page.issues.length;
      if (page.issues.length === 0 || startAt >= page.total) break;
    }
    return out.slice(0, maxTotal);
  }

  async issue(key: string, fields?: readonly string[]): Promise<JiraRawIssue> {
    const k = checkTicketKey(key);
    const query = fields && fields.length > 0 ? `?fields=${encodeURIComponent(fields.join(','))}` : '';
    return this.shape(obj(await this.call('GET', `/issue/${encodeURIComponent(k)}${query}`)));
  }

  /** Comments (latest `maxComments`, newest first), links, sub-tasks and attachment metadata, from ONE issue GET. */
  async researchContext(key: string, opts: { maxComments?: number } = {}): Promise<JiraResearchContext> {
    const k = checkTicketKey(key);
    const path = `/issue/${encodeURIComponent(k)}?fields=${encodeURIComponent(RESEARCH_FIELDS.join(','))}`;
    const raw = await this.call('GET', path);
    const ctx = researchFromIssue(raw, opts.maxComments ?? DEFAULT_MAX_COMMENTS);
    // An attachment is read later on its own: it keeps the instance of its ticket.
    if (this.instances().length < 2) return ctx;
    const instance = this.routeOf(path, undefined);
    return { ...ctx, attachments: ctx.attachments.map((a) => ({ ...a, instance })) };
  }

  /** The text of a text-like attachment under `maxBytes`; undefined, with NOTHING downloaded, for anything else. */
  async attachmentText(att: JiraAttachment, maxBytes = DEFAULT_ATTACHMENT_MAX_BYTES): Promise<string | undefined> {
    if (attachmentSkip(att, maxBytes) || !/^\d{1,12}$/.test(att.id)) return undefined;
    // Built here from the id and the file name, never taken from the `content` URL Jira sends: the token goes only to the configured host.
    const read = (): Promise<unknown> => this.call('GET', `/secure/attachment/${att.id}/${encodeURIComponent(att.filename)}`, undefined, { raw: true, site: true });
    // On its ticket's instance, and only when that is an instance J.O.B.S knows (the token never goes elsewhere).
    const at = att.instance && this.instances().includes(normalizeBaseUrl(att.instance)) ? normalizeBaseUrl(att.instance) : undefined;
    const text = (await (at ? this.on(at, read) : read())) as string;
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  }

  async transitions(key: string): Promise<JiraTransition[]> {
    const k = checkTicketKey(key);
    const body = obj(await this.call('GET', `/issue/${encodeURIComponent(k)}/transitions`));
    return arr(body.transitions)
      .map((t): JiraTransition => {
        const o = obj(t);
        const to = str(obj(o.to).name);
        const toId = obj(o.to).id;
        return { id: String(o.id ?? ''), name: str(o.name), ...(to ? { to } : {}), ...(typeof toId === 'string' || typeof toId === 'number' ? { toId: String(toId) } : {}) };
      })
      .filter((t) => t.id && t.name);
  }

  // ------------------------------------------------------------------------------------------------------------------ writes

  /** Markdown in, wiki out, the provenance marker last (once). `text` may already end with a marker: it is replaced, not doubled. */
  private marked(text: string, runId: string): string {
    return markWrite(markdownToWiki(text.replace(MARKER_TAIL, '')), runId, 'jira');
  }

  async transition(key: string, to: { id: string } | { name: string }, write: JiraWrite & { comment?: string; resolution?: string }): Promise<JiraTransition> {
    const k = checkTicketKey(key);
    const runId = assertRunId(write.runId);
    let chosen: JiraTransition;
    if ('id' in to) chosen = { id: to.id, name: to.id };
    else {
      const offered = await this.transitions(k);
      const hit = offered.find((t) => t.name.trim().toLowerCase() === to.name.trim().toLowerCase());
      if (!hit) throw new UnknownTransitionError(k, to.name, offered);
      chosen = hit;
    }
    // The comment is what carries the marker: a transition has no other text. a note the ticket already has rides as the marker alone.
    let note = this.marked(write.comment ?? '', runId);
    // The read is best effort: a failed read never blocks the move or loses the note.
    if (commentText(note) && (await this.alreadyPosted(k, commentText(note)))) note = this.marked('', runId);
    await this.call('POST', `/issue/${encodeURIComponent(k)}/transitions`, { transition: { id: chosen.id }, ...(write.resolution ? { fields: { resolution: { name: write.resolution } } } : {}), update: { comment: [{ add: { body: note } }] } }, { write: true });
    return chosen;
  }

  async assign(key: string, user: string, write: JiraWrite): Promise<void> {
    const k = checkTicketKey(key);
    assertRunId(write.runId);
    if (!user.trim()) throw new Error('assign needs a user name');
    // An assignment is a field change with no text: it cannot carry the marker (the start transition that goes with it does).
    await this.call('PUT', `/issue/${encodeURIComponent(k)}/assignee`, { name: user.trim() }, { write: true });
  }

  async activeSprints(boardId: number): Promise<{ id: number; name: string }[]> {
    const raw = obj(await this.call('GET', `/rest/agile/1.0/board/${Math.trunc(boardId)}/sprint?state=active&maxResults=50`, undefined, { site: true }));
    return arr(raw.values)
      .map((v) => ({ id: Number(obj(v).id), name: str(obj(v).name) }))
      .filter((s) => Number.isInteger(s.id) && s.id > 0);
  }

  async moveToSprint(sprintId: number, keys: readonly string[], write: JiraWrite): Promise<void> {
    assertRunId(write.runId);
    if (!Number.isInteger(sprintId) || sprintId <= 0) throw new Error('moveToSprint needs a sprint id');
    const issues = keys.map((k) => checkTicketKey(k));
    if (!issues.length) return;
    // A field change with no text: no marker can ride on it (the transition that goes with it carries one).
    await this.call('POST', `/rest/agile/1.0/sprint/${sprintId}/issue`, { issues }, { site: true, write: true });
  }

  /** The emoji ids the comment reactions offer. Internal endpoint (Data Center 8.18+), unsupported by Atlassian; a failure throws and the caller fails closed. */
  async reactionEmojis(): Promise<string[]> {
    return emojiIdsOf(await this.call('GET', REACTION_EMOJIS_PATH, undefined, { site: true }));
  }

  /** Adds a reaction to a comment: a field change with no text, so no provenance marker can ride on it. The request is `REACTION_ADD_BEST_GUESS`: NOT VERIFIED LIVE. */
  async addReaction(commentId: string, emoji: string, write: JiraWrite): Promise<void> {
    assertRunId(write.runId);
    if (!/^\d{1,12}$/.test(commentId)) throw new Error('refused: a reaction needs the numeric id of the comment');
    if (!/^[0-9a-f]{4,8}$/.test(emoji)) throw new Error('refused: a reaction needs an emoji id like 1f44d');
    const { method, path, body } = REACTION_ADD_BEST_GUESS;
    await this.call(method, path, body(commentId, emoji), { site: true, write: true });
  }

  async history(key: string): Promise<unknown> {
    const k = checkTicketKey(key);
    return this.call('GET', `/issue/${encodeURIComponent(k)}?fields=status,assignee&expand=changelog`);
  }

  async moveToBacklog(keys: readonly string[], write: JiraWrite): Promise<void> {
    assertRunId(write.runId);
    const issues = keys.map((k) => checkTicketKey(k));
    if (!issues.length) return;
    await this.call('POST', '/rest/agile/1.0/backlog/issue', { issues }, { site: true, write: true });
  }

  async unassign(key: string, write: JiraWrite): Promise<void> {
    const k = checkTicketKey(key);
    assertRunId(write.runId);
    // Data Center: a null name clears the assignee. No text, so no marker (same as assign).
    await this.call('PUT', `/issue/${encodeURIComponent(k)}/assignee`, { name: null }, { write: true });
  }

  async updateFields(key: string, change: { update?: Record<string, unknown[]>; set?: Record<string, unknown> }, write: JiraWrite): Promise<void> {
    const k = checkTicketKey(key);
    assertRunId(write.runId);
    for (const name of [...Object.keys(change.update ?? {}), ...Object.keys(change.set ?? {})]) {
      if (/^(description|summary|comment|issuetype|project|status|resolution)$/.test(name)) throw new Error(`refused: '${name}' is not changed through the field update; it has its own marked write`);
    }
    if (!change.update && !change.set) throw new Error('refused: nothing to change');
    // No text of ours is sent, so there is no marker to carry; the run id is still required (above) and the audit trail is Jira's own.
    await this.call('PUT', `/issue/${encodeURIComponent(k)}`, { ...(change.update ? { update: change.update } : {}), ...(change.set ? { fields: change.set } : {}) }, { write: true });
  }

  /**
   * A text is not posted twice in a row. 2.5.0 (S6), best effort: the ticket's newest comments are read first; the text is dropped as a repeat only
   * when the same text was posted in the last 10 minutes, or is the ticket's newest J.O.B.S comment. A deliberate repeat later posts again. A read that
   * fails posts the comment anyway (a duplicate is cheaper than a lost note). The same text asked twice at once, by any client of this process, is sent once.
   */
  async comment(key: string, text: string, write: JiraWrite): Promise<void> {
    const k = checkTicketKey(key);
    const body = this.marked(text, assertRunId(write.runId));
    const id = `${this.baseUrl(k)}
${k}
${createHash('sha1').update(commentText(body)).digest('hex')}`;
    const running = POSTING.get(id);
    if (running) return running;
    const post = (async () => {
      if (commentText(body) && (await this.alreadyPosted(k, commentText(body)))) {
        this.o.trace?.(`[jobs-jira] ${k} already has this comment (posted in the last 10 minutes, or it is the newest J.O.B.S comment); it was not posted again`);
        return;
      }
      await this.call('POST', `/issue/${encodeURIComponent(k)}/comment`, { body }, { write: true });
    })();
    POSTING.set(id, post);
    try {
      await post;
    } finally {
      POSTING.delete(id);
    }
  }

  /** Files attached to the ticket, in one multipart upload. The run id is checked like any write. */
  async attach(key: string, files: readonly { name: string; data: Uint8Array; mime?: string }[], write: JiraWrite): Promise<{ id: string; name: string }[]> {
    const k = checkTicketKey(key);
    assertRunId(write.runId);
    if (!files.length) return [];
    const boundary = `----jobs${randomBytes(12).toString('hex')}`;
    const parts: Buffer[] = [];
    for (const f of files) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name.replace(/["\\\r\n]/g, '_')}"\r\nContent-Type: ${f.mime ?? 'application/octet-stream'}\r\n\r\n`), Buffer.from(f.data), Buffer.from('\r\n'));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));
    const raw = await this.call('POST', `/issue/${encodeURIComponent(k)}/attachments`, undefined, { write: true, form: { bytes: Buffer.concat(parts), boundary } });
    return arr(raw).map((a) => ({ id: str(obj(a).id), name: str(obj(a).filename) }));
  }

  /** Is this text a repeat on the ticket? A failed read is "no": the write goes ahead and the trace says a duplicate is possible. */
  private async alreadyPosted(k: string, text: string): Promise<boolean> {
    try {
      const raw = obj(await this.call('GET', `/issue/${encodeURIComponent(k)}/comment?orderBy=-created&maxResults=${POSTED_SCAN}`));
      const now = (this.o.now ?? Date.now)();
      const rows = arr(raw.comments).map((c, n) => {
        const body = str(obj(c).body);
        const at = Date.parse(str(obj(c).created));
        return { text: commentText(body), at: Number.isFinite(at) ? at : undefined, jobs: MARKER_TAIL.test(body), n };
      });
      if (rows.some((r) => r.text === text && r.at !== undefined && now - r.at <= REPEAT_WINDOW_MS && now - r.at >= -REPEAT_WINDOW_MS)) return true;
      // The newest J.O.B.S comment: the latest `created`, or the first listed when the host sends no dates (the read asks newest first).
      const mine = rows.filter((r) => r.jobs);
      const newest = mine.some((r) => r.at !== undefined) ? mine.filter((r) => r.at !== undefined).sort((x, y) => y.at! - x.at!)[0] : mine[0];
      return newest?.text === text;
    } catch (err) {
      this.o.trace?.(`[jobs-jira] could not read the comments of ${k} (${err instanceof Error ? err.message : String(err)}); posting anyway, so a duplicate is possible`);
      return false;
    }
  }

  /**
   * Links two tickets. `Relates` (Link duplicates) is plain "relates to". `Duplicate` is Jira's own type: `from` DUPLICATES `to` (outward "duplicates", inward "is duplicated by"), so `to`
   * is the inward issue and `from` the outward one. Never any other type: nothing here blocks, clones or closes. A site without the type answers with Jira's own refusal.
   */
  async linkIssues(from: string, to: string, write: JiraWrite, type: 'Relates' | 'Duplicate' = 'Relates'): Promise<void> {
    const a = checkTicketKey(from);
    const b = checkTicketKey(to);
    assertRunId(write.runId);
    const body = type === 'Duplicate' ? { type: { name: 'Duplicate' }, inwardIssue: { key: b }, outwardIssue: { key: a } } : { type: { name: 'Relates' }, inwardIssue: { key: a }, outwardIssue: { key: b } };
    await this.call('POST', '/issueLink', body, { write: true });
  }

  /** The resolutions this Jira defines (GET /resolution): names only. */
  async resolutions(): Promise<string[]> {
    return arr(await this.call('GET', '/resolution'))
      .map((r) => str(obj(r).name))
      .filter(Boolean);
  }

  async editIssue(key: string, change: { summary?: string; description: string }, write: JiraWrite): Promise<void> {
    const k = checkTicketKey(key);
    const runId = assertRunId(write.runId);
    if (typeof change.description !== 'string') throw new Error('refused: an edit needs a description, it is what carries the provenance marker');
    const update: Record<string, unknown> = { description: [{ set: this.marked(change.description, runId) }] };
    if (change.summary !== undefined) update.summary = [{ set: change.summary }];
    await this.call('PUT', `/issue/${encodeURIComponent(k)}`, { update }, { write: true });
  }

  async create(input: JiraCreateInput, write: JiraWrite): Promise<{ key: string; id: string }> {
    const runId = assertRunId(write.runId);
    if (!/^[A-Za-z][A-Za-z0-9_]{1,19}$/.test(input.projectKey)) throw new Error(`'${input.projectKey}' is not a Jira project key like ABC`);
    const extra: Record<string, string> = {};
    for (const [id, text] of Object.entries(input.fields ?? {})) {
      if (!/^customfield_\d+$/.test(id)) throw new Error(`refused: '${id}' is not a custom field id like customfield_10100`);
      extra[id] = markdownToWiki(text);
    }
    const raw: Record<string, string> = {};
    for (const [id, value] of Object.entries(input.rawFields ?? {})) {
      if (!/^customfield_\d+$/.test(id)) throw new Error(`refused: '${id}' is not a custom field id like customfield_10100`);
      raw[id] = String(value);
    }
    const json: Record<string, unknown> = {};
    for (const [id, value] of Object.entries(input.jsonFields ?? {})) {
      if (!/^customfield_\d+$/.test(id)) throw new Error(`refused: '${id}' is not a custom field id like customfield_10100`);
      json[id] = value;
    }
    const made = obj(
      await this.call(
        'POST',
        '/issue',
        {
          fields: {
            ...extra,
            ...raw,
            ...json,
            project: { key: input.projectKey },
            summary: input.summary,
            issuetype: { name: input.issueType ?? 'Story' },
            description: this.marked(input.description, runId),
            ...(input.meta?.priority ? { priority: { name: input.meta.priority } } : {}),
            ...(input.meta?.labels?.length ? { labels: [...input.meta.labels] } : {}),
            ...(input.meta?.components?.length ? { components: input.meta.components.map((name) => ({ name })) } : {}),
          },
        },
        { write: true },
      ),
    );
    const key = str(made.key);
    if (!key) throw new JiraNotJsonError(new URL(this.baseUrl(input.projectKey)).host, 201, 'the answer to a create had no ticket key');
    return { key, id: str(made.id) };
  }

  async createComponent(projectKey: string, name: string, write: JiraWrite): Promise<{ name: string }> {
    assertRunId(write.runId);
    if (!/^[A-Za-z][A-Za-z0-9_]{1,19}$/.test(projectKey)) throw new Error(`'${projectKey}' is not a Jira project key like ABC`);
    const made = obj(await this.call('POST', '/component', { project: projectKey, name }, { write: true }));
    return { name: str(made.name) || name };
  }

  async worklog(key: string, input: { timeSpent: string; comment: string; started?: string }, write: JiraWrite): Promise<void> {
    const k = checkTicketKey(key);
    const runId = assertRunId(write.runId);
    const started = input.started ? jiraStarted(input.started) : undefined;
    await this.call('POST', `/issue/${encodeURIComponent(k)}/worklog`, { timeSpent: input.timeSpent, comment: this.marked(input.comment, runId), ...(started ? { started } : {}) }, { write: true });
  }

  /** The issue as other parts of J.O.B.S read it: the nested shape, a browse `url`, and the description as Markdown. */
  protected shape(issue: Json): JiraRawIssue {
    const fields = { ...obj(issue.fields) };
    if (typeof fields.description === 'string') fields.description = wikiToMarkdown(fields.description);
    const key = str(issue.key);
    return { ...issue, fields, ...(key ? { url: `${this.baseUrl(key)}/browse/${key}` } : {}) };
  }
}

/** Jira wants `2026-10-17T09:00:00.000+0000`; an ISO time with `Z` or `+02:00` is rejected. undefined when `iso` is not a date. */
export function jiraStarted(iso: string): string | undefined {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? new Date(t).toISOString().replace('Z', '+0000') : undefined;
}

function describe(text: string): string {
  const b = parseErrorBody(text);
  return [...(b.errorMessages ?? []), ...Object.values(b.errors ?? {})].join('; ').slice(0, 200);
}
