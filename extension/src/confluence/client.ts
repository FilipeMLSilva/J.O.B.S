// J.O.B.S's own Confluence client: REST API v1 (Data Center / Server first; Cloud answers the same v1 content API under /wiki) over the shared
// HTTP layer (`github/http.ts`: proxy, CA, retries, "web page instead of JSON"). No Node CLI, no binary. vscode-free.
//
// What came from pchuri/confluence-cli (MIT, Copyright (c) 2025 Confluence CLI Contributors: see THIRD-PARTY-NOTICES) and was ported:
//   Cloud vs Data Center detection (`*.atlassian.net` uses `/wiki/rest/api`, everything else `/rest/api`), Bearer PAT for Data Center and
//   Basic email+token for Cloud, the request shapes (`GET /content/{id}?expand=body.storage,version,space,ancestors`, `/content/{id}/child/page`,
//   `/child/comment`, `/child/attachment`, `POST /content`, `PUT /content/{id}` with `version.number + 1`, CQL search), the paging loop
//   (`start` / `limit`), and the error codes (AUTH_FAILED / NOT_FOUND / VALIDATION / API_ERROR / NETWORK).
// Written fresh: the credential chain and live reset, the read-only default (confluence-cli's CONFLUENCE_READ_ONLY inverted), the provenance
// marker on every write, the no-retry rule on writes, the stale-version check, the HTTPS-only rule, the page-address parser, and the
// mapping into the Jira wrapper's error classes. There is NO delete method and `call` cannot send one.

import { AsyncLocalStorage } from 'node:async_hooks';
import { hostOf, projectMap, ticketInScope, type ProjectMap } from '../projects/projects.js';
import type { CredentialChain } from '../github/credentials.js';
import { EpisodeReporter } from '../github/episodes.js';
import { HttpClient, isProxyBlock, looksLikeHtml, type HttpResponse } from '../github/http.js';
import { assertRunId, hasProvenanceMarker, markWrite } from '../provenance/index.js';
import { markdownToStorage, storageToMarkdown, storageToText } from './converters.js';
import {
  ConfluenceApiError, ConfluenceAuthError, ConfluenceCaptchaError, ConfluenceForbiddenError, ConfluenceHtmlError, ConfluenceInsecureUrlError, ConfluenceNotConfigured, ConfluenceNotFoundError,
  ConfluenceNotJsonError, ConfluenceRedirectError, ConfluenceValidationError, ConfluenceWriteRefused, parseConfluenceErrorBody, redirectTarget,
} from './errors.js';
import type {
  ConfluenceAttachment, ConfluenceComment, ConfluenceFormat, ConfluencePageContent, ConfluencePageRef, ConfluencePort, ConfluenceSearchHit, ConfluenceSearchQuery, ConfluenceSpace, ConfluenceUser, ConfluenceWrite,
} from './types.js';

const PAGE = 100;
const MAX_CHILDREN = 200;
const MAX_DEPTH = 5;
const MD_MARKER_TAIL = /\n*(?:-{3,}\n)?_?Written by J\.O\.B\.S — run [A-Za-z0-9_.-]{1,64}_?\s*$/;
const HTML_MARKER_TAIL = /(?:<hr\s*\/?>\s*)?<p><em>Written by J\.O\.B\.S — run [A-Za-z0-9_.-]{1,64}<\/em><\/p>\s*$/;
const SPACE_KEY = /^[~A-Za-z0-9_-]{1,255}$/;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export interface ConfluenceClientOptions {
  http: HttpClient;
  credentials: CredentialChain;
  /** Read at each call, so a changed `jobs.confluence.url` is used by the next one. */
  baseUrl: () => string | undefined;
  /** An account email: with it the token is sent as Basic auth (Cloud API token); without it, as a Bearer PAT (Data Center). */
  email?: () => string | undefined;
  /** Writes are refused unless this answers true (the read-only default). */
  allowWrite?: () => boolean;
  trace?: (line: string) => void;
  episodes?: EpisodeReporter;
  /** Which Confluence instance a space, a page address or a ticket's project belongs to. Default: the window's map; none means one instance. */
  route?: () => ProjectMap | undefined;
}

/** `https://host/confluence/` and `https://host/confluence/rest/api/content` both give `https://host/confluence`; Cloud's `/wiki` is dropped. */
export function normalizeConfluenceUrl(raw: string | undefined): string {
  let t = (raw ?? '').trim().replace(/\/+$/, '').replace(/\/rest\/api(\/.*)?$/i, '').replace(/\/+$/, '');
  if (/^https?:\/\/[^/]+\.atlassian\.net/i.test(t)) t = t.replace(/\/wiki(\/.*)?$/i, '');
  return t;
}

export const isCloudHost = (host: string): boolean => /(^|\.)atlassian\.net$/i.test(host.split(':')[0]!);
const isLocal = (host: string): boolean => /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(host.replace(/:\d+$/, ''));

export type PageRef = { id: string } | { space: string; title: string };

/** A page id (`12345`), or an address: `...viewpage.action?pageId=12345`, `/spaces/KEY/pages/12345/Title`, `/display/KEY/Title`. */
export function parsePageRef(ref: string): PageRef {
  const t = ref.trim();
  if (/^\d{1,18}$/.test(t)) return { id: t };
  let u: URL | undefined;
  try {
    u = new URL(t);
  } catch {
    u = undefined;
  }
  if (u) {
    const pid = u.searchParams.get('pageId');
    if (pid && /^\d{1,18}$/.test(pid)) return { id: pid };
    const path = decodeURIComponent(u.pathname.replace(/\+/g, '%20'));
    const pages = /\/pages\/(\d{1,18})(?:\/|$)/.exec(path);
    if (pages) return { id: pages[1]! };
    const display = /\/display\/([^/]+)\/([^/]+)/.exec(path);
    if (display) return { space: display[1]!, title: display[2]! };
  }
  throw new ConfluenceValidationError(400, { errorMessages: [`'${t.slice(0, 80)}' is not a page id or a Confluence page address`] }, '');
}

export function isCql(q: string): boolean {
  return /^\s*\(*\s*[A-Za-z.]+\s*(=|!=|~|!~|<=|>=|<|>|\bin\b|\bnot in\b)/i.test(q) || /\border by\b/i.test(q);
}

/** Plain words become `type = page AND text ~ "..."`; a CQL query is kept. `space` narrows either. */
export function buildCql(query: string, space?: string): string {
  const q = query.trim();
  let cql = isCql(q) ? q : `type = page AND text ~ "${q.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim()}"`;
  if (space) {
    if (!SPACE_KEY.test(space)) throw new ConfluenceValidationError(400, { errorMessages: [`'${space}' is not a space key`] }, '');
    const order = /\border by\b[\s\S]*$/i.exec(cql);
    const main = order ? cql.slice(0, order.index).trim() : cql;
    cql = `(${main}) AND space = "${space}"${order ? ` ${order[0]}` : ''}`;
  }
  return cql;
}

export class ConfluenceClient implements ConfluencePort {
  private readonly episodes: EpisodeReporter;

  constructor(protected readonly o: ConfluenceClientOptions) {
    this.episodes = o.episodes ?? new EpisodeReporter('confluence');
  }

  /** The instance a page read, a search or a write is pinned to for its own calls. */
  private readonly pinned = new AsyncLocalStorage<string>();

  private map(): ProjectMap | undefined {
    return (this.o.route ?? projectMap)();
  }

  private primary(): string {
    return normalizeConfluenceUrl(this.o.baseUrl()) || normalizeConfluenceUrl(this.map()?.primaryConfluence());
  }

  /** Every Confluence instance, the primary first. */
  instances(): string[] {
    return [...new Set([this.primary(), ...(this.map()?.confluenceInstances() ?? [])].map(normalizeConfluenceUrl).filter(Boolean))];
  }

  /**
   * The Confluence address. the instance of the call in progress (a page address on a known host, a space of a project, the ticket the work
   * runs for), else the primary.
   */
  baseUrl(): string {
    const pinned = this.pinned.getStore();
    if (pinned) return pinned;
    return this.ticketInstance() || this.primary();
  }

  /** The instance of the ticket the work runs for, when it has one. */
  private ticketInstance(): string | undefined {
    const scoped = ticketInScope();
    return (scoped && /-\d+$/.test(scoped) && normalizeConfluenceUrl(this.map()?.confluenceOfIssue(scoped))) || undefined;
  }

  /** The instance a page reference names by its host, when J.O.B.S knows that host (a token never goes to another). */
  private instanceOfRef(ref: string): string | undefined {
    if (!/^https?:\/\//i.test(ref.trim())) return undefined;
    const host = hostOf(ref);
    if (host && host === hostOf(this.primary())) return this.primary();
    return normalizeConfluenceUrl(this.map()?.confluenceOfHost(host)) || undefined;
  }

  private on<T>(base: string | undefined, fn: () => Promise<T>): Promise<T> {
    return base && !this.pinned.getStore() ? this.pinned.run(base, fn) : fn();
  }

  private spaceInstance(space: string | undefined): string | undefined {
    return space ? normalizeConfluenceUrl(this.map()?.confluenceOfSpace(space)) || undefined : undefined;
  }

  flavor(): 'cloud' | 'datacenter' {
    const base = this.baseUrl();
    try {
      return base && isCloudHost(new URL(base).host) ? 'cloud' : 'datacenter';
    } catch {
      return 'datacenter';
    }
  }

  /** The address, a new token or sign-in, or a changed email: forget what was remembered. */
  reset(): void {
    this.o.credentials.reset();
  }

  sourceOf(): string | undefined {
    const base = this.baseUrl();
    return base ? this.o.credentials.sourceOf(new URL(base).host) : undefined;
  }

  // ------------------------------------------------------------------------------------------------------------------ transport

  /** One authorised call; a 401 asks the credential sources again once. There is no DELETE: the method type does not allow one. */
  protected async call(method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, opts: { write?: boolean } = {}): Promise<unknown> {
    const base = this.baseUrl();
    if (!base) throw new ConfluenceNotConfigured('url');
    let parsed: URL;
    try {
      parsed = new URL(base);
    } catch {
      throw new ConfluenceValidationError(400, { errorMessages: [`The Confluence address must start with https://: "${base}". Check jobs.confluence.url.`] }, '');
    }
    if (parsed.protocol === 'http:' && !isLocal(parsed.host)) throw new ConfluenceInsecureUrlError(parsed.host);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new ConfluenceValidationError(400, { errorMessages: [`The Confluence address must start with https://: "${base}".`] }, '');
    const host = parsed.host;
    const url = `${base}${isCloudHost(host) ? '/wiki' : ''}/rest/api${path}`;
    for (let pass = 0; ; pass++) {
      const cred = await this.o.credentials.resolve(host);
      if (!cred) {
        this.episodes.file('access', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'no-credential' });
        throw new ConfluenceNotConfigured('token');
      }
      const email = base === this.primary() ? this.o.email?.()?.trim() : undefined;
      const authorization = email ? `Basic ${Buffer.from(`${email}:${cred.token}`).toString('base64')}` : `Bearer ${cred.token}`;
      const res = await this.o.http.request({
        method,
        url,
        headers: { authorization, accept: 'application/json', 'x-atlassian-token': 'no-check', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        // A write that was perhaps applied must never be sent twice by a retry.
        ...(opts.write ? { retries: 0 } : {}),
      });
      if (res.status === 401 && !looksLikeHtml(res)) {
        this.o.trace?.(`[jobs-confluence] ${host} refused the credential from ${cred.source} (401)`);
        if (res.headers['x-authentication-denied-reason']?.toUpperCase().includes('CAPTCHA')) {
          this.episodes.file('access', { outcome: 'gave-up', attempts: pass + 1, via: 'none', stage: 'captcha', sample: 'HTTP 401', subject: cred.source });
          throw new ConfluenceCaptchaError(host);
        }
        if (pass === 0 && (await this.o.credentials.refresh(host, cred))) continue;
        this.o.credentials.invalidate(host);
        this.episodes.file('access', { outcome: 'gave-up', attempts: pass + 1, via: 'none', stage: 'refused', sample: 'HTTP 401', subject: cred.source });
        throw new ConfluenceAuthError(host);
      }
      return this.interpret(res, host, `${method} ${path.split('?')[0]}`, opts.write === true);
    }
  }

  private interpret(res: HttpResponse, host: string, what: string, write: boolean): unknown {
    // A redirect is never followed (the HTTP layer does not, and the token must not go with it); it is a wrong address, said with where it points.
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      this.episodes.file('html', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'redirect', sample: `HTTP ${res.status}` });
      const base = this.baseUrl();
      const origin = new URL(base).origin;
      const suggestion = /\/confluence$/i.test(base) || isCloudHost(host) ? '' : `${origin}/confluence`;
      throw new ConfluenceRedirectError(host, res.status, redirectTarget(res.headers.location, `${base}/rest/api`), suggestion);
    }
    if (isProxyBlock(res)) {
      this.episodes.file('html', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'proxy-or-login', sample: `HTTP ${res.status}` });
      throw new ConfluenceHtmlError(host, res.status);
    }
    if (res.status >= 200 && res.status < 300 && res.text.trim() === '') {
      this.episodes.settle();
      return undefined;
    }
    if (res.status === 403) {
      this.episodes.file('access', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'permission', sample: 'HTTP 403' });
      const b = parseConfluenceErrorBody(res.text);
      throw new ConfluenceForbiddenError(host, (b.errorMessages ?? []).join('; ').slice(0, 200));
    }
    if (res.status < 200 || res.status >= 300) {
      const b = parseConfluenceErrorBody(res.text);
      if (res.status === 404) throw new ConfluenceNotFoundError(b, what);
      if (res.status === 409) throw new ConfluenceValidationError(409, b, what, write && what.startsWith('PUT') ? 'the page changed since it was read (or the title is taken): view it again and retry' : 'a page with this title may already exist in the space');
      if (res.status === 400 || res.status === 422) throw new ConfluenceValidationError(res.status, b, what);
      throw new ConfluenceApiError(res.status, b, what);
    }
    try {
      const parsed = JSON.parse(res.text) as unknown;
      this.episodes.settle();
      return parsed;
    } catch {
      this.episodes.file('html', { outcome: 'gave-up', attempts: 1, via: 'none', stage: 'not-json', sample: `HTTP ${res.status}` });
      throw new ConfluenceNotJsonError(host, res.status, res.text);
    }
  }

  /** Every result of a paged list, `PAGE` at a time, up to `max`. */
  private async pageAll(path: string, max: number): Promise<Json[]> {
    const out: Json[] = [];
    let start = 0;
    const sep = path.includes('?') ? '&' : '?';
    while (out.length < max) {
      const limit = Math.min(PAGE, max - out.length);
      const raw = obj(await this.call('GET', `${path}${sep}start=${start}&limit=${limit}`));
      const results = arr(raw.results).map(obj);
      out.push(...results);
      start += results.length;
      const next = str(obj(raw._links).next);
      if (results.length === 0 || (!next && results.length < limit)) break;
    }
    return out.slice(0, max);
  }

  private pageUrl(p: Json): string {
    const base = this.baseUrl();
    const webui = str(obj(p._links).webui);
    const cloud = this.flavor() === 'cloud';
    if (webui) return `${base}${cloud ? '/wiki' : ''}${webui}`;
    const id = str(p.id);
    return cloud ? `${base}/wiki/spaces/${str(obj(p.space).key)}/pages/${id}` : `${base}/pages/viewpage.action?pageId=${id}`;
  }

  private refOf(p: Json): ConfluencePageRef {
    return { id: str(p.id), title: str(p.title), type: str(p.type) || 'page', spaceKey: str(obj(p.space).key), version: Number(obj(p.version).number) || 0, url: this.pageUrl(p) };
  }

  private async resolveId(ref: string): Promise<string> {
    const r = parsePageRef(ref);
    if ('id' in r) return r.id;
    const found = arr(obj(await this.call('GET', `/content?spaceKey=${encodeURIComponent(r.space)}&title=${encodeURIComponent(r.title)}&limit=1`)).results).map(obj)[0];
    if (!found || !str(found.id)) throw new ConfluenceNotFoundError({ errorMessages: [`no page titled '${r.title}' in space ${r.space}`] }, 'GET /content');
    return str(found.id);
  }

  // -------------------------------------------------------------------------------------------------------------------- reads

  async ping(): Promise<void> {
    await this.call('GET', '/space?limit=1');
  }

  async currentUser(): Promise<ConfluenceUser> {
    const v = obj(await this.call('GET', '/user/current'));
    return { name: str(v.username) || str(v.accountId), displayName: str(v.displayName), ...(str(v.email) ? { email: str(v.email) } : {}), ...(str(v.userKey) ? { key: str(v.userKey) } : {}) };
  }

  async spaces(limit = 200): Promise<ConfluenceSpace[]> {
    return (await this.pageAll('/space', limit)).map((s) => ({ key: str(s.key), name: str(s.name), type: str(s.type) })).filter((s) => s.key);
  }

  /**
   * A search in a space goes to that space's instance; one without a space to the instance of the ticket the work runs for, or to every
   * instance (each one's hits in turn, up to the limit). An instance that fails is left out and traced; only when all fail is the first failure thrown.
   */
  async search(q: ConfluenceSearchQuery): Promise<ConfluenceSearchHit[]> {
    if (!q.query.trim()) throw new ConfluenceValidationError(400, { errorMessages: ['a search needs a query'] }, '');
    const instances = this.instances();
    const scoped = ticketInScope();
    if (this.pinned.getStore() || instances.length < 2) return this.searchHere(q);
    const at = this.spaceInstance(q.space) ?? (scoped && /-\d+$/.test(scoped) ? normalizeConfluenceUrl(this.map()?.confluenceOfIssue(scoped)) || undefined : undefined);
    if (at || q.space) return this.on(at, () => this.searchHere(q));
    const limit = Math.max(1, q.limit ?? 25);
    const hits: ConfluenceSearchHit[] = [];
    const failures: unknown[] = [];
    for (const i of instances) {
      if (hits.length >= limit) break;
      try {
        hits.push(...(await this.on(i, () => this.searchHere({ ...q, limit: limit - hits.length }))));
      } catch (err) {
        failures.push(err);
        this.o.trace?.(`[jobs-confluence] ${hostOf(i)} left out of a search: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (failures.length === instances.length) throw failures[0];
    return hits.slice(0, limit);
  }

  private async searchHere(q: ConfluenceSearchQuery): Promise<ConfluenceSearchHit[]> {
    const cql = buildCql(q.query, q.space);
    const rows = await this.pageAll(`/content/search?cql=${encodeURIComponent(cql)}&expand=space,version`, Math.max(1, q.limit ?? 25));
    return rows.map((p): ConfluenceSearchHit => ({ id: str(p.id), title: str(p.title), type: str(p.type) || 'page', spaceKey: str(obj(p.space).key), url: this.pageUrl(p), excerpt: str(p.excerpt).replace(/\s+/g, ' ').trim() })).filter((h) => h.id);
  }

  view(ref: string, format: ConfluenceFormat = 'markdown'): Promise<ConfluencePageContent> {
    return this.on(this.instanceOfRef(ref), () => this.viewHere(ref, format));
  }

  private async viewHere(ref: string, format: ConfluenceFormat = 'markdown'): Promise<ConfluencePageContent> {
    const id = await this.resolveId(ref);
    const p = obj(await this.call('GET', `/content/${id}?expand=body.storage,version,space,ancestors`));
    const storage = str(obj(obj(p.body).storage).value);
    const by = obj(obj(p.version).by);
    return {
      ...this.refOf(p),
      format,
      body: format === 'storage' ? storage : format === 'text' ? storageToText(storage) : storageToMarkdown(storage),
      ...(str(by.displayName) ? { author: str(by.displayName) } : {}),
      ...(str(obj(p.version).when) ? { updated: str(obj(p.version).when) } : {}),
      ancestors: arr(p.ancestors).map((a) => ({ id: str(obj(a).id), title: str(obj(a).title) })).filter((a) => a.id),
    };
  }

  children(ref: string, depth = 1): Promise<ConfluencePageRef[]> {
    return this.on(this.instanceOfRef(ref), () => this.childrenHere(ref, depth));
  }

  private async childrenHere(ref: string, depth = 1): Promise<ConfluencePageRef[]> {
    const root = await this.resolveId(ref);
    const maxDepth = Math.min(Math.max(1, Math.trunc(depth) || 1), MAX_DEPTH);
    const out: ConfluencePageRef[] = [];
    const walk = async (parent: string, level: number): Promise<void> => {
      if (out.length >= MAX_CHILDREN) return;
      for (const p of await this.pageAll(`/content/${parent}/child/page?expand=version,space`, MAX_CHILDREN - out.length)) {
        if (out.length >= MAX_CHILDREN) return;
        const r = { ...this.refOf(p), parentId: parent, depth: level };
        if (!r.id) continue;
        out.push(r);
        if (level < maxDepth) await walk(r.id, level + 1);
      }
    };
    await walk(root, 1);
    return out;
  }

  comments(ref: string): Promise<ConfluenceComment[]> {
    return this.on(this.instanceOfRef(ref), () => this.commentsHere(ref));
  }

  private async commentsHere(ref: string): Promise<ConfluenceComment[]> {
    const id = await this.resolveId(ref);
    return (await this.pageAll(`/content/${id}/child/comment?expand=body.storage,version&depth=all`, 200)).map((c): ConfluenceComment => {
      const raw = str(obj(obj(c.body).storage).value);
      const v = obj(c.version);
      return { id: str(c.id), author: str(obj(v.by).displayName) || str(obj(v.by).username), created: str(v.when), body: storageToMarkdown(raw), jobsWritten: hasProvenanceMarker(storageToText(raw)) };
    });
  }

  attachments(ref: string): Promise<ConfluenceAttachment[]> {
    return this.on(this.instanceOfRef(ref), () => this.attachmentsHere(ref));
  }

  private async attachmentsHere(ref: string): Promise<ConfluenceAttachment[]> {
    const id = await this.resolveId(ref);
    const base = this.baseUrl();
    const cloud = this.flavor() === 'cloud' ? '/wiki' : '';
    return (await this.pageAll(`/content/${id}/child/attachment?expand=version`, 200)).map((a): ConfluenceAttachment => {
      const ext = obj(a.extensions);
      const meta = obj(a.metadata);
      const dl = str(obj(a._links).download);
      return { id: str(a.id), title: str(a.title), mediaType: str(ext.mediaType) || str(meta.mediaType), size: Number(ext.fileSize) || 0, downloadUrl: dl.startsWith('/') ? `${base}${cloud}${dl}` : '' };
    }).filter((a) => a.id);
  }

  // -------------------------------------------------------------------------------------------------------------------- writes

  private guard(write: ConfluenceWrite): string {
    if (this.o.allowWrite?.() !== true) throw new ConfluenceWriteRefused();
    return assertRunId(write.runId);
  }

  /** Markdown in, storage out, the provenance marker last (once). A marker already at the end is replaced, not doubled. */
  private marked(markdown: string, runId: string): string {
    return markWrite(markdownToStorage(markdown.replace(MD_MARKER_TAIL, '')).replace(HTML_MARKER_TAIL, ''), runId, 'html').replace(/\n\n(<hr\/><p><em>Written by)/, '$1');
  }

  create(input: { title: string; spaceKey: string; markdown: string; parentId?: string }, write: ConfluenceWrite): Promise<{ id: string; title: string; version: number; url: string }> {
    const at = this.spaceInstance(input.spaceKey);
    // several sites, and neither the space nor the ticket says which: asking beats a page on the wrong one
    if (!at && !this.pinned.getStore() && this.instances().length > 1 && !this.ticketInstance()) {
      return Promise.reject(new ConfluenceValidationError(400, { errorMessages: [`the space ${input.spaceKey} belongs to no project J.O.B.S knows, and there are ${this.instances().length} Confluence sites: add the space to its project in Setup`] }, ''));
    }
    return this.on(at, () => this.createHere(input, write));
  }

  private async createHere(input: { title: string; spaceKey: string; markdown: string; parentId?: string }, write: ConfluenceWrite): Promise<{ id: string; title: string; version: number; url: string }> {
    const runId = this.guard(write);
    if (!input.title.trim()) throw new ConfluenceValidationError(400, { errorMessages: ['a page needs a title'] }, '');
    if (!SPACE_KEY.test(input.spaceKey)) throw new ConfluenceValidationError(400, { errorMessages: [`'${input.spaceKey}' is not a space key`] }, '');
    if (input.parentId !== undefined && !/^\d{1,18}$/.test(input.parentId)) throw new ConfluenceValidationError(400, { errorMessages: [`'${input.parentId}' is not a page id`] }, '');
    const made = obj(
      await this.call(
        'POST',
        '/content',
        {
          type: 'page',
          title: input.title.trim(),
          space: { key: input.spaceKey },
          ...(input.parentId ? { ancestors: [{ id: input.parentId }] } : {}),
          body: { storage: { value: this.marked(input.markdown, runId), representation: 'storage' } },
        },
        { write: true },
      ),
    );
    if (!str(made.id)) throw new ConfluenceNotJsonError(new URL(this.baseUrl()).host, 201, 'the answer to a create had no page id');
    return { id: str(made.id), title: str(made.title) || input.title.trim(), version: Number(obj(made.version).number) || 1, url: this.pageUrl(made) };
  }

  update(ref: string, input: { markdown: string; title?: string; expectedVersion?: number }, write: ConfluenceWrite): Promise<{ id: string; title: string; version: number; url: string }> {
    return this.on(this.instanceOfRef(ref), () => this.updateHere(ref, input, write));
  }

  private async updateHere(ref: string, input: { markdown: string; title?: string; expectedVersion?: number }, write: ConfluenceWrite): Promise<{ id: string; title: string; version: number; url: string }> {
    const runId = this.guard(write);
    const id = await this.resolveId(ref);
    const cur = obj(await this.call('GET', `/content/${id}?expand=version,space`));
    const version = Number(obj(cur.version).number) || 0;
    if (input.expectedVersion !== undefined && input.expectedVersion !== version) {
      throw new ConfluenceValidationError(409, { errorMessages: [`page ${id} is at version ${version}, not ${input.expectedVersion}`] }, `PUT /content/${id}`, 'it changed since it was read: view it again and retry');
    }
    const done = obj(
      await this.call(
        'PUT',
        `/content/${id}`,
        {
          id,
          type: str(cur.type) || 'page',
          title: input.title?.trim() || str(cur.title),
          version: { number: version + 1 },
          body: { storage: { value: this.marked(input.markdown, runId), representation: 'storage' } },
        },
        { write: true },
      ),
    );
    return { id, title: str(done.title) || str(cur.title), version: Number(obj(done.version).number) || version + 1, url: this.pageUrl({ ...cur, ...done, space: obj(done.space).key ? done.space : cur.space }) };
  }

  comment(ref: string, markdown: string, write: ConfluenceWrite): Promise<{ id: string }> {
    return this.on(this.instanceOfRef(ref), () => this.commentHere(ref, markdown, write));
  }

  private async commentHere(ref: string, markdown: string, write: ConfluenceWrite): Promise<{ id: string }> {
    const runId = this.guard(write);
    const id = await this.resolveId(ref);
    const made = obj(await this.call('POST', '/content', { type: 'comment', container: { id, type: 'page' }, body: { storage: { value: this.marked(markdown, runId), representation: 'storage' } } }, { write: true }));
    return { id: str(made.id) };
  }
}
