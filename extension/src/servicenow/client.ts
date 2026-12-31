// J.O.B.S's own ServiceNow client: the REST Table API (`/api/now/table/<table>`) over the shared HTTP layer (`github/http.ts`: proxy, CA,
// retries, "web page instead of JSON"). No third-party CLI, no MCP. vscode-free.
//
// Reads ask for `sysparm_display_value=all` and hand back `{ value, display }` per field. Writes are `PUT /api/now/table/<table>/<sys_id>`
// (ServiceNow's PUT changes only the fields sent, like PATCH), are never retried (a write that was perhaps applied must not be sent twice),
// and every text a write puts on a record carries the provenance marker "Written by J.O.B.S — run <id>". Writes made with an OAuth
// client-credentials token are recorded by ServiceNow as the client's own service account, not as the person.

import { HttpClient, isProxyBlock, looksLikeHtml, type HttpResponse } from '../github/http.js';
import { assertRunId, markWrite } from '../provenance/index.js';
import { SnowAuth } from './auth.js';
import type { SnowLoginFlow } from './userLogin.js';
import type { SnowSessionStore } from './session.js';
import type { BrowserLogin } from './browserLogin.js';
import { SnowApiError, SnowAuthError, SnowForbiddenError, SnowHtmlError, SnowNotApplied, SnowNotConfigured, SnowNotFound, SnowNotJsonError, UnknownChoiceError, snowErrorDetail } from './errors.js';
import { checkTable, RECORD_NUMBER, SYS_ID, tableForNumber, type SnowChoice, type SnowField, type SnowGroupRef, type SnowJournalEntry, type SnowQuery, type SnowRecord, type SnowUserRef, type SnowWrite } from './types.js';

const PAGE = 100;
/** Fields a list shows when the caller names none. */
export const DEFAULT_LIST_FIELDS = ['number', 'short_description', 'state', 'priority', 'assigned_to', 'assignment_group', 'sys_updated_on'] as const;

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : '');

export interface SnowClientOptions {
  http: HttpClient;
  auth: SnowAuth;
  /** Your own login (absent: this host offers none). */
  login?: SnowLoginFlow;
  /** Where your pasted browser session is kept (absent: this host offers none). */
  sessions?: SnowSessionStore;
  /** The J.O.B.S browser login (absent: this host offers none). */
  browser?: BrowserLogin;
  /** Read at each call, so a changed `jobs.servicenow.url` is used by the next one. */
  baseUrl: () => string | undefined;
  /** A user name that stands for the person (JOBS_SERVICENOW_USER); unset, the person is whoever is signed in (`me`). */
  user?: () => string | undefined;
  trace?: (line: string) => void;
}

/** Any address of the instance (a portal page, a record page, `/api/now/...`) gives its origin: `https://<instance>.service-now.com`. */
export function normalizeSnowUrl(raw: string | undefined): string {
  const t = (raw ?? '').trim();
  if (!t) return '';
  try {
    const u = new URL(t);
    return /^https?:$/.test(u.protocol) ? u.origin : t.replace(/\/+$/, '');
  } catch {
    return t.replace(/\/+$/, '');
  }
}

/** One field of a `display_value=all` answer (`{ value, display_value, link? }`), or a bare value. */
function field(v: unknown): SnowField {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Json;
    const value = str(o.value);
    return { value, display: 'display_value' in o ? str(o.display_value) : value };
  }
  const s = str(v);
  return { value: s, display: s };
}

export function flattenRecord(raw: unknown): SnowRecord {
  const out: SnowRecord = {};
  for (const [k, v] of Object.entries(obj(raw))) out[k] = field(v);
  return out;
}

/** The fields an update reads back to check that what was sent was applied. */
const CHECKED_FIELDS = ['state', 'assigned_to', 'assignment_group', 'close_code'];
const JOURNAL_FIELDS = new Set(['comments', 'work_notes', 'close_notes']);

/** `2026-11-03 14:01:17 - Alice Example (Additional comments)\ntext\n\n` blocks, as ServiceNow shows a journal, into entries. */
export function parseJournalText(text: string): SnowJournalEntry[] {
  const head = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) - (.+?) \((Additional comments|Work notes)\)$/gm;
  const marks = [...text.matchAll(head)];
  return marks.map((m, i) => ({
    field: m[3] === 'Work notes' ? 'work_notes' : 'comments',
    by: m[2]!,
    at: m[1]!,
    text: text.slice(m.index! + m[0].length, i + 1 < marks.length ? marks[i + 1]!.index : undefined).trim(),
  }));
}

const NAIVE = /^(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d)$/;
const naiveMs = (v: string): number | undefined => {
  const m = NAIVE.exec(v.trim());
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])) : undefined;
};

/** How far the person's shown time is ahead of UTC (ms), from one datetime field read as `{ value (UTC), display (their zone) }`. 0 when it cannot be told. */
export function zoneOffsetMs(f: SnowField | undefined): number {
  const stored = naiveMs(f?.value ?? '');
  const shown = naiveMs(f?.display ?? '');
  return stored !== undefined && shown !== undefined ? shown - stored : 0;
}

/** A stamp as the person's zone shows it (`2026-11-03 15:01:17`) as the UTC stamp ServiceNow stores (`2026-11-03 14:01:17`). Anything else is kept as it is. */
export function shownToUtc(shown: string, offsetMs: number): string {
  const t = naiveMs(shown);
  return t === undefined ? shown : new Date(t - offsetMs).toISOString().slice(0, 19).replace('T', ' ');
}

/** A value inside an encoded query: `^` separates terms and a newline ends the query, so neither may appear. */
function queryValue(v: string, what: string): string {
  if (/[\^\r\n]/.test(v)) throw new Error(`${what} '${v}' cannot contain ^ or a line break`);
  return v;
}

export class SnowClient {
  constructor(protected readonly o: SnowClientOptions) {}

  baseUrl(): string {
    return normalizeSnowUrl(this.o.baseUrl());
  }

  configuredUser(): string | undefined {
    return this.o.user?.()?.trim() || undefined;
  }

  /** The link a person opens for one record. */
  recordUrl(table: string, sysId: string): string {
    return `${this.baseUrl()}/${table}.do?sys_id=${sysId}`;
  }

  /** A changed setting or secret: sign in again on the next call. */
  reset(): void {
    this.o.auth.reset();
    this.who = undefined;
  }

  /** Signs in (mints or refreshes a token, or reads your session) without calling the Table API. Says where it came from, never the token. */
  async signIn(): Promise<string> {
    const a = await this.o.auth.authorize();
    if (a.source === 'token') return 'a ready token from JOBS_SERVICENOW_TOKEN';
    if (a.source === 'session') return 'your browser session';
    const until = a.expiresAt ? ` (valid until ${new Date(a.expiresAt).toISOString().slice(11, 16)} UTC)` : '';
    return a.source === 'user' ? `your own login${until}` : `the OAuth client at ${new URL(this.o.auth.tokenEndpoint()).host}${until}`;
  }

  /** The auth, for the login commands. */
  get authority(): SnowAuth {
    return this.o.auth;
  }

  /** Your own login: start, finish, status, log out. */
  get login(): SnowLoginFlow {
    if (!this.o.login) throw new Error('This host offers no ServiceNow login.');
    return this.o.login;
  }

  /** Your pasted browser session: where it is kept (absent: this host offers none). */
  get sessions(): SnowSessionStore {
    if (!this.o.sessions) throw new Error('This host keeps no ServiceNow session.');
    return this.o.sessions;
  }

  /** Logs in through J.O.B.S's own browser window and keeps the session. True when a session was captured. */
  async browserLogin(opts: { silentFirst?: boolean; hiddenOnly?: boolean } = {}): Promise<boolean> {
    if (!this.o.browser) throw new Error('This host offers no browser login.');
    const s = await this.o.browser.login(opts);
    if (!s) return false;
    await this.sessions.set(s);
    this.o.auth.reset();
    return true;
  }

  /** The sign-in in VS Code's integrated browser can be used here (its tools are there). */
  canSignInEmbedded(): boolean {
    return this.o.browser?.hasEmbedded() === true;
  }

  /**
   * The sign-in in VS Code's integrated browser. The instance opens in a tab there, you sign in yourself, and J.O.B.S keeps the session once
   * you are in. Nothing is typed for you. `ok` is false with the reason in words.
   */
  async embeddedSignIn(opts: { quietOnly?: boolean } = {}): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!this.o.browser) throw new Error("This host offers no sign-in in VS Code's browser.");
    const r = await this.o.browser.embeddedLogin(opts);
    if (!r.ok) return { ok: false, reason: r.reason };
    await this.sessions.set(r.session);
    this.o.auth.reset();
    this.who = undefined;
    return { ok: true };
  }

  private who: Promise<SnowUserRef | undefined> | undefined;

  /**
   * Who the person is: the user named by JOBS_SERVICENOW_USER when set, else the user signed in (ServiceNow's own `gs.getUserID()`,
   * so it is whoever signed in to the session). Kept until the sign-in changes; a failed look is not kept.
   */
  me(): Promise<SnowUserRef | undefined> {
    const named = this.configuredUser();
    if (named) return this.user(named);
    this.who ??= this.query({ table: 'sys_user', query: 'sys_id=javascript:gs.getUserID()', fields: ['user_name', 'name'], limit: 1 }).then(
      ([u]) => {
        const ref = u?.sys_id?.value ? { sysId: u.sys_id.value, userName: u.user_name?.value ?? '', name: u.name?.display ?? '' } : undefined;
        if (!ref) this.who = undefined;
        return ref;
      },
      (err: unknown) => {
        this.who = undefined;
        throw err;
      },
    );
    return this.who;
  }

  // ------------------------------------------------------------------------------------------------------------------ transport

  protected async call(method: 'GET' | 'POST' | 'PUT', path: string, params: Record<string, string> = {}, body?: unknown, opts: { write?: boolean } = {}): Promise<unknown> {
    const base = this.baseUrl();
    if (!base) throw new SnowNotConfigured('url');
    if (!/^https?:\/\//i.test(base)) throw new Error(`The ServiceNow address must start with https:// (or http://): "${base}". Check jobs.servicenow.url.`);
    const host = new URL(base).host;
    const qs = new URLSearchParams(params).toString();
    const url = `${base}${path}${qs ? `?${qs}` : ''}`;
    const what = `${method} ${path}`;
    for (let pass = 0; ; pass++) {
      const authz = await this.o.auth.authorize();
      const res = await this.o.http.request({
        method,
        url,
        headers: { ...authz.headers, accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        ...(opts.write ? { retries: 0 } : {}),
      });
      if (res.status === 401 && !looksLikeHtml(res)) {
        // An expired token is minted (or your login refreshed) again once. A write is safe to send again here: a 401 was refused before anything was applied.
        if (pass === 0 && (await this.o.auth.invalidate(authz))) {
          this.o.trace?.(`[jobs-servicenow] ${host} refused the credential (401); signing in again`);
          continue;
        }
        throw new SnowAuthError(host, authz.source);
      }
      // Cookies the instance renewed on a good answer are kept, as the browser would keep them
      const renewed = res.headers['set-cookie'];
      if (renewed && authz.source === 'session' && res.status >= 200 && res.status < 300 && !looksLikeHtml(res)) await this.o.auth.absorbCookies(renewed).catch(() => undefined);
      return this.interpret(res, host, what);
    }
  }

  private interpret(res: HttpResponse, host: string, what: string): unknown {
    if (isProxyBlock(res) || looksLikeHtml(res)) throw new SnowHtmlError(host, res.status);
    if (res.status === 403) throw new SnowForbiddenError(host, snowErrorDetail(res.text));
    if (res.status === 404) throw new SnowNotFound(`${what.replace(/^\w+ \/api\/now\/table\//, '')} (HTTP 404${snowErrorDetail(res.text) ? `: ${snowErrorDetail(res.text)}` : ''})`);
    if (res.status < 200 || res.status >= 300) throw new SnowApiError(res.status, snowErrorDetail(res.text), what);
    if (res.text.trim() === '') return undefined;
    try {
      return JSON.parse(res.text) as unknown;
    } catch {
      throw new SnowNotJsonError(host, res.status);
    }
  }

  // ------------------------------------------------------------------------------------------------------------------- reads

  /** One page of a table. */
  async query(q: SnowQuery): Promise<SnowRecord[]> {
    const table = checkTable(q.table);
    const params: Record<string, string> = { sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true', sysparm_limit: String(Math.max(1, Math.min(q.limit ?? PAGE, 1000))) };
    if (q.query?.trim()) params.sysparm_query = q.query.trim();
    if (q.fields?.length) params.sysparm_fields = [...new Set(['sys_id', ...q.fields])].join(',');
    if (q.offset) params.sysparm_offset = String(q.offset);
    return arr(obj(await this.call('GET', `/api/now/table/${table}`, params)).result).map(flattenRecord);
  }

  /** Every record up to `max`, a page at a time. */
  async queryAll(q: Omit<SnowQuery, 'limit' | 'offset'>, max = 50): Promise<SnowRecord[]> {
    const out: SnowRecord[] = [];
    while (out.length < max) {
      const want = Math.min(PAGE, max - out.length);
      const page = await this.query({ ...q, limit: want, offset: out.length });
      out.push(...page);
      if (page.length < want) break;
    }
    return out;
  }

  async record(table: string, sysId: string, fields?: readonly string[]): Promise<SnowRecord> {
    if (!SYS_ID.test(sysId)) throw new Error(`'${sysId}' is not a sys_id (32 hex characters)`);
    const params: Record<string, string> = { sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true' };
    if (fields?.length) params.sysparm_fields = [...new Set(['sys_id', ...fields])].join(',');
    return flattenRecord(obj(await this.call('GET', `/api/now/table/${checkTable(table)}/${sysId}`, params)).result);
  }

  /** A record by its number (`INC0012345`; the table from the prefix unless given) or by sys_id (then `table` is needed). */
  async find(ref: string, table?: string, fields?: readonly string[]): Promise<{ table: string; record: SnowRecord }> {
    const r = ref.trim();
    if (SYS_ID.test(r)) {
      if (!table) throw new Error(`A sys_id needs its table: --table incident (or sc_req_item, change_request, ...).`);
      return { table, record: await this.record(table, r, fields) };
    }
    if (!RECORD_NUMBER.test(r)) throw new Error(`'${r}' is neither a record number like INC0012345 nor a sys_id`);
    const t = table ?? tableForNumber(r);
    if (!t) throw new Error(`The table of '${r}' is not known from its prefix. Give it with --table <table>.`);
    const [record] = await this.query({ table: t, query: `number=${r.toUpperCase()}`, limit: 1, ...(fields?.length ? { fields: ['number', ...fields] } : {}) });
    if (!record) throw new SnowNotFound(`${t} record ${r.toUpperCase()}`);
    return { table: t, record };
  }

  async user(userName: string): Promise<SnowUserRef | undefined> {
    const [u] = await this.query({ table: 'sys_user', query: `user_name=${queryValue(userName.trim(), 'The user name')}`, fields: ['user_name', 'name'], limit: 1 });
    return u ? { sysId: u.sys_id?.value ?? '', userName: u.user_name?.value ?? userName, name: u.name?.display ?? '' } : undefined;
  }

  async group(name: string): Promise<SnowGroupRef | undefined> {
    const [g] = await this.query({ table: 'sys_user_group', query: `name=${queryValue(name.trim(), 'The group name')}`, fields: ['name'], limit: 1 });
    return g ? { sysId: g.sys_id?.value ?? '', name: g.name?.display ?? name } : undefined;
  }

  /** The choices of one field (`state`), the table's own first, then those it inherits from `task`. English labels are preferred. */
  /**
   * The choices of one field (`state`) as the form shows them: from the form metadata (`/api/now/ui/meta/<table>`, readable by anyone who
   * can open the form, in the person's language), else from `sys_choice` (the table's own first, then those it inherits from `task`;
   * English preferred). Some instances refuse queries on `sys_choice` to some roles, which is why the metadata comes first.
   */
  async choices(table: string, element: string): Promise<SnowChoice[]> {
    const t = checkTable(table);
    queryValue(element, 'The field');
    try {
      const meta = obj(obj(obj(await this.call('GET', `/api/now/ui/meta/${t}`)).result).columns);
      const list = arr(obj(meta[element]).choices)
        .map((c) => ({ value: str(obj(c).value), label: str(obj(c).label) || str(obj(c).value) }))
        .filter((c) => c.value !== '');
      if (list.length > 0) return list;
    } catch (err) {
      if (err instanceof SnowAuthError || err instanceof SnowHtmlError) throw err;
    }
    const rows = await this.query({ table: 'sys_choice', query: `nameIN${t},task^element=${element}^inactive=false^ORDERBYsequence`, fields: ['name', 'value', 'label', 'language'], limit: 200 });
    const english = rows.filter((r) => !r.language?.value || r.language.value === 'en');
    const pick = english.length > 0 ? english : rows;
    const own = pick.filter((r) => r.name?.value === t);
    const seen = new Set<string>();
    const out: SnowChoice[] = [];
    for (const r of own.length > 0 ? own : pick) {
      const value = r.value?.value ?? '';
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push({ value, label: r.label?.display || r.label?.value || value });
    }
    return out;
  }


  /** The connection test's read: one record of `table`. */
  async ping(table = 'incident'): Promise<number> {
    return (await this.query({ table, fields: ['number'], limit: 1 })).length;
  }

  /** The latest comments and work notes of one record, newest first (`sys_journal_field`; an ACL may hide them). */
  /**
   * The latest comments and work notes of one record, newest first: from `sys_journal_field`, else (most accounts may not read that table)
   * from the record's own `comments_and_work_notes`, which shows exactly what you may see.
   */
  async journal(sysId: string, max = 20, table = 'incident'): Promise<SnowJournalEntry[]> {
    if (!SYS_ID.test(sysId)) throw new Error(`'${sysId}' is not a sys_id (32 hex characters)`);
    const limit = Math.max(1, Math.min(max, 100));
    const rows = await this.query({ table: 'sys_journal_field', query: `element_id=${sysId}^elementINcomments,work_notes^ORDERBYDESCsys_created_on`, fields: ['element', 'value', 'sys_created_by', 'sys_created_on'], limit }).catch(() => []);
    if (rows.length > 0) return rows.map((r) => ({ field: r.element?.value === 'work_notes' ? 'work_notes' : 'comments', text: r.value?.value ?? '', by: r.sys_created_by?.display ?? '', at: r.sys_created_on?.value ?? '' }));
    const rec = await this.record(table, sysId, ['comments_and_work_notes', 'sys_updated_on']);
    // The record's text shows its stamps in the PERSON's time zone, the journal table's are UTC. Both are made UTC here, so no caller
    // compares stamps across zones. The zone's offset is read off the record itself: its update stamp comes as stored (UTC) and as shown.
    const offset = zoneOffsetMs(rec.sys_updated_on);
    return parseJournalText(rec.comments_and_work_notes?.display ?? '')
      .map((e) => ({ ...e, at: shownToUtc(e.at, offset) }))
      .slice(0, limit);
  }

  // ------------------------------------------------------------------------------------------------------------------- writes

  /**
   * One update, never retried, and then CHECKED: ServiceNow's Table API answers 200 even when field ACLs drop what you may not write. So the
   * record's modification count is read before, and after the PUT the count must have moved and every field sent that comes back (state,
   * assignment, close code) must hold the value sent. A journal field (comment, work note) is checked through the count. Anything not
   * applied is a `SnowNotApplied` naming the fields; nothing is claimed that ServiceNow did not do.
   */
  private async put(table: string, sysId: string, body: Record<string, string>, w: SnowWrite): Promise<SnowRecord> {
    assertRunId(w.runId);
    if (!SYS_ID.test(sysId)) throw new Error(`'${sysId}' is not a sys_id (32 hex characters)`);
    const t = checkTable(table);
    const before = await this.record(t, sysId, ['sys_mod_count']);
    const res = await this.call('PUT', `/api/now/table/${t}/${sysId}`, { sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true', sysparm_fields: `sys_id,number,sys_mod_count,${CHECKED_FIELDS.join(',')}` }, body, { write: true });
    const after = flattenRecord(obj(res).result);
    const was = Number(before.sys_mod_count?.value ?? NaN);
    const now = Number(after.sys_mod_count?.value ?? NaN);
    // An account that cannot read the count cannot have a journal write checked; the fields that come back are still compared.
    const moved = Number.isFinite(was) && Number.isFinite(now) ? now > was : true;
    const notApplied = Object.keys(body).filter((k) => (JOURNAL_FIELDS.has(k) ? !moved : CHECKED_FIELDS.includes(k) && after[k] !== undefined && after[k]!.value !== body[k]));
    if (!moved && notApplied.length === 0) notApplied.push(...Object.keys(body));
    if (notApplied.length > 0) throw new SnowNotApplied(after.number?.value || sysId, notApplied, moved);
    return after;
  }

  /** A comment the caller (customer) sees. */
  async comment(table: string, sysId: string, text: string, w: SnowWrite): Promise<SnowRecord> {
    if (!text.trim()) throw new Error('A comment needs text.');
    return this.put(table, sysId, { comments: markWrite(text, assertRunId(w.runId), 'plain') }, w);
  }

  /** Clears the assignee (the Undo of "Assign to me"). Verified like every write: the record must come back with nobody assigned. */
  async unassign(table: string, sysId: string, w: SnowWrite): Promise<SnowRecord> {
    return this.put(table, sysId, { assigned_to: '' }, w);
  }

  /** An internal work note (only the fulfillers see it). */
  async workNote(table: string, sysId: string, text: string, w: SnowWrite): Promise<SnowRecord> {
    if (!text.trim()) throw new Error('A work note needs text.');
    return this.put(table, sysId, { work_notes: markWrite(text, assertRunId(w.runId), 'plain') }, w);
  }

  /** Assigns to a user (user name), a group (name), or both. No user and no group: you (`me`: who is signed in, or JOBS_SERVICENOW_USER). */
  async assign(table: string, sysId: string, to: { user?: string; group?: string }, w: SnowWrite): Promise<{ record: SnowRecord; user?: SnowUserRef; group?: SnowGroupRef }> {
    const userName = to.user?.trim();
    const body: Record<string, string> = {};
    let user: SnowUserRef | undefined;
    let group: SnowGroupRef | undefined;
    if (to.group?.trim()) {
      group = await this.group(to.group);
      if (!group?.sysId) throw new SnowNotFound(`group named '${to.group.trim()}'`);
      body.assignment_group = group.sysId;
    }
    if (userName) {
      user = await this.user(userName);
      if (!user?.sysId) throw new SnowNotFound(`user with user name '${userName}'`);
      body.assigned_to = user.sysId;
    } else if (!group) {
      user = await this.me();
      if (!user?.sysId) throw new Error('Needs --user <user name> or --group <group name>: J.O.B.S could not tell who is signed in to ServiceNow.');
      body.assigned_to = user.sysId;
    }
    return { record: await this.put(table, sysId, body, w), ...(user ? { user } : {}), ...(group ? { group } : {}) };
  }

  /** The state value for a label (`In Progress`, any case) or a value (`2`) the table offers. */
  async resolveState(table: string, wanted: string): Promise<SnowChoice> {
    const choices = await this.choices(table, 'state');
    const w = wanted.trim().toLowerCase();
    const hit = choices.find((c) => c.label.toLowerCase() === w) ?? choices.find((c) => c.value === wanted.trim());
    if (!hit) throw new UnknownChoiceError('state', wanted, choices.map((c) => `${c.label} (${c.value})`));
    return hit;
  }

  /** Moves a record to a state, with an optional work note in the same write. */
  async setState(table: string, sysId: string, wanted: string, w: SnowWrite, note?: string): Promise<{ record: SnowRecord; state: SnowChoice }> {
    const state = await this.resolveState(table, wanted);
    const body: Record<string, string> = { state: state.value };
    if (note?.trim()) body.work_notes = markWrite(note, assertRunId(w.runId), 'plain');
    return { record: await this.put(table, sysId, body, w), state };
  }

  /** Resolves a record: the state labelled Resolved, the resolution code and the resolution notes (marked). */
  async resolve(table: string, sysId: string, r: { code: string; notes: string }, w: SnowWrite): Promise<{ record: SnowRecord; state: SnowChoice }> {
    if (!r.code.trim() || !r.notes.trim()) throw new Error('Resolving needs a resolution code (--code) and resolution notes (--notes).');
    const state = await this.resolveState(table, 'Resolved');
    const record = await this.put(table, sysId, { state: state.value, close_code: r.code.trim(), close_notes: markWrite(r.notes, assertRunId(w.runId), 'plain') }, w);
    return { record, state };
  }

  /**
   * Creates a record: `POST /api/now/table/<table>`, never retried. The short description is required; the description (marked with the
   * provenance marker, and made from the short description when none is given) says it was written by J.O.B.S. Other fields go as given
   * (values, not display names: a sys_id for a reference, `3` for an impact).
   */
  async create(table: string, fields: { shortDescription: string; description?: string; extra?: Record<string, string> }, w: SnowWrite): Promise<SnowRecord> {
    assertRunId(w.runId);
    if (!fields.shortDescription.trim()) throw new Error('A new record needs a short description (--short "...").');
    for (const k of Object.keys(fields.extra ?? {})) if (!/^[a-z][a-z0-9_]{0,79}$/.test(k)) throw new Error(`'${k}' is not a field name`);
    const body: Record<string, string> = {
      ...(fields.extra ?? {}),
      short_description: fields.shortDescription.trim(),
      description: markWrite(fields.description?.trim() || fields.shortDescription.trim(), w.runId, 'plain'),
    };
    const res = await this.call('POST', `/api/now/table/${checkTable(table)}`, { sysparm_display_value: 'all', sysparm_exclude_reference_link: 'true', sysparm_fields: 'sys_id,number,state,priority,impact,urgency,assignment_group,caller_id,short_description' }, body, { write: true });
    return flattenRecord(obj(res).result);
  }
}
