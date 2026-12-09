// Criteria the person confirmed on the Criteria tab. A proposed (deduced) or code-inferred list is only used by the
// checker after this. The record is tied to the ticket's text hash: when the summary or description changes, the confirmation is
// void and the person is asked again. `vscode`-free.

import { promises as fsp } from 'node:fs';
import { join } from 'node:path';
import type { AccItem, AccSource } from './extract.js';

export interface ConfirmedCriteria {
  hash: string;
  source: AccSource;
  items: AccItem[];
  at: number;
}

export interface ConfirmedStore {
  get(key: string): Promise<ConfirmedCriteria | undefined>;
  set(key: string, record: ConfirmedCriteria): Promise<void>;
}

export class MemoryConfirmedStore implements ConfirmedStore {
  readonly records = new Map<string, ConfirmedCriteria>();
  async get(key: string) {
    return this.records.get(key);
  }
  async set(key: string, record: ConfirmedCriteria) {
    this.records.set(key, record);
  }
}

/** `<storagePath>/criteria-confirmed/<KEY>.json`. A missing or unreadable file means "not confirmed". */
export class FileConfirmedStore implements ConfirmedStore {
  constructor(private readonly storagePath: string) {}
  private file(key: string): string {
    return join(this.storagePath, 'criteria-confirmed', `${key.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
  }
  async get(key: string): Promise<ConfirmedCriteria | undefined> {
    try {
      const r = JSON.parse(await fsp.readFile(this.file(key), 'utf8')) as Partial<ConfirmedCriteria>;
      if (typeof r.hash !== 'string' || !Array.isArray(r.items) || r.items.length === 0 || (r.source !== 'deduced' && r.source !== 'code')) return undefined;
      return { hash: r.hash, source: r.source, items: r.items.filter((i): i is AccItem => !!i && typeof i.id === 'string' && typeof i.text === 'string'), at: typeof r.at === 'number' ? r.at : 0 };
    } catch {
      return undefined;
    }
  }
  async set(key: string, record: ConfirmedCriteria): Promise<void> {
    const f = this.file(key);
    await fsp.mkdir(join(this.storagePath, 'criteria-confirmed'), { recursive: true });
    await fsp.writeFile(f, JSON.stringify(record, null, 2), 'utf8');
  }
}
