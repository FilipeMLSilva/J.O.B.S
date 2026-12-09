//

import { projectMap } from '../projects/projects.js';

/**
 * Per Jira instance (its address), so reading Beta's projects never drops Alpha's: a key is known when ANY instance lists its project.
 * (One list replaced by the last board read made every `[ACME-…]` pull request keyless once a Beta board was read after the Alpha one.)
 */
const bySource = new Map<string, ReadonlySet<string>>();
let known: ReadonlySet<string> = new Set();

/** The project keys one Jira instance listed (an empty list changes nothing). `source`: the instance's address. */
export function setKnownProjects(keys: Iterable<string>, source = ''): void {
  const next = new Set([...keys].map((k) => k.trim().toUpperCase()).filter(Boolean));
  if (!next.size) return;
  bySource.set(source, next);
  known = new Set([...bySource.values()].flatMap((s) => [...s]));
}

export function knownProjectsLoaded(): boolean {
  return known.size > 0;
}

/** True when the key's project is a Jira project this person can see, or one `jobs.projects` names, or when the projects are not known yet. */
export function isKnownProject(key: string): boolean {
  if (!known.size) return true;
  const project = key.slice(0, key.lastIndexOf('-')).toUpperCase();
  return known.has(project) || (projectMap()?.jiraProjectKeys().includes(project) ?? false);
}

/** For tests: forget the list. */
export function resetKnownProjects(): void {
  bySource.clear();
  known = new Set();
}

/**
 * The ticket keys a text names, in order: `ABC-12` as a whole word, not a version (`ip-address-10.7.4` names no ticket), of a known project.
 */
export function keysInText(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b([A-Z][A-Z0-9_]*-\d+)\b(?!\.\d)/gi)) {
    const key = m[1]!.toUpperCase();
    if (key !== 'TASK-0000' && isKnownProject(key)) out.push(key);
  }
  return out;
}
