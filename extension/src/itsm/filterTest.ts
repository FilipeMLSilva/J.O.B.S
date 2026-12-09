// Testing a filter with a real read (the count, ServiceNow's own error text, the reason for an empty list) and the person's saved
// ServiceNow filters (sys_filter). Read only. The clauses themselves are in filter.ts.

import type { SnowClient } from '../servicenow/client.js';
import { checkFilter } from './filter.js';
import { mineQuery, whoProblem } from './read.js';

export type FilterTestPort = Pick<SnowClient, 'queryAll' | 'me' | 'configuredUser'>;

export interface FilterTest {
  ok: boolean;
  /** The records that match the base scope AND the filter (capped: see `capped`). */
  count?: number;
  capped?: boolean;
  /** One sentence for the Settings page: the count, or why not. Never an empty answer without a reason. */
  text: string;
}

const CAP = 500;

/** Resolves who I am and my groups exactly as the read does, then counts. */
export async function testFilter(snow: FilterTestPort, filter: string | undefined): Promise<FilterTest> {
  const check = checkFilter(filter);
  if (!check.ok) return { ok: false, text: check.error };
  try {
    const u = await snow.me();
    if (!u?.sysId) return { ok: false, text: `${whoProblem(snow)} The base scope is yours.` };
    const members = await snow.queryAll({ table: 'sys_user_grmember', query: `user=${u.sysId}`, fields: ['group'] }, 100);
    const groups = members.map((m) => m.group?.value ?? '').filter(Boolean);
    const base = mineQuery(u.sysId, groups);
    const count = async (q: string): Promise<{ n: number; capped: boolean }> => {
      const rows = await snow.queryAll({ table: 'task', query: q, fields: ['sys_id'] }, CAP);
      return { n: rows.length, capped: rows.length >= CAP };
    };
    const filtered = await count(check.query === '' ? base : `${base}^${check.query}`);
    const shown = (r: { n: number; capped: boolean }): string => (r.capped ? `${r.n} or more` : String(r.n));
    if (check.query === '') return { ok: true, count: filtered.n, capped: filtered.capped, text: `No filter: ${shown(filtered)} record${filtered.n === 1 ? '' : 's'} in your scope.` };
    if (filtered.n === 0) {
      const all = await count(base);
      return { ok: true, count: 0, text: all.n === 0 ? 'The filter matches 0 records, and your scope holds none at all right now.' : `The filter matches 0 of the ${shown(all)} records in your scope: it is valid, but nothing in your scope fits it.` };
    }
    return { ok: true, count: filtered.n, capped: filtered.capped, text: `The filter matches ${shown(filtered)} record${filtered.n === 1 ? '' : 's'} in your scope.` };
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { ok: false, text: `ServiceNow did not accept it. ${why}` };
  }
}

/** One of the person's saved ServiceNow filters (`sys_filter`) on a task table: name and encoded query. */
export interface SavedFilter {
  name: string;
  table: string;
  query: string;
}

const TASK_TABLES = new Set(['task', 'incident', 'sc_req_item', 'sc_task', 'change_request', 'change_task', 'problem', 'problem_task']);

/** Read only. A table or row the account may not read is skipped; every empty answer has a note saying why. */
export async function savedFilters(snow: FilterTestPort): Promise<{ filters: SavedFilter[]; note?: string }> {
  try {
    const u = await snow.me();
    if (!u?.sysId) return { filters: [], note: whoProblem(snow) };
    // Mine, or shared with everyone (no user on the row).
    const rows = await snow.queryAll({ table: 'sys_filter', query: `user=${u.sysId}^ORuserISEMPTY`, fields: ['title', 'table', 'filter'] }, 200);
    const filters = rows
      .map((r) => ({ name: r.title?.value ?? '', table: r.table?.value ?? '', query: r.filter?.value ?? '' }))
      .filter((f) => f.name && f.query && TASK_TABLES.has(f.table));
    return filters.length > 0 ? { filters } : { filters, note: 'You have no saved filters on a task table. Paste an encoded query instead.' };
  } catch (err) {
    return { filters: [], note: `The saved filters could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** The encoded query of the saved filter named `name` (case-insensitive), or why not. */
export async function savedFilterQuery(snow: FilterTestPort, name: string): Promise<{ ok: true; query: string } | { ok: false; error: string }> {
  const r = await savedFilters(snow);
  const hit = r.filters.find((f) => f.name.toLowerCase() === name.trim().toLowerCase());
  if (!hit) return { ok: false, error: r.note ?? `No saved filter is named '${name}'. Saved: ${r.filters.map((f) => f.name).join(', ')}.` };
  const c = checkFilter(hit.query);
  return c.ok ? { ok: true, query: c.query } : c;
}

/** The filter in force: the pasted encoded query, else the saved ServiceNow filter named in `jobs.itsm.filterName`, else none. A name that matches nothing throws (a poll that says why, never a silently empty list). */
export async function effectiveFilter(snow: FilterTestPort, s: { filter?: string; name?: string }): Promise<string | undefined> {
  if (s.filter?.trim()) return s.filter;
  if (!s.name?.trim()) return undefined;
  const r = await savedFilterQuery(snow, s.name);
  if (!r.ok) throw new Error(r.error);
  return r.query;
}
