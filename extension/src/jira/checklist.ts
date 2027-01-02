// The ticket's own checklist is ticked when J.O.B.S moves it to Done. Only what was proved is ticked: a criterion marked met by the
// checker, by a proof, or by the person, whose text is an item of the checklist. Nothing is ever unticked, added or renamed, and every other part of the field goes
// back as it was read. Ticked before the move: a closed ticket may refuse edits, and a checklist may refuse a Done while its items are open. `vscode`-free.

import { criterionText } from '../acceptance/extract.js';
import { isChecklistField, isChecklistObject, isLegacyFieldName } from '../live/acceptanceField.js';
import type { JiraPort, JiraWrite } from './types.js';
import { jiraWrites } from './writeFunnel.js';

const same = (s: string): string => criterionText(s).replace(/\s+/g, ' ').trim().toLowerCase();

/** The field's value with these criteria ticked, and the items that changed. Undefined: it is no checklist, or nothing in it changes. */
export function ticked(value: unknown, met: readonly string[]): { value: unknown[]; items: string[] } | undefined {
  if (!Array.isArray(value) || !value.length || !value.every(isChecklistObject)) return undefined;
  const wanted = new Set(met.map(same).filter(Boolean));
  const items: string[] = [];
  const next = value.map((o) => (!o.isHeader && o.checked === false && wanted.has(same(o.name)) ? (items.push(o.name), { ...o, checked: true }) : o));
  return items.length ? { value: next, items } : undefined;
}

/** Ticks them on the ticket, from the checklist as it is in Jira now. Answers the items it ticked. */
export async function tickChecklist(jira: Pick<JiraPort, 'fields' | 'issue' | 'updateFields'>, key: string, met: readonly string[], write: JiraWrite): Promise<string[]> {
  if (!met.length || !jira.updateFields) return [];
  const ids = (await jira.fields()).filter((f) => isChecklistField(f) && !isLegacyFieldName(f.name)).map((f) => f.id);
  if (!ids.length) return [];
  const fields = ((await jira.issue(key, ids)) as { fields?: Record<string, unknown> }).fields ?? {};
  const done: string[] = [];
  for (const id of ids) {
    const t = ticked(fields[id], met);
    if (!t) continue;
    await jiraWrites(jira).updateFields!(key, { set: { [id]: t.value } }, write);
    done.push(...t.items);
  }
  return done;
}
