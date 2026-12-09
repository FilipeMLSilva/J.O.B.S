// Which ITSM record classes the cockpit shows. `jobs.itsm.hiddenClasses` names the classes the person hid (by the class's display name, any
// case), set in Settings under ITSM (its row offers the types of the last read to add). A hidden class is left out of the queue and raises no
// notification; nothing is filtered in ServiceNow, so un-hiding brings the records back at once. vscode-free.

import type { ItsmRecord } from './types.js';

export interface ItsmClassChip {
  name: string;
  count: number;
  hidden: boolean;
}

const norm = (s: string): string => s.trim().toLowerCase();

/** The setting's value as a clean set (lower case). */
export function hiddenClassSet(raw: unknown): Set<string> {
  return new Set((Array.isArray(raw) ? raw : []).filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(norm));
}

export const isHiddenClass = (className: string | undefined, hidden: ReadonlySet<string>): boolean => !!className && hidden.has(norm(className));

/** One chip per class in the read, most records first; a hidden class is still listed so it can be shown again. */
export function classChips(records: readonly Pick<ItsmRecord, 'className'>[], hidden: ReadonlySet<string>): ItsmClassChip[] {
  const count = new Map<string, number>();
  for (const r of records) if (r.className) count.set(r.className, (count.get(r.className) ?? 0) + 1);
  return [...count].map(([name, n]) => ({ name, count: n, hidden: hidden.has(norm(name)) })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

let lastRead: ItsmClassChip[] = [];

/** The cockpit's last ITSM read, by type (for the Settings row, which has no read of its own). */
export function noteItsmTypes(chips: readonly ItsmClassChip[]): void {
  lastRead = [...chips];
}

export function knownItsmTypes(): readonly ItsmClassChip[] {
  return lastRead;
}
