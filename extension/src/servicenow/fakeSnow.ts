// An in-memory ServiceNow at the HTTP transport level, for tests: the OAuth token address and the Table API (`/api/now/table`), enough
// of the encoded query language for what the client sends (`a=b`, `aINx,y`, `a.b=c` on a reference, `^` and ORDERBY), journal fields and
// `sysparm_display_value=all`. It records every request (with the authorization header's kind, never compared by value in a message).
// Never talks to a network.

import { createHash } from 'node:crypto';
import type { HttpRequest, HttpResponse, HttpTransport } from '../github/http.js';

export interface FakeField {
  value: string;
  display?: string;
}
export type FakeRow = Record<string, string | FakeField>;

export interface FakeSnowSetup {
  /** The instance origin; default https://fake.service-now.test. */
  origin?: string;
  /** Full token address; default `<origin>/oauth_token.do`. */
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  /** Require the client in an HTTP basic header instead of the form. */
  basicClientAuth?: boolean;
  expiresIn?: number;
  /** The redirect address registered for the client (your login); default https://localhost/callback. */
  redirectUri?: string;
  /** false: your login needs the client secret too (a confidential client). Default: a public client (PKCE alone). */
  publicClient?: boolean;
  /** false: your login gets no refresh token. */
  refreshTokens?: boolean;
  /** A live session the fake accepts: its whole Cookie header. */
  sessionCookie?: string;
  /** With this on, a session also needs the X-UserToken (as some instances' APIs do). */
  sessionNeedsToken?: boolean;
  /** The X-UserToken the session must send when `sessionNeedsToken`. */
  sessionToken?: string;
  /** A table query this returns text for is refused with 400 and that text as ServiceNow's own error (an invalid encoded query). */
  rejectQuery?: (table: string, query: string) => string | undefined;
  /** Tables where a POST (insert) is refused with 403, as an ACL would. */
  readOnlyTables?: string[];
  /** Fields a PUT silently drops (answering 200), as a field ACL does for an account that may not write them. */
  readOnlyFields?: string[];
  /** Queries on sys_choice are refused (403), as some instances do for some roles; the form metadata still has the choices. */
  choiceTableHidden?: boolean;
  /** No /api/now/ui/meta (an older instance): choices come from sys_choice. */
  noUiMeta?: boolean;
  /** sys_journal_field answers no rows (as for most accounts); the record's comments_and_work_notes still shows the journal. */
  journalTableHidden?: boolean;
  tables?: Record<string, FakeRow[]>;
  /** The sys_id `javascript:gs.getUserID()` stands for in a query (who is signed in); unset, it matches nothing. */
  signedInUser?: string;
  /** Make one path answer a fixed response (matched on `METHOD /path`, no query). */
  fixed?: Record<string, HttpResponse>;
}

export interface FakeRequestLog {
  method: string;
  path: string;
  params: Record<string, string>;
  body?: unknown;
  auth: 'bearer' | 'basic' | 'none' | 'session';
  userToken?: string;
}

const json = (status: number, body: unknown): HttpResponse => ({ status, headers: { 'content-type': 'application/json' }, text: JSON.stringify(body) });

let sysIdSeq = 0;
/** A fresh 32-hex sys_id. */
export function fakeSysId(): string {
  sysIdSeq++;
  return sysIdSeq.toString(16).padStart(32, 'a');
}

export class FakeSnow implements HttpTransport {
  readonly origin: string;
  readonly tokenUrl: string;
  readonly requests: FakeRequestLog[] = [];
  readonly tables: Record<string, FakeRow[]>;
  /** Journal entries written through `comments` / `work_notes`, per sys_id. */
  readonly journal: { sysId: string; field: 'comments' | 'work_notes'; text: string }[] = [];
  private readonly live = new Set<string>();
  /** The cookies the fake accepts as a live session. */
  readonly sessions = new Set<string>();
  readonly sessionToken: string;
  mints = 0;

  constructor(private readonly setup: FakeSnowSetup = {}) {
    this.origin = setup.origin ?? 'https://fake.service-now.test';
    this.tokenUrl = setup.tokenUrl ?? `${this.origin}/oauth_token.do`;
    this.tables = setup.tables ?? {};
    this.sessionToken = setup.sessionToken ?? 'g_ck_fake';
    if (setup.sessionCookie) this.sessions.add(setup.sessionCookie);
  }

  /** Every issued token and session stops working (as when they expire on the server). */
  revokeAll(): void {
    this.live.clear();
    this.sessions.clear();
  }

  writes(): FakeRequestLog[] {
    return this.requests.filter((r) => r.method !== 'GET' && !r.path.endsWith('/oauth_token.do') && `${this.origin}${r.path}` !== this.tokenUrl);
  }

  async send(req: HttpRequest): Promise<HttpResponse> {
    const u = new URL(req.url);
    const params = Object.fromEntries(u.searchParams.entries());
    const authz = req.headers?.authorization ?? '';
    const cookie = req.headers?.cookie ?? '';
    const userToken = req.headers?.['x-usertoken'];
    const auth: FakeRequestLog['auth'] = authz.startsWith('Bearer ') ? 'bearer' : authz.startsWith('Basic ') ? 'basic' : cookie ? 'session' : 'none';
    let body: unknown;
    if (req.body !== undefined) {
      try {
        body = JSON.parse(req.body);
      } catch {
        body = Object.fromEntries(new URLSearchParams(req.body).entries());
      }
    }
    this.requests.push({ method: req.method, path: u.pathname, params, ...(body !== undefined ? { body } : {}), auth, ...(userToken ? { userToken } : {}) });
    const fixed = this.setup.fixed?.[`${req.method} ${u.pathname}`];
    if (fixed) return fixed;
    if (`${u.origin}${u.pathname}` === this.tokenUrl) return this.token(req, body as Record<string, string>);
    if (u.origin !== this.origin) return json(404, { error: { message: 'unknown host' } });
    // A session: the right cookie, plus the X-UserToken (g_ck) that the instance wants (this fake insists on it, as some instances do for the API).
    const sessionOk = auth === 'session' && this.sessions.has(cookie) && (!this.setup.sessionNeedsToken || userToken === this.sessionToken);
    const bearerOk = auth === 'bearer' && this.live.has(authz.slice(7));
    if (!sessionOk && !bearerOk) return json(401, { error: { message: 'User Not Authenticated', detail: 'Required to provide Auth information' }, status: 'failure' });
    const meta = /^\/api\/now\/ui\/meta\/([a-z0-9_]+)$/.exec(u.pathname);
    if (meta && req.method === 'GET') {
      if (this.setup.noUiMeta) return json(404, { error: { message: 'not found' } });
      const t = meta[1]!;
      const columns: Record<string, { choices: { value: string; label: string }[] }> = {};
      const live = (this.tables.sys_choice ?? []).filter((c) => this.val(c.inactive) !== 'true' && (!this.val(c.language) || this.val(c.language) === 'en'));
      const hasOwn = new Set(live.filter((c) => this.val(c.name) === t).map((c) => this.val(c.element)));
      for (const c of live) {
        const name = this.val(c.name);
        // As a dictionary override does: the table's own choices replace those inherited from task.
        if (name !== t && (name !== 'task' || hasOwn.has(this.val(c.element)))) continue;
        const col = (columns[this.val(c.element)] ??= { choices: [] });
        if (!col.choices.some((x) => x.value === this.val(c.value))) col.choices.push({ value: this.val(c.value), label: this.val(c.label) });
      }
      return json(200, { result: { columns } });
    }
    if (this.setup.choiceTableHidden && u.pathname === '/api/now/table/sys_choice' && params.sysparm_query)
      return json(403, { error: { message: 'Insufficient rights to query records', detail: 'Field(s) present in the query do not have permission to be read' }, status: 'failure' });
    const m = /^\/api\/now\/table\/([a-z0-9_]+)(?:\/([0-9a-f]{32}))?$/.exec(u.pathname);
    if (!m) return json(400, { error: { message: 'Invalid path' } });
    const [, table, sysId] = m;
    if (req.method === 'GET' && !sysId) {
      const bad = this.setup.rejectQuery?.(table!, params.sysparm_query ?? '');
      if (bad) return json(400, { error: { message: 'Invalid query', detail: bad }, status: 'failure' });
    }
    if (req.method === 'GET' && !sysId) return json(200, { result: this.select(table!, params).map((r) => this.render(r, params)) });
    if (req.method === 'POST' && !sysId) {
      if (this.setup.readOnlyTables?.includes(table!)) return json(403, { error: { message: 'Operation Failed', detail: 'ACL Exception Insert Failed due to security constraints' }, status: 'failure' });
      const row: FakeRow = { sys_id: fakeSysId(), number: `${table === 'incident' ? 'INC' : 'REC'}${String(9_000_000 + (this.tables[table!]?.length ?? 0)).padStart(9, '0')}` };
      for (const [k, v] of Object.entries((body ?? {}) as Record<string, string>)) row[k] = { value: v, display: this.displayFor(table!, k, v) };
      (this.tables[table!] ??= []).push(row);
      return json(201, { result: this.render(row, params) });
    }
    const rows = this.tables[table!] ?? [];
    const row = rows.find((r) => this.val(r.sys_id) === sysId);
    if (!row) return json(404, { error: { message: 'No Record found', detail: 'Record doesn\'t exist or ACL restricts the record retrieval' }, status: 'failure' });
    if (req.method === 'GET') return json(200, { result: this.render(row, params) });
    if (req.method === 'PUT') {
      let applied = false;
      for (const [k, v] of Object.entries((body ?? {}) as Record<string, string>)) {
        if (this.setup.readOnlyFields?.includes(k)) continue;
        applied = true;
        if (k === 'comments' || k === 'work_notes') {
          this.journal.push({ sysId: sysId!, field: k, text: v });
          (this.tables.sys_journal_field ??= []).unshift({ sys_id: fakeSysId(), element_id: sysId!, element: k, value: v, sys_created_by: 'jobs.client', sys_created_on: '2026-11-02 10:00:00' });
        } else row[k] = { value: v, display: this.displayFor(table!, k, v) };
      }
      if (applied) row.sys_mod_count = String(Number(this.val(row.sys_mod_count) || '0') + 1);
      return json(200, { result: this.render(row, params) });
    }
    return json(405, { error: { message: 'Method not allowed' } });
  }

  private token(req: HttpRequest, form: Record<string, string>): HttpResponse {
    let id = form.client_id;
    let secret = form.client_secret;
    const authz = req.headers?.authorization ?? '';
    if (this.setup.basicClientAuth) {
      if (!authz.startsWith('Basic ')) return json(401, { error: 'invalid_client', error_description: 'client authentication failed' });
      const [a, b] = Buffer.from(authz.slice(6), 'base64').toString('utf8').split(':');
      id = decodeURIComponent(a ?? '');
      secret = decodeURIComponent(b ?? '');
    }
    if (form.grant_type === 'authorization_code' || form.grant_type === 'refresh_token') return this.userGrant(form, id, secret);
    if (form.grant_type !== 'client_credentials') return json(400, { error: 'unsupported_grant_type', error_description: 'grant type not supported' });
    if (id !== (this.setup.clientId ?? 'client-1') || secret !== (this.setup.clientSecret ?? 'secret-1')) return json(401, { error: 'invalid_client', error_description: 'access_denied' });
    this.mints++;
    const token = `fake-token-${this.mints}`;
    this.live.add(token);
    return json(200, { access_token: token, token_type: 'Bearer', expires_in: this.setup.expiresIn ?? 1799, scope: form.scope ?? 'useraccount' });
  }

  // ---- your own login: the browser step, the code and the refresh -----------------------------------------------------------------

  private readonly codes = new Map<string, { challenge: string; redirectUri: string | undefined; clientId: string }>();
  private readonly refreshTokens = new Set<string>();
  /** Codes and refresh tokens handed out (a code works once). */
  userMints = 0;

  /**
   * The browser: opens the sign-in address, "signs in", and answers the address the browser ends on (`redirect_uri?code&state`), or the
   * one with `error=access_denied` when `deny`. Checks what a real sign-in checks: the client, the redirect address, a S256 challenge.
   */
  authorize(signInUrl: string, opts: { deny?: boolean; redirectUri?: string } = {}): string {
    const u = new URL(signInUrl);
    const p = u.searchParams;
    const allowed = opts.redirectUri ?? this.setup.redirectUri ?? 'https://localhost/callback';
    if (p.get('response_type') !== 'code' || p.get('code_challenge_method') !== 'S256' || !p.get('code_challenge')) throw new Error('fake sign-in: not a PKCE code request');
    if (p.get('client_id') !== (this.setup.clientId ?? 'client-1')) throw new Error('fake sign-in: unknown client');
    // No redirect_uri: the registered one is used, and the code exchange must then name none (RFC 6749 4.1.1, 4.1.3).
    const sent = p.get('redirect_uri');
    if (sent !== null && sent !== allowed) throw new Error('fake sign-in: redirect address not registered');
    const back = new URL(allowed);
    if (opts.deny) {
      back.searchParams.set('error', 'access_denied');
      back.searchParams.set('state', p.get('state') ?? '');
      return back.toString();
    }
    this.userMints++;
    const code = `code-${this.userMints}`;
    this.codes.set(code, { challenge: p.get('code_challenge')!, redirectUri: sent ?? undefined, clientId: p.get('client_id')! });
    back.searchParams.set('code', code);
    back.searchParams.set('state', p.get('state') ?? '');
    return back.toString();
  }

  private userGrant(form: Record<string, string>, id: string | undefined, secret: string | undefined): HttpResponse {
    if (id !== (this.setup.clientId ?? 'client-1')) return json(401, { error: 'invalid_client', error_description: 'unknown client' });
    if (this.setup.publicClient === false && secret !== (this.setup.clientSecret ?? 'secret-1')) return json(401, { error: 'invalid_client', error_description: 'client authentication failed' });
    if (form.grant_type === 'authorization_code') {
      const c = this.codes.get(form.code ?? '');
      this.codes.delete(form.code ?? '');
      if (!c) return json(400, { error: 'invalid_grant', error_description: 'code unknown or used' });
      if (c.redirectUri !== form.redirect_uri) return json(400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      const challenge = createHash('sha256').update(form.code_verifier ?? '').digest('base64url');
      if (challenge !== c.challenge) return json(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
    } else if (!this.refreshTokens.delete(form.refresh_token ?? '')) {
      return json(400, { error: 'invalid_grant', error_description: 'refresh token unknown or used' });
    }
    this.userMints++;
    const access = `user-token-${this.userMints}`;
    const refresh = `refresh-${this.userMints}`;
    this.live.add(access);
    if (this.setup.refreshTokens !== false) this.refreshTokens.add(refresh);
    const claims = Buffer.from(JSON.stringify({ sub: 'alice', preferred_username: 'alice.example' })).toString('base64url');
    return json(200, {
      access_token: access,
      token_type: 'Bearer',
      expires_in: this.setup.expiresIn ?? 3599,
      id_token: `eyJhbGciOiJub25lIn0.${claims}.`,
      ...(this.setup.refreshTokens !== false ? { refresh_token: refresh } : {}),
    });
  }

  private val(v: string | FakeField | undefined): string {
    return v === undefined ? '' : typeof v === 'string' ? v : v.value;
  }

  private displayFor(table: string, key: string, value: string): string {
    if (key === 'assigned_to') return this.val((this.tables.sys_user ?? []).find((u) => this.val(u.sys_id) === value)?.name) || value;
    if (key === 'assignment_group') return this.val((this.tables.sys_user_group ?? []).find((g) => this.val(g.sys_id) === value)?.name) || value;
    if (key === 'state') return this.val((this.tables.sys_choice ?? []).find((c) => (this.val(c.name) === table || this.val(c.name) === 'task') && this.val(c.element) === 'state' && this.val(c.value) === value)?.label) || value;
    return value;
  }

  private matches(row: FakeRow, term: string): boolean {
    if (term.startsWith('ORDERBY') || term === '') return true;
    const empty = /^([\w.]+)ISEMPTY$/.exec(term);
    if (empty) return this.val(row[empty[1]!]) === '';
    const like = /^([\w.]+)LIKE(.*)$/.exec(term);
    if (like) return this.val(row[like[1]!]).includes(like[2]!);
    const inM = /^([\w.]+)IN(.*)$/.exec(term);
    if (inM) return inM[2]!.split(',').includes(this.val(row[inM[1]!]));
    const eq = /^([\w.]+)=(.*)$/.exec(term);
    if (!eq) return false;
    const [, key, asked] = eq;
    const want = asked === 'javascript:gs.getUserID()' ? (this.setup.signedInUser ?? '\u0000') : asked;
    const dot = key!.split('.');
    if (dot.length === 2 && dot[0] === 'assigned_to') {
      const user = (this.tables.sys_user ?? []).find((u) => this.val(u.sys_id) === this.val(row.assigned_to));
      return !!user && this.val(user[dot[1]!]) === want;
    }
    return this.val(row[key!]) === want;
  }

  private select(table: string, params: Record<string, string>): FakeRow[] {
    if (table === 'sys_journal_field' && this.setup.journalTableHidden) return [];
    // `^OR<term>` joins the term before it (the ITSM read asks "assigned to me OR in my group OR ..."), the groups are ANDed.
    const clauses: string[][] = [];
    for (const t of (params.sysparm_query ?? '').split('^')) {
      if (t.startsWith('OR') && !t.startsWith('ORDERBY') && clauses.length > 0) clauses[clauses.length - 1]!.push(t.slice(2));
      else clauses.push([t]);
    }
    const rows = (this.tables[table] ?? []).filter((r) => clauses.every((c) => c.some((t) => this.matches(r, t))));
    const offset = Number(params.sysparm_offset ?? 0);
    const limit = Number(params.sysparm_limit ?? 10000);
    return rows.slice(offset, offset + limit);
  }

  private render(row: FakeRow, params: Record<string, string>): Record<string, unknown> {
    const fields = params.sysparm_fields ? params.sysparm_fields.split(',') : Object.keys(row);
    const all = params.sysparm_display_value === 'all';
    const out: Record<string, unknown> = {};
    for (const f of fields) {
      let v = row[f];
      if (v === undefined && f === 'sys_mod_count') v = '0';
      if (v === undefined && f === 'comments_and_work_notes') {
        const id = this.val(row.sys_id);
        v = this.journal
          .filter((j) => j.sysId === id)
          .reverse()
          .map((j) => `2026-11-03 14:01:17 - Alice Example (${j.field === 'work_notes' ? 'Work notes' : 'Additional comments'})\n${j.text}\n\n`)
          .join('');
      }
      if (v === undefined) continue;
      const value = this.val(v);
      const display = typeof v === 'string' ? value : (v.display ?? value);
      out[f] = all ? { value, display_value: display } : value;
    }
    return out;
  }
}
