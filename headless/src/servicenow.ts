// `jobs servicenow test|search|view|mine|states|comment|work-note|assign|state|resolve [--json]` (alias `jobs snow`): the ServiceNow client
// of the extension (extension/src/servicenow), reachable from a terminal, the way `jobs jira` reaches the Jira client. It shares the client
// with the editor; nothing here starts the sidecar or a model. A WRITE (comment, work-note, assign, state, resolve) is what the person typed,
// so the command is the consent; every text it writes carries the provenance marker ("Written by J.O.B.S — run cli-<time>"), and a write is
// never retried. Output: ONE JSON object with --json, short readable lines without it. Exit 0, or 1 with `{error}`.
//
// Settings: jobs.servicenow.url / clientId / tokenUrl / scope / tokenAuth / user / authorizeUrl / redirectUri / userToken from --config or
// JOBS_SERVICENOW_URL, ..._CLIENTID, ..._TOKENURL, ..._SCOPE, ..._TOKENAUTH, ..._USER, ..._AUTHORIZEURL, ..._REDIRECTURI, ..._USERTOKEN.
// Sign-in, first that applies: a ready JOBS_SERVICENOW_TOKEN; your own `login` (kept in a file only you can read,
// JOBS_SERVICENOW_TOKENCACHE, default ~/.cache/jobs/servicenow-token.json); the OAuth client with JOBS_SERVICENOW_CLIENT_SECRET.
// `--url` overrides the address for one run.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { HttpTransport } from '../../extension/src/github/http.js';
import type { SnowClient } from '../../extension/src/servicenow/client.js';
import { DEFAULT_LIST_FIELDS } from '../../extension/src/servicenow/client.js';
import { testSnowConnection } from '../../extension/src/servicenow/connection.js';
import { UnknownChoiceError } from '../../extension/src/servicenow/errors.js';
import { createSnowClient } from '../../extension/src/servicenow/factory.js';
import { tableForNumber, type SnowRecord } from '../../extension/src/servicenow/types.js';
import { fileTokenStore, pendingLoginFile } from '../../extension/src/servicenow/userLogin.js';
import { fileSessionStore, parseCurlSession } from '../../extension/src/servicenow/session.js';
import { nodeBrowserLauncher } from '../../extension/src/servicenow/browserLaunch.js';
import type { BrowserLauncher } from '../../extension/src/servicenow/browserLogin.js';
import type { BehaviourResult } from './behaviours.js';
import { parseArgs } from './behaviours.js';
import type { HeadlessConfig } from './config.js';

export const isServiceNowVerb = (verb: string | undefined): boolean => verb === 'servicenow' || verb === 'snow';

export const SERVICENOW_USAGE = `  servicenow login    --browser [--silent]                                 (sign in once in a J.O.B.S browser window; requests then run in the background;
                                                                            --silent: a hidden window only, for scripts)
  servicenow login                                                         (OAuth: prints the sign-in address; you sign in in the browser)
  servicenow login    --redirect-url "<the address the browser ended on>" (finishes it: your token is kept for this account only)
  servicenow login    --status | servicenow logout
  servicenow session  --curl-file <path> | --curl-stdin                    (lend your browser session: paste DevTools "Copy as cURL")
  servicenow session  --status | --clear
  servicenow test                                                          (the address, the sign-in, one read, your user name; read-only)
  servicenow search   <table> "<encoded query>" [--fields a,b] [--max 50] [--json]   (read-only)
  servicenow view     INC0012345 [--table t] [--journal] [--json]         (one record, by number or sys_id + --table; read-only)
  servicenow mine     [--table incident] [--user u] [--max 50] [--json]   (active records assigned to you; read-only)
  servicenow states   INC0012345 | <table> [--json]                       (the states a record can take; read-only)
  servicenow create   <table> --short "..." [--description "..."] [--group "Name"|sys_id] [--set "impact=3,urgency=3"]   (a write: a new record)
  servicenow comment  INC… --text "..." | --text-file <path>              (a write: a comment the caller sees)
  servicenow work-note INC… --text "..." | --text-file <path>             (a write: an internal work note)
  servicenow assign   INC… [--user u] [--group "Name"]                    (a write; no --user and no --group means yourself)
  servicenow state    INC… --to "In Progress" [--note "..."]              (a write)
  servicenow resolve  INC… --code "Solution provided" --notes "..."       (a write)
  (alias: snow)`;

const VERBS = ['login', 'logout', 'session', 'test', 'search', 'view', 'mine', 'states', 'create', 'comment', 'work-note', 'assign', 'state', 'resolve'] as const;

/** `--set "a=1,b=two"`: field values for a new record. */
export function parseSet(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (raw ?? '').split(',').map((p) => p.trim()).filter(Boolean)) {
    const eq = part.indexOf('=');
    if (eq <= 0) throw new Error(`'${part}' is not field=value (in --set)`);
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

/** Where a terminal keeps your login: JOBS_SERVICENOW_TOKENCACHE, else `$XDG_CACHE_HOME/jobs` (default `~/.cache/jobs`). */
export function tokenCacheFile(env: NodeJS.ProcessEnv): string {
  return env.JOBS_SERVICENOW_TOKENCACHE?.trim() || path.join(env.XDG_CACHE_HOME?.trim() || path.join(os.homedir(), '.cache'), 'jobs', 'servicenow-token.json');
}

/** What a test hands in instead of the network. */
export interface ServiceNowOverrides {
  transport?: HttpTransport;
  now?: () => number;
  /** For the `session` command's --curl-stdin, so a test need not pipe a real fd. */
  stdin?: string;
  /** Instead of starting a real browser for `login --browser`. */
  browserLauncher?: BrowserLauncher;
}

function brief(snow: SnowClient, table: string, r: SnowRecord) {
  const d = (k: string): string | null => r[k]?.display || null;
  return {
    table,
    sysId: r.sys_id?.value ?? '',
    number: r.number?.value ?? '',
    shortDescription: d('short_description') ?? '',
    state: d('state'),
    priority: d('priority'),
    assignedTo: d('assigned_to'),
    assignmentGroup: d('assignment_group'),
    updated: r.sys_updated_on?.value || null,
    url: r.sys_id?.value ? snow.recordUrl(table, r.sys_id.value) : '',
  };
}

/** Every non-empty field, `{ value, display }`; display alone when they are the same. */
function fieldsOf(r: SnowRecord): Record<string, string | { value: string; display: string }> {
  const out: Record<string, string | { value: string; display: string }> = {};
  for (const [k, f] of Object.entries(r)) {
    if (!f.value && !f.display) continue;
    out[k] = f.value === f.display ? f.value : { value: f.value, display: f.display };
  }
  return out;
}

const line = (b: ReturnType<typeof brief>): string => `${b.number || b.sysId}  ${b.state ?? '-'}  ${b.shortDescription}`;

export async function runServiceNow(verb: string | undefined, argv: string[], config: HeadlessConfig, env: NodeJS.ProcessEnv = process.env, overrides: ServiceNowOverrides = {}): Promise<BehaviourResult> {
  const { flags, positionals } = parseArgs(argv);
  const json = flags.json !== undefined && flags.json !== 'false';
  const fail = (message: string, extra: Record<string, unknown> = {}): BehaviourResult => ({ exitCode: 1, text: json ? JSON.stringify({ error: message, ...extra }) : `error: ${message}` });
  if (!verb || !(VERBS as readonly string[]).includes(verb)) return fail(`unknown servicenow command '${verb ?? ''}'. Use ${VERBS.join(', ')}.`);
  const sn = config.servicenow ?? {};
  const cacheFile = tokenCacheFile(env);
  const pendingFile = path.join(path.dirname(cacheFile), 'servicenow-login.json');
  const sessionFile = path.join(path.dirname(cacheFile), 'servicenow-session.json');
  const snow = createSnowClient({
    env,
    url: () => flags.url ?? sn.url,
    tokenUrl: () => sn.tokenUrl,
    clientId: () => sn.clientId,
    scope: () => sn.scope,
    tokenAuth: () => sn.tokenAuth,
    user: () => flags.user ?? sn.user,
    authorizeUrl: () => sn.authorizeUrl,
    redirectUri: () => sn.redirectUri,
    userTokenKind: () => sn.userToken,
    tokenStore: fileTokenStore(cacheFile),
    sessionStore: fileSessionStore(sessionFile),
    browserLauncher: overrides.browserLauncher ?? nodeBrowserLauncher,
    browserLogin: () => sn.browserLogin,
    proxySetting: () => env.JOBS_HTTP_PROXY,
    trace: (l) => console.error(l),
    ...(overrides.transport ? { transport: overrides.transport } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  const out = (view: string, data: Record<string, unknown>, text: string): BehaviourResult => ({ exitCode: 0, text: json ? JSON.stringify({ view: `servicenow-${view}`, ...data }) : text });
  const ref = positionals[0] ?? '';
  const table = flags.table;
  const runId = `cli-${Date.now()}`;
  const needRef = (): string | undefined => (ref ? undefined : 'Needs a record: a number like INC0012345, or a sys_id with --table <table>.');
  const text = (): string | undefined => (flags['text-file'] ? fs.readFileSync(flags['text-file'], 'utf8') : flags.text);
  const max = (): number => {
    const n = Number(flags.max ?? 50);
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 1000) : 50;
  };
  try {
    switch (verb) {
      case 'login': {
        if (flags.browser !== undefined) {
          if (!json) console.error(flags.silent !== undefined ? 'Renewing the ServiceNow session in a hidden browser window...' : 'A browser window opens: sign in to ServiceNow there as usual. It closes by itself once you are in (up to 5 minutes).');
          const ok = await snow.browserLogin({ hiddenOnly: flags.silent !== undefined });
          if (!ok) return fail(flags.silent !== undefined ? 'The hidden window could not sign in (the company sign-in wants you). Run: jobs servicenow login --browser' : 'No signed-in ServiceNow page appeared in time. Run it again and finish signing in in the window.');
          return out('login', { loggedIn: true, via: 'browser' }, 'signed in: the session is kept for background requests. Try: jobs servicenow test');
        }
        const until = (ms?: number): string => (ms ? new Date(ms).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '?');
        if (flags.status !== undefined) {
          const s = await snow.login.status();
          return out('login', { ...s }, s.loggedIn ? `logged in${s.who ? ` as ${s.who}` : ''}, token until ${until(s.expiresAt)}${s.refreshable ? ', refreshed by itself' : ', no refresh: log in again then'}` : 'not logged in');
        }
        const pasted = flags['redirect-url'];
        if (pasted !== undefined) {
          const pending = pendingLoginFile.read(pendingFile);
          if (!pending) return fail('No login is waiting. Start one with: jobs servicenow login');
          try {
            const s = await snow.login.finish(pending, pasted);
            return out('login', { ...s }, `logged in${s.who ? ` as ${s.who}` : ''}, token until ${until(s.expiresAt)}${s.refreshable ? ' (refreshed by itself)' : ''}. Try: jobs servicenow test`);
          } finally {
            pendingLoginFile.clear(pendingFile);
          }
        }
        const { url, pending } = snow.login.start();
        pendingLoginFile.write(pendingFile, pending);
        const next = 'jobs servicenow login --redirect-url "<the address your browser ended on>"';
        return out('login', { url, next, waitsMinutes: 10 }, [
          'Open this address in your browser and sign in:',
          '',
          `  ${url}`,
          '',
          'After the sign-in the browser goes to the redirect address. That page may not load: that is fine.',
          'Copy the whole address from the address bar, then (within 10 minutes):',
          '',
          `  ${next}`,
        ].join('\n'));
      }
      case 'logout': {
        const had = await snow.login.logout();
        pendingLoginFile.clear(pendingFile);
        return out('logout', { wasLoggedIn: had }, had ? 'logged out' : 'was not logged in');
      }
      case 'session': {
        if (flags.status !== undefined) {
          const s = await snow.sessions.get();
          return out('session', { present: !!s, ...(s ? { host: s.host, hasToken: !!s.userToken } : {}) }, s ? `a session is set${s.host ? ` for ${s.host}` : ''}${s.userToken ? ' (with X-UserToken)' : ' (no X-UserToken: reads only, and only if the instance allows it)'}` : 'no session is set');
        }
        if (flags.clear !== undefined) {
          await snow.sessions.clear();
          return out('session', { cleared: true }, 'session cleared');
        }
        const raw = flags['curl-file'] ? fs.readFileSync(flags['curl-file'], 'utf8') : flags['curl-stdin'] !== undefined ? (overrides.stdin ?? fs.readFileSync(0, 'utf8')) : flags.cookie ? `-H 'Cookie: ${flags.cookie}'${flags.token ? ` -H 'X-UserToken: ${flags.token}'` : ''}` : undefined;
        if (!raw) return fail('Paste your browser session: jobs servicenow session --curl-file <file>, or --curl-stdin and pipe a DevTools "Copy as cURL". (Or --cookie "..." --token "...".)');
        let parsed;
        try {
          parsed = parseCurlSession(raw);
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
        const host = parsed.url ? new URL(parsed.url).host : flags.url ? new URL(flags.url).host : sn.url ? new URL(sn.url).host : undefined;
        await snow.sessions.set({ cookie: parsed.cookie, ...(parsed.userToken ? { userToken: parsed.userToken } : {}), ...(host ? { host } : {}), capturedAt: overrides.now?.() ?? Date.now() });
        return out('session', { stored: true, host, hasToken: !!parsed.userToken }, `session stored${host ? ` for ${host}` : ''}${parsed.userToken ? ' (with X-UserToken)' : ' — no X-UserToken found: reads may work, writes will not'}. Try: jobs servicenow test`);
      }
      case 'test': {
        const report = await testSnowConnection(snow);
        return { exitCode: report.ok ? 0 : 1, text: json ? JSON.stringify({ view: 'servicenow-test', ...report }) : report.steps.map((s) => `${s.ok ? 'OK    ' : 'FAILED'} ${s.label}: ${s.detail}`).join('\n') };
      }
      case 'search': {
        const [t, ...rest] = positionals;
        if (!t) return fail('Needs a table and an encoded query: jobs servicenow search incident "active=true^priority=1".');
        const query = flags.query ?? rest.join(' ');
        const fields = flags.fields ? flags.fields.split(',').map((f) => f.trim()).filter(Boolean) : [...DEFAULT_LIST_FIELDS];
        const records = await snow.queryAll({ table: t, query, fields }, max());
        const list = records.map((r) => ({ ...brief(snow, t, r), ...(flags.fields ? { fields: fieldsOf(r) } : {}) }));
        return out('search', { table: t, query, count: list.length, records: list }, list.map(line).join('\n') || 'no records');
      }
      case 'view': {
        const missing = needRef();
        if (missing) return fail(missing);
        const found = await snow.find(ref, table);
        const b = brief(snow, found.table, found.record);
        const journal = flags.journal !== undefined && flags.journal !== 'false' && b.sysId ? await snow.journal(b.sysId, 20, found.table) : undefined;
        const desc = found.record.description?.display ?? '';
        return out('record', { ...b, fields: fieldsOf(found.record), ...(journal ? { journal } : {}) }, [line(b), b.url, desc ? `\n${desc}` : '', ...(journal ?? []).map((j) => `\n[${j.at} ${j.by} ${j.field === 'work_notes' ? 'work note' : 'comment'}]\n${j.text}`)].filter(Boolean).join('\n'));
      }
      case 'mine': {
        const user = snow.configuredUser();
        if (!user) return fail('Needs your ServiceNow user name: set jobs.servicenow.user (JOBS_SERVICENOW_USER) or pass --user.');
        if (/[\^\r\n]/.test(user)) return fail('The user name cannot contain ^ or a line break.');
        const t = table ?? 'incident';
        const records = await snow.queryAll({ table: t, query: `assigned_to.user_name=${user}^active=true^ORDERBYDESCsys_updated_on`, fields: [...DEFAULT_LIST_FIELDS] }, max());
        const list = records.map((r) => brief(snow, t, r));
        return out('mine', { table: t, user, count: list.length, records: list }, list.map(line).join('\n') || `nothing active in ${t} is assigned to ${user}`);
      }
      case 'states': {
        if (!ref && !table) return fail('Needs a record (INC0012345) or a table name.');
        const t = table ?? tableForNumber(ref) ?? ref;
        const states = await snow.choices(t, 'state');
        return out('states', { table: t, states }, states.map((s) => `${s.value}  ${s.label}`).join('\n') || 'none readable');
      }
      case 'create': {
        const t = positionals[0];
        if (!t) return fail('Needs a table: jobs servicenow create incident --short "..." [--group "Name"] [--set "impact=3,urgency=3"].');
        if (!flags.short?.trim()) return fail('Needs --short "<short description>".');
        let extra: Record<string, string>;
        try {
          extra = parseSet(flags.set);
        } catch (err) {
          return fail(err instanceof Error ? err.message : String(err));
        }
        if (flags.group) {
          if (/^[0-9a-f]{32}$/.test(flags.group)) extra.assignment_group = flags.group;
          else {
            const g = await snow.group(flags.group);
            if (!g?.sysId) return fail(`No group named '${flags.group}' (or this sign-in cannot see it).`);
            extra.assignment_group = g.sysId;
          }
        }
        const made = await snow.create(t, { shortDescription: flags.short, ...(flags.description ? { description: flags.description } : {}), extra }, { runId });
        const sysId = made.sys_id?.value ?? '';
        const number = made.number?.value ?? sysId;
        return out('create', { table: t, number, sysId, url: sysId ? snow.recordUrl(t, sysId) : '', state: made.state?.display ?? null, priority: made.priority?.display ?? null, assignmentGroup: made.assignment_group?.display ?? null, runId }, `created ${number}${made.priority?.display ? `  ${made.priority.display}` : ''}${made.assignment_group?.display ? `  ${made.assignment_group.display}` : ''}\n${sysId ? snow.recordUrl(t, sysId) : ''}`);
      }
      case 'comment':
      case 'work-note': {
        const missing = needRef();
        if (missing) return fail(missing);
        const body = text();
        if (!body?.trim()) return fail('Needs --text "..." or --text-file <path>.');
        const found = await snow.find(ref, table, ['number']);
        const sysId = found.record.sys_id!.value;
        if (verb === 'comment') await snow.comment(found.table, sysId, body, { runId });
        else await snow.workNote(found.table, sysId, body, { runId });
        const number = found.record.number?.value ?? sysId;
        return out(verb, { table: found.table, number, sysId, url: snow.recordUrl(found.table, sysId), runId }, `${number}: ${verb === 'comment' ? 'comment' : 'work note'} added`);
      }
      case 'assign': {
        const missing = needRef();
        if (missing) return fail(missing);
        const found = await snow.find(ref, table, ['number']);
        const sysId = found.record.sys_id!.value;
        const a = await snow.assign(found.table, sysId, { ...(flags.user ? { user: flags.user } : {}), ...(flags.group ? { group: flags.group } : {}) }, { runId });
        const number = found.record.number?.value ?? sysId;
        const to = [a.user ? `${a.user.name || a.user.userName}` : '', a.group ? `group ${a.group.name}` : ''].filter(Boolean).join(', ');
        return out('assign', { table: found.table, number, sysId, assignedTo: a.user ?? null, assignmentGroup: a.group ?? null, runId }, `${number} assigned to ${to}`);
      }
      case 'state': {
        const missing = needRef();
        if (missing) return fail(missing);
        if (!flags.to) return fail('Needs --to "<state name>" (see: jobs servicenow states <record>).');
        const found = await snow.find(ref, table, ['number']);
        const sysId = found.record.sys_id!.value;
        try {
          const s = await snow.setState(found.table, sysId, flags.to, { runId }, flags.note);
          const number = found.record.number?.value ?? sysId;
          return out('state', { table: found.table, number, sysId, state: s.state, runId }, `${number} is now ${s.state.label}`);
        } catch (err) {
          if (err instanceof UnknownChoiceError) return fail(err.message, { available: err.available });
          throw err;
        }
      }
      case 'resolve': {
        const missing = needRef();
        if (missing) return fail(missing);
        if (!flags.code || !flags.notes) return fail('Needs --code "<resolution code>" and --notes "<resolution notes>".');
        const found = await snow.find(ref, table, ['number']);
        const sysId = found.record.sys_id!.value;
        const r = await snow.resolve(found.table, sysId, { code: flags.code, notes: flags.notes }, { runId });
        const number = found.record.number?.value ?? sysId;
        return out('resolve', { table: found.table, number, sysId, state: r.state, runId }, `${number} resolved`);
      }
    }
    return fail(`unknown servicenow command '${verb}'.`);
  } catch (err) {
    if (err instanceof UnknownChoiceError) return fail(err.message, { available: err.available });
    return fail(err instanceof Error ? err.message : String(err));
  }
}
