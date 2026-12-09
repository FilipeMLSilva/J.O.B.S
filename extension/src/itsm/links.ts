// J.O.B.S's own link store between an ITSM ticket and its Jira counterpart: a small persisted map ITSM number <-> Jira key (plus
// where the lifecycle stands). B4 (the lifecycle) WRITES it when a defect becomes a Jira ticket; the queue READS it, and so does the text scan
// below (a Jira ticket whose summary or description names the ITSM number is its counterpart even when nobody wrote a link). Free of `vscode`.

import fs from 'node:fs';
import path from 'node:path';
import { RECORD_NUMBER } from '../servicenow/types.js';
import type { ItsmLink } from './types.js';

export const ITSM_LINKS_FILE = 'itsm-links.json';
const KEY = /^[A-Z][A-Z0-9]+-\d+$/;

export interface ItsmLinkStore {
  load(): Record<string, ItsmLink>;
  save(all: Record<string, ItsmLink>): void;
}

export class FileItsmLinkStore implements ItsmLinkStore {
  constructor(private readonly dir: string) {}
  load(): Record<string, ItsmLink> {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, ITSM_LINKS_FILE), 'utf8')) as unknown;
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, ItsmLink>) : {};
    } catch {
      return {}; // nothing recorded yet
    }
  }
  save(all: Record<string, ItsmLink>): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, ITSM_LINKS_FILE), JSON.stringify(all));
    } catch {
      // a convenience store: losing it only brings the text scan back as the way a counterpart is found
    }
  }
}

export function memoryLinkStore(initial: Record<string, ItsmLink> = {}): ItsmLinkStore & { value: Record<string, ItsmLink> } {
  const s = { value: { ...initial }, load: () => ({ ...s.value }), save: (all: Record<string, ItsmLink>) => void (s.value = { ...all }) };
  return s;
}

export class ItsmLinks {
  constructor(private readonly store: ItsmLinkStore, private readonly now: () => number = Date.now) {}

  all(): Record<string, ItsmLink> {
    return this.store.load();
  }

  get(number: string): ItsmLink | undefined {
    return this.store.load()[number.toUpperCase()];
  }

  /** The ITSM number a Jira key was made for, from the stored links. */
  itsmOf(jiraKey: string): string | undefined {
    const k = jiraKey.toUpperCase();
    return Object.entries(this.store.load()).find(([, l]) => l.jira?.toUpperCase() === k)?.[0];
  }

  /** Records (or updates) what is known of one ITSM ticket. A Jira key must look like one, a number like a record number. */
  set(number: string, patch: { [K in keyof ItsmLink]?: ItsmLink[K] | undefined }): ItsmLink {
    const n = number.toUpperCase();
    if (!RECORD_NUMBER.test(n)) throw new Error(`'${number}' is not an ITSM record number`);
    if (patch.jira !== undefined && !KEY.test(patch.jira.toUpperCase())) throw new Error(`'${patch.jira}' is not a Jira key`);
    const all = this.store.load();
    const next: ItsmLink = { ...all[n], ...patch, ...(patch.jira ? { jira: patch.jira.toUpperCase() } : {}), at: this.now() };
    for (const k of Object.keys(next) as (keyof ItsmLink)[]) if (next[k] === undefined) delete next[k];
    all[n] = next;
    this.store.save(all);
    return next;
  }

  remove(number: string): void {
    const all = this.store.load();
    delete all[number.toUpperCase()];
    this.store.save(all);
  }
}

/** Every ITSM-looking number a text names (`INC0012345`, `RITM0045120`). Upper-cased. */
export function numbersIn(text: string): string[] {
  return [...new Set([...text.matchAll(/\b([A-Za-z]{2,10}\d{6,12})\b/g)].map((m) => m[1]!.toUpperCase()).filter((n) => RECORD_NUMBER.test(n)))];
}

/**
 * The Jira ticket that stands for each ITSM number: the stored link first, else a Jira ticket whose summary or description names the number.
 * `tickets` are the board's (key, summary, optional description). The first match by key order wins, so the answer does not move between polls.
 */
export function resolveCounterparts(numbers: readonly string[], links: Readonly<Record<string, ItsmLink>>, tickets: readonly { key: string; summary: string; description?: string }[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of numbers) {
    const linked = links[n.toUpperCase()]?.jira;
    if (linked) out.set(n.toUpperCase(), linked.toUpperCase());
  }
  for (const t of [...tickets].sort((a, b) => a.key.localeCompare(b.key))) {
    for (const n of numbersIn(`${t.summary}\n${t.description ?? ''}`)) {
      if (numbers.some((x) => x.toUpperCase() === n) && !out.has(n)) out.set(n, t.key.toUpperCase());
    }
  }
  return out;
}
