// The Activity lines of an ITSM item (what changed on it, newest first), kept so the focus (B2b) can draw them and the tray can
// name them. A small persisted log per ITSM number; capped so it never grows. Free of `vscode`.

import fs from 'node:fs';
import path from 'node:path';
import type { ItsmChange, ItsmChangeKind } from './diff.js';

export const ITSM_ACTIVITY_FILE = 'itsm-activity.json';
export const ACTIVITY_PER_ITEM = 40;
export const ACTIVITY_ITEMS = 200;

export interface ItsmActivityLine {
  at: number;
  kind: ItsmChangeKind;
  text: string;
}

export interface ItsmActivityStore {
  load(): Record<string, ItsmActivityLine[]>;
  save(all: Record<string, ItsmActivityLine[]>): void;
}

export class FileItsmActivityStore implements ItsmActivityStore {
  constructor(private readonly dir: string) {}
  load(): Record<string, ItsmActivityLine[]> {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, ITSM_ACTIVITY_FILE), 'utf8')) as unknown;
      return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, ItsmActivityLine[]>) : {};
    } catch {
      return {};
    }
  }
  save(all: Record<string, ItsmActivityLine[]>): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, ITSM_ACTIVITY_FILE), JSON.stringify(all));
    } catch {
      // a log: losing it loses history lines, never behaviour
    }
  }
}

export function memoryActivityStore(): ItsmActivityStore & { value: Record<string, ItsmActivityLine[]> } {
  const s = { value: {} as Record<string, ItsmActivityLine[]>, load: () => structuredClone(s.value), save: (all: Record<string, ItsmActivityLine[]>) => void (s.value = structuredClone(all)) };
  return s;
}

export class ItsmActivity {
  constructor(private readonly store: ItsmActivityStore) {}

  add(changes: readonly ItsmChange[]): void {
    if (changes.length === 0) return;
    const all = this.store.load();
    for (const c of changes) {
      const list = all[c.number] ?? [];
      list.unshift({ at: c.at, kind: c.kind, text: c.text });
      all[c.number] = list.slice(0, ACTIVITY_PER_ITEM);
    }
    // The newest-touched items stay: the log of a ticket long gone is the first to go.
    const keys = Object.keys(all);
    if (keys.length > ACTIVITY_ITEMS) {
      const newest = (k: string): number => all[k]?.[0]?.at ?? 0;
      for (const k of keys.sort((a, b) => newest(a) - newest(b)).slice(0, keys.length - ACTIVITY_ITEMS)) delete all[k];
    }
    this.store.save(all);
  }

  /** The lines of one ITSM ticket, newest first. */
  of(number: string): ItsmActivityLine[] {
    return this.store.load()[number.toUpperCase()] ?? [];
  }
}
