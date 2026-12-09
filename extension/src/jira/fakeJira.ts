// A scripted in-memory `JiraPort` for tests of the parts that USE Jira (board, viewers, PO writer, standup, lifecycle). It records every
// call and answers from simple tables; a test that needs the wire (marker, wiki, request shapes) uses the real `JiraClient` over a fake
// transport instead (client.test.ts, clientWrites.test.ts).

import { UnknownTransitionError } from './errors.js';
import { attachmentSkip, DEFAULT_ATTACHMENT_MAX_BYTES, type JiraAttachment, type JiraResearchContext } from './research.js';
import type { JiraBoardConfig, JiraBoardRef, JiraCreateInput, JiraField, JiraPort, JiraPriority, JiraProject, JiraRawIssue, JiraSearchPage, JiraSearchQuery, JiraServerInfo, JiraTransition, JiraUser, JiraWrite } from './types.js';

export interface FakeCall {
  op: string;
  args: Record<string, unknown>;
}

export interface FakeJiraSetup {
  url?: string;
  me?: JiraUser;
  /** Issues by key (nested REST shape). */
  issues?: Record<string, JiraRawIssue>;
  /** What a search answers; default: every issue whose JQL mentions nothing special (all of them). */
  search?: (q: JiraSearchQuery) => JiraRawIssue[];
  transitions?: Record<string, JiraTransition[]> & { default?: JiraTransition[] };
  fields?: JiraField[];
  /** The priority scheme in Jira's order, highest first (M6). */
  priorities?: JiraPriority[];
  /** the project's agile boards and their configurations (absent: no board, the project is the scope). */
  boards?: JiraBoardRef[];
  boardConfigs?: Record<number, JiraBoardConfig>;
  /** the keys on each board's backlog section (absent: the backlog cannot be read). */
  backlogs?: Record<number, string[]>;
  projects?: JiraProject[];
  /** The key `create` answers with. */
  createdKey?: string;
  /** Keys `create` answers with in turn (the first call takes the first); after the list, `createdKey`. */
  createdKeys?: string[];
  /** The components each project defines (`projectComponents`). */
  components?: Record<string, string[]>;
  /** what `activeSprints` answers. */
  activeSprints?: { id: number; name: string }[];
  /** `history(key)` answers, by key (the raw `expand=changelog` issue). */
  histories?: Record<string, unknown>;
  /** What `researchContext` answers per key (missing lists are empty). */
  research?: Record<string, Partial<JiraResearchContext>>;
  /** Attachment text by attachment id. */
  attachmentTexts?: Record<string, string>;
  /** The resolutions `resolutions` answers (default Done, Won't Do, Duplicate). */
  resolutions?: string[];
  /** Make an op throw. */
  fail?: Partial<Record<string, Error>>;
}

export class FakeJira implements JiraPort {
  readonly calls: FakeCall[] = [];
  /** Statuses the writes moved tickets to. */
  readonly status = new Map<string, string>();

  constructor(private readonly setup: FakeJiraSetup = {}) {}

  private note(op: string, args: Record<string, unknown> = {}): void {
    this.calls.push({ op, args });
    const err = this.setup.fail?.[op];
    if (err) throw err;
  }

  /** The calls of one op. */
  of(op: string): FakeCall[] {
    return this.calls.filter((c) => c.op === op);
  }

  /** Only the writes, in order. */
  writes(): FakeCall[] {
    return this.calls.filter((c) => ['transition', 'assign', 'unassign', 'comment', 'editIssue', 'create', 'worklog', 'updateFields', 'createComponent', 'linkIssues'].includes(c.op));
  }

  baseUrl(): string {
    return this.setup.url ?? 'https://jira.example.test';
  }
  async serverInfo(): Promise<JiraServerInfo> {
    this.note('serverInfo');
    return { version: '9.12.1', deploymentType: 'Server' };
  }
  async myself(): Promise<JiraUser> {
    this.note('myself');
    return this.setup.me ?? { name: 'alice', displayName: 'Alice A' };
  }
  async projects(): Promise<JiraProject[]> {
    this.note('projects');
    return this.setup.projects ?? [{ key: 'ABC', name: 'Alpha' }];
  }
  async fields(): Promise<JiraField[]> {
    this.note('fields');
    return this.setup.fields ?? [];
  }
  async priorities(): Promise<JiraPriority[]> {
    this.note('priorities');
    if (this.setup.fail?.priorities) throw this.setup.fail.priorities;
    return this.setup.priorities ?? [];
  }
  async boards(projectKey: string): Promise<JiraBoardRef[]> {
    this.note('boards', { projectKey });
    return this.setup.boards ?? [];
  }
  async boardConfig(boardId: number): Promise<JiraBoardConfig> {
    this.note('boardConfig', { boardId });
    const c = this.setup.boardConfigs?.[boardId];
    if (!c) throw new Error('HTTP 404: The requested board cannot be viewed because it either does not exist or you do not have permission to view it.');
    return c;
  }
  async boardBacklog(boardId: number): Promise<string[]> {
    this.note('boardBacklog', { boardId });
    const keys = this.setup.backlogs?.[boardId];
    if (!keys) throw new Error('HTTP 404: The requested board cannot be viewed because it either does not exist or you do not have permission to view it.');
    return keys;
  }
  async search(q: JiraSearchQuery): Promise<JiraSearchPage> {
    this.note('search', { jql: q.jql, fields: q.fields });
    const list = this.setup.search ? this.setup.search(q) : Object.values(this.setup.issues ?? {});
    return { startAt: 0, maxResults: q.maxResults ?? 50, total: list.length, issues: list };
  }
  async searchAll(q: JiraSearchQuery, maxTotal = 200): Promise<JiraRawIssue[]> {
    this.note('searchAll', { jql: q.jql, fields: q.fields, maxTotal });
    return (this.setup.search ? this.setup.search(q) : Object.values(this.setup.issues ?? {})).slice(0, maxTotal);
  }
  async issue(key: string, fields?: readonly string[]): Promise<JiraRawIssue> {
    this.note('issue', { key, fields });
    const issue = this.setup.issues?.[key];
    if (!issue) throw new Error(`HTTP 404: Issue does not exist or you do not have permission to see it.`);
    const status = this.status.get(key);
    if (!status) return issue;
    return { ...issue, fields: { ...(issue.fields as object), status: { name: status } } };
  }
  async researchContext(key: string, opts: { maxComments?: number } = {}): Promise<JiraResearchContext> {
    this.note('researchContext', { key, ...opts });
    const r = this.setup.research?.[key];
    if (!r && !this.setup.issues?.[key]) throw new Error(`HTTP 404: Issue does not exist or you do not have permission to see it.`);
    return { comments: (r?.comments ?? []).slice(0, opts.maxComments ?? 20), links: r?.links ?? [], subtasks: r?.subtasks ?? [], attachments: r?.attachments ?? [] };
  }
  async attachmentText(att: JiraAttachment, maxBytes = DEFAULT_ATTACHMENT_MAX_BYTES): Promise<string | undefined> {
    this.note('attachmentText', { id: att.id, maxBytes });
    if (attachmentSkip(att, maxBytes)) return undefined;
    return this.setup.attachmentTexts?.[att.id];
  }
  async transitions(key: string): Promise<JiraTransition[]> {
    this.note('transitions', { key });
    return this.setup.transitions?.[key] ?? this.setup.transitions?.default ?? [{ id: '21', name: 'In Progress' }];
  }
  async transition(key: string, to: { id: string } | { name: string }, write: JiraWrite & { comment?: string; resolution?: string }): Promise<JiraTransition> {
    this.note('transition', { key, to, ...write });
    const offered = this.setup.transitions?.[key] ?? this.setup.transitions?.default ?? [{ id: '21', name: 'In Progress' }];
    const hit = 'id' in to ? offered.find((t) => t.id === to.id) ?? { id: to.id, name: to.id } : offered.find((t) => t.name.toLowerCase() === to.name.toLowerCase());
    if (!hit) throw new UnknownTransitionError(key, (to as { name: string }).name, offered);
    this.status.set(key, hit.to ?? hit.name);
    return hit;
  }
  async unassign(key: string, write: JiraWrite): Promise<void> {
    this.note('unassign', { key, ...write });
  }

  async assign(key: string, user: string, write: JiraWrite): Promise<void> {
    this.note('assign', { key, user, ...write });
  }
  async activeSprints(boardId: number): Promise<{ id: number; name: string }[]> {
    this.note('activeSprints', { boardId });
    return this.setup.activeSprints ?? [];
  }
  async moveToSprint(sprintId: number, keys: readonly string[], write: JiraWrite): Promise<void> {
    this.note('moveToSprint', { sprintId, keys: [...keys], ...write });
  }
  async moveToBacklog(keys: readonly string[], write: JiraWrite): Promise<void> {
    this.note('moveToBacklog', { keys: [...keys], ...write });
  }
  async history(key: string): Promise<unknown> {
    return this.setup.histories?.[key] ?? { key, changelog: { histories: [] } };
  }
  async updateFields(key: string, change: { update?: Record<string, unknown[]>; set?: Record<string, unknown> }, write: JiraWrite): Promise<void> {
    this.note('updateFields', { key, change, runId: write.runId });
  }
  async comment(key: string, text: string, write: JiraWrite): Promise<void> {
    this.note('comment', { key, text, ...write });
  }
  async linkIssues(from: string, to: string, write: JiraWrite, type: 'Relates' | 'Duplicate' = 'Relates'): Promise<void> {
    this.note('linkIssues', { from, to, type, ...write });
  }
  async resolutions(): Promise<string[]> {
    this.note('resolutions');
    return this.setup.resolutions ?? ['Done', "Won't Do", 'Duplicate'];
  }
  async editIssue(key: string, change: { summary?: string; description: string }, write: JiraWrite): Promise<void> {
    this.note('editIssue', { key, ...change, ...write });
  }
  async create(input: JiraCreateInput, write: JiraWrite): Promise<{ key: string; id: string }> {
    this.note('create', { ...input, ...write });
    const n = this.calls.filter((c) => c.op === 'create').length - 1;
    return { key: this.setup.createdKeys?.[n] ?? this.setup.createdKey ?? 'ABC-900', id: '900' };
  }
  async projectComponents(projectKey: string): Promise<string[]> {
    this.note('projectComponents', { projectKey });
    return [...(this.setup.components?.[projectKey] ?? [])];
  }
  async createComponent(projectKey: string, name: string, write: JiraWrite): Promise<{ name: string }> {
    this.note('createComponent', { projectKey, name, ...write });
    return { name };
  }
  async worklog(key: string, input: { timeSpent: string; comment: string; started?: string }, write: JiraWrite): Promise<void> {
    this.note('worklog', { key, ...input, ...write });
  }
}

/** A nested REST issue for tests. */
export function restIssue(key: string, fields: Record<string, unknown> = {}): JiraRawIssue {
  return { key, fields: { summary: `Summary of ${key}`, description: '', status: { name: 'To Do' }, labels: [], ...fields } };
}

// ---- the wire: a fake transport under the REAL client, for tests that must see the marker and the request shapes -------------------

import { CredentialChain } from '../github/credentials.js';
import { HttpClient, type HttpRequest, type HttpResponse, type HttpTransport } from '../github/http.js';
import { JiraClient } from './client.js';

/**
 * A Jira that answers every request with success (a create answers `createdKey`), records each request, and can be made to refuse. The
 * real `JiraClient` runs on it, so the marker, the wiki conversion and the request bodies are the production ones.
 */
export class FakeJiraWire implements HttpTransport {
  readonly requests: HttpRequest[] = [];
  /** Set to make every request answer this status with a Jira error body. */
  refuse: { status: number; message: string } | undefined;

  constructor(private readonly createdKey = 'ABC-12') {}

  async send(req: HttpRequest): Promise<HttpResponse> {
    this.requests.push(req);
    if (this.refuse) return { status: this.refuse.status, text: JSON.stringify({ errorMessages: [this.refuse.message], errors: {} }), headers: { 'content-type': 'application/json' } };
    const json = (status: number, body: unknown): HttpResponse => ({ status, text: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    if (req.method === 'POST' && /\/rest\/api\/2\/issue$/.test(req.url)) return json(201, { id: '10', key: this.createdKey });
    if (req.method === 'POST' && /\/(comment|worklog)$/.test(req.url)) return json(201, { id: '1' });
    if (req.method === 'GET' && /\/transitions$/.test(req.url)) return json(200, { transitions: [{ id: '21', name: 'In Progress', to: { name: 'In Progress' } }, { id: '31', name: 'Done', to: { name: 'Done' } }] });
    if (req.method === 'GET' && /\/rest\/api\/2\/search/.test(req.url)) return json(200, { startAt: 0, maxResults: 50, total: 0, issues: [] });
    if (req.method === 'GET') return json(200, {});
    return { status: 204, text: '', headers: {} };
  }

  /** Requests that changed something, parsed. */
  get writes(): { method: string; url: string; body: Record<string, any> }[] {
    return this.requests.filter((r) => r.method !== 'GET').map((r) => ({ method: r.method, url: r.url, body: r.body ? (JSON.parse(r.body) as Record<string, any>) : {} }));
  }

  client(url = 'https://jira.example.test'): JiraClient {
    return new JiraClient({ http: new HttpClient({ transport: this, sleep: async () => undefined }), credentials: new CredentialChain([{ name: 'env', get: async () => 'tok' }]), baseUrl: () => url });
  }
}
