// What the ServiceNow client returns. Pure data, vscode-free.
//
// Records are read with `sysparm_display_value=all`, so every field carries both its stored value (a sys_id for a reference, `2` for a
// state) and what a person sees (`Alice Example`, `In Progress`). The client flattens that into `{ value, display }` per field.

export interface SnowField {
  value: string;
  display: string;
}

export type SnowRecord = Record<string, SnowField>;

export interface SnowQuery {
  table: string;
  /** An encoded query (`sysparm_query`), e.g. `active=true^priority=1`. */
  query?: string;
  fields?: readonly string[];
  limit?: number;
  offset?: number;
}

/** Every write carries the run id of its provenance marker. */
export interface SnowWrite {
  runId: string;
}

export interface SnowChoice {
  value: string;
  label: string;
}

export interface SnowUserRef {
  sysId: string;
  userName: string;
  name: string;
}

export interface SnowGroupRef {
  sysId: string;
  name: string;
}

/** One comment (the caller sees it) or work note (only fulfillers do). */
export interface SnowJournalEntry {
  field: 'comments' | 'work_notes';
  text: string;
  by: string;
  at: string;
}

/** Where the bearer token came from (never the token itself): a ready token, your own login, the OAuth client, or your pasted browser session. */
export type SnowTokenSource = 'token' | 'user' | 'oauth' | 'session';

/** The number prefixes of the common ITSM tables, longest first so `SCTASK` is not read as `TASK`. */
export const NUMBER_PREFIX_TABLES: readonly (readonly [string, string])[] = [
  ['SCTASK', 'sc_task'],
  ['CTASK', 'change_task'],
  ['PTASK', 'problem_task'],
  ['RITM', 'sc_req_item'],
  ['INC', 'incident'],
  ['REQ', 'sc_request'],
  ['CHG', 'change_request'],
  ['PRB', 'problem'],
  ['KB', 'kb_knowledge'],
];

export const TABLE_NAME = /^[a-z][a-z0-9_]{0,79}$/;
export const SYS_ID = /^[0-9a-f]{32}$/;
export const RECORD_NUMBER = /^[A-Za-z]{2,10}\d{4,12}$/;

/** The table a record number belongs to (`INC0012345` -> `incident`), or undefined for an unknown prefix. */
export function tableForNumber(number: string): string | undefined {
  const upper = number.trim().toUpperCase();
  if (!RECORD_NUMBER.test(upper)) return undefined;
  return NUMBER_PREFIX_TABLES.find(([prefix]) => upper.startsWith(prefix) && /^\d/.test(upper.slice(prefix.length)))?.[1];
}

export function checkTable(table: string): string {
  if (!TABLE_NAME.test(table)) throw new Error(`'${table}' is not a ServiceNow table name (lower-case letters, digits and _ only), like incident or sc_req_item`);
  return table;
}
