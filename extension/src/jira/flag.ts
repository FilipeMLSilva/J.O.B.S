// Jira's flag (the "Flagged" field, value Impediment): read on Dev's board and the PO boards, set and cleared from both cockpits. Jira Data Center
// has no flag endpoint: the flag is its custom field, so it is found by name once and written like any field (through the write funnel). `vscode`-free.

import type { JiraPort, JiraReadPort, JiraWrite } from './types.js';
import { forTicket } from '../projects/projects.js';
import { jiraWrites } from './writeFunnel.js';

export const FLAG_VALUE = 'Impediment';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A flag shows up as a boolean `flagged`, or as a custom field holding the word Impediment (the field read by id, or any custom field when its id is not known). */
export function isFlagged(fields: Json, fieldId?: string): boolean {
  if (fields.flagged === true) return true;
  const holds = (v: unknown): boolean => arr(v).some((x) => /impediment/i.test(str(obj(x).value) || str(x)));
  if (fieldId) return holds(fields[fieldId]);
  return Object.entries(fields).some(([k, v]) => /^customfield_/.test(k) && holds(v));
}

// Per client AND per instance. `baseUrl()` is scope-aware (the ticket the call runs for), so Alpha's and Beta's different field ids never mix.
const known = new WeakMap<object, Map<string, Promise<string | undefined>>>();

/** The id of the site's "Flagged" field (read once per Jira instance); undefined when the site has none or the fields cannot be read. */
export function flagFieldId(jira: Pick<JiraReadPort, 'fields'> & { baseUrl?: () => string }): Promise<string | undefined> {
  let per = known.get(jira);
  if (!per) known.set(jira, (per = new Map()));
  let instance = '';
  try {
    instance = jira.baseUrl?.() ?? '';
  } catch {
    instance = '';
  }
  let hit = per.get(instance);
  if (!hit) {
    hit = jira.fields().then(
      (fs) => fs.find((f) => f.custom && f.name.trim().toLowerCase() === 'flagged')?.id,
      () => undefined,
    );
    per.set(instance, hit);
  }
  return hit;
}

/** Flags (`on`) or unflags a ticket. Refused in words when the site has no Flagged field or the connection cannot set fields. */
export function setFlag(jira: Pick<JiraPort, 'fields' | 'updateFields'> & { baseUrl?: () => string }, key: string, on: boolean, write: JiraWrite): Promise<{ ok: true } | { ok: false; message: string }> {
  // the read of the field id and the write both run on the ticket's own instance
  return forTicket(key, () => setFlagHere(jira, key, on, write));
}

async function setFlagHere(jira: Pick<JiraPort, 'fields' | 'updateFields'> & { baseUrl?: () => string }, key: string, on: boolean, write: JiraWrite): Promise<{ ok: true } | { ok: false; message: string }> {
  const id = await flagFieldId(jira);
  if (!id) return { ok: false, message: 'This Jira has no "Flagged" field J.O.B.S can set, so nothing was changed.' };
  if (!jira.updateFields) return { ok: false, message: 'This Jira connection cannot set fields, so nothing was changed.' };
  await jiraWrites(jira).updateFields!(key, { set: { [id]: on ? [{ value: FLAG_VALUE }] : null } }, write);
  return { ok: true };
}
