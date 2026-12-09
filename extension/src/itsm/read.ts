// The ITSM read layer. READ ONLY, through the existing ServiceNow client. One pass reads:
//   - who I am (`sys_user`: who is signed in, 2.5.4) and my assignment groups (`sys_user_grmember`);
//   - the `task` table (every task class; `sys_class_name` is kept), active, and mine in ANY of four ways: assigned to me, in one of my
//     assignment groups, on my watch list, or opened by me. This is the reading of "everything his account has access to" (the account's
//     own ACLs already hide what it may not read; the four terms say which of that is MINE to follow);
//   - each record's `task_sla` rows (percentage, has_breached, planned_end_time, stage);
//   - the state choices of each table from the instance's form metadata (the client reads them; cached here for the session).
// Nothing is written. A failure throws; the caller (itsm/feed.ts) reports it through the failure channel.

import type { SnowClient } from '../servicenow/client.js';
import type { SnowChoice, SnowRecord } from '../servicenow/types.js';
import { andFilter } from './filter.js';
import type { ItsmPerson, ItsmRecord, ItsmSla, ItsmSnapshot } from './types.js';

/** What the read layer needs of the client (a test passes the real client over FakeSnow). */
export type ItsmReader = Pick<SnowClient, 'query' | 'queryAll' | 'user' | 'choices' | 'me' | 'configuredUser' | 'recordUrl'>;

export const TASK_FIELDS = ['number', 'sys_class_name', 'short_description', 'state', 'priority', 'assigned_to', 'assignment_group', 'opened_by', 'watch_list', 'hold_reason', 'sys_updated_on', 'sys_mod_count', 'active'] as const;
export const SLA_FIELDS = ['task', 'sla', 'percentage', 'has_breached', 'planned_end_time', 'end_time', 'stage'] as const;

/** At most this many task records are read in one poll. */
export const MAX_RECORDS = 200;
/** `taskIN<ids>` is asked for this many records at a time (32 hex characters each keep the address short). */
const SLA_CHUNK = 40;

export class ItsmNotConfigured extends Error {
  constructor(why: string) {
    super(why);
    this.name = 'ItsmNotConfigured';
  }
}

/** ServiceNow's `YYYY-MM-DD HH:MM:SS` (UTC in the stored value) as ms; undefined when it is empty or unreadable. */
export function snowTime(v: string | undefined): number | undefined {
  const s = (v ?? '').trim();
  if (!s) return undefined;
  const t = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
  return Number.isFinite(t) ? t : undefined;
}

/** The encoded query of the four ways a task is mine. Pure: the ids are checked (hex) so nothing can break out of the query. */
export function mineQuery(meSysId: string, groupIds: readonly string[]): string {
  const hex = /^[0-9a-f]{32}$/;
  if (!hex.test(meSysId)) throw new Error(`'${meSysId}' is not a sys_id`);
  const groups = groupIds.filter((g) => hex.test(g));
  return ['active=true', `assigned_to=${meSysId}`, ...(groups.length > 0 ? [`ORassignment_groupIN${groups.join(',')}`] : []), `ORwatch_listLIKE${meSysId}`, `ORopened_by=${meSysId}`].join('^');
}

const val = (r: SnowRecord, k: string): string => r[k]?.value ?? '';
const shown = (r: SnowRecord, k: string): string => r[k]?.display || r[k]?.value || '';

const person = (r: SnowRecord, k: string): ItsmPerson | undefined => (val(r, k) ? { sysId: val(r, k), name: shown(r, k) } : undefined);

export function toSla(r: SnowRecord): ItsmSla {
  const pct = Number(val(r, 'percentage'));
  const stage = val(r, 'stage').toLowerCase();
  const end = snowTime(val(r, 'planned_end_time'));
  const ended = snowTime(val(r, 'end_time'));
  return {
    name: shown(r, 'sla'),
    percentage: Number.isFinite(pct) ? pct : 0,
    breached: val(r, 'has_breached') === 'true' || stage === 'breached',
    ...(end !== undefined ? { plannedEnd: end } : {}),
    ...(ended !== undefined ? { endedAt: ended } : {}),
    stage,
  };
}

export function toRecord(r: SnowRecord, sla: readonly ItsmSla[], me: { sysId: string }, groupIds: ReadonlySet<string>, url?: string): ItsmRecord {
  const table = val(r, 'sys_class_name') || 'task';
  const mod = Number(val(r, 'sys_mod_count'));
  const group = person(r, 'assignment_group');
  const assignee = person(r, 'assigned_to');
  const priority = shown(r, 'priority');
  const hold = shown(r, 'hold_reason');
  return {
    sysId: val(r, 'sys_id'),
    number: val(r, 'number'),
    table,
    className: r.sys_class_name?.display || table,
    shortDescription: val(r, 'short_description'),
    state: { value: val(r, 'state'), label: shown(r, 'state') },
    ...(group ? { group } : {}),
    ...(assignee ? { assignee } : {}),
    assignedToMe: assignee?.sysId === me.sysId,
    inMyGroup: !!group && groupIds.has(group.sysId),
    watching: val(r, 'watch_list').split(',').map((x) => x.trim()).includes(me.sysId),
    openedByMe: val(r, 'opened_by') === me.sysId,
    ...(hold ? { holdReason: hold } : {}),
    ...(priority ? { priority } : {}),
    updatedAt: val(r, 'sys_updated_on'),
    modCount: Number.isFinite(mod) ? mod : 0,
    sla: [...sla],
    ...(url ? { url } : {}),
  };
}

/** The state choices per table, kept for the session: the form metadata does not change between polls. */
export type ChoiceCache = Map<string, SnowChoice[]>;

/** Why `me` found nobody, in a sentence. */
export function whoProblem(snow: Pick<SnowClient, 'configuredUser'>): string {
  const named = snow.configuredUser();
  return named ? `No ServiceNow user has the user name '${named}' (check JOBS_SERVICENOW_USER).` : 'J.O.B.S could not tell who is signed in to ServiceNow: run J.O.B.S: Sign in to ServiceNow.';
}

/** One whole read, as who is signed in (`me`). */
export async function readItsm(snow: ItsmReader, o: { now?: () => number; choices?: ChoiceCache; max?: number; /** `jobs.itsm.filter`: an encoded query ANDed with the base scope (filter.ts); it only narrows. */ filter?: string } = {}): Promise<ItsmSnapshot> {
  const u = await snow.me();
  if (!u?.sysId) throw new ItsmNotConfigured(whoProblem(snow));
  const me = { sysId: u.sysId, userName: u.userName, name: u.name };
  const members = await snow.queryAll({ table: 'sys_user_grmember', query: `user=${me.sysId}`, fields: ['group'] }, 100);
  const groups: ItsmPerson[] = members.filter((m) => val(m, 'group')).map((m) => ({ sysId: val(m, 'group'), name: shown(m, 'group') }));
  const groupIds = new Set(groups.map((g) => g.sysId));
  const tasks = await snow.queryAll({ table: 'task', query: andFilter(mineQuery(me.sysId, groups.map((g) => g.sysId)), o.filter), fields: TASK_FIELDS }, o.max ?? MAX_RECORDS);
  const ids = tasks.map((t) => val(t, 'sys_id')).filter(Boolean);
  const slas = new Map<string, ItsmSla[]>();
  for (let i = 0; i < ids.length; i += SLA_CHUNK) {
    const rows = await snow.queryAll({ table: 'task_sla', query: `taskIN${ids.slice(i, i + SLA_CHUNK).join(',')}`, fields: SLA_FIELDS }, 400);
    for (const r of rows) slas.set(val(r, 'task'), [...(slas.get(val(r, 'task')) ?? []), toSla(r)]);
  }
  const cache = o.choices ?? new Map<string, SnowChoice[]>();
  const choices: Record<string, SnowChoice[]> = {};
  for (const table of new Set(tasks.map((t) => val(t, 'sys_class_name') || 'task'))) {
    if (!cache.has(table)) cache.set(table, await snow.choices(table, 'state').catch(() => []));
    choices[table] = cache.get(table) ?? [];
  }
  const records = tasks.map((t) => toRecord(t, slas.get(val(t, 'sys_id')) ?? [], me, groupIds, safeUrl(snow, val(t, 'sys_class_name') || 'task', val(t, 'sys_id'))));
  return { me, groups, records, choices, readAt: (o.now ?? Date.now)() };
}

function safeUrl(snow: ItsmReader, table: string, sysId: string): string | undefined {
  try {
    return snow.recordUrl(table, sysId);
  } catch {
    return undefined;
  }
}
