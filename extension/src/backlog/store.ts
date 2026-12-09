// The per-ticket refinement record, remembered on this machine: one small JSON file in the J.O.B.S storage folder
// (`backlog-refine.json`), a map from ticket key to its record. Best effort on read (a missing or unreadable file means no ticket
// is refined), and an error on a failed write is reported to the caller, which says so: a record that was not saved must not be
// claimed as saved.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BacklogRecord } from './types.js';

export const BACKLOG_FILE = 'backlog-refine.json';

export interface BacklogStore {
  get(key: string): BacklogRecord | undefined;
  put(record: BacklogRecord): void;
  all(): BacklogRecord[];
  /** forgets a ticket's record (the Undo of a "Mark as refined" on a ticket never refined here). */
  remove(key: string): void;
}

export class FileBacklogStore implements BacklogStore {
  constructor(private readonly dir: string) {}

  private read(): Record<string, BacklogRecord> {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, BACKLOG_FILE), 'utf8')) as { tickets?: unknown };
      const tickets = parsed?.tickets;
      return tickets && typeof tickets === 'object' && !Array.isArray(tickets) ? (tickets as Record<string, BacklogRecord>) : {};
    } catch {
      return {};
    }
  }

  get(key: string): BacklogRecord | undefined {
    return this.read()[key];
  }

  put(record: BacklogRecord): void {
    const tickets = this.read();
    tickets[record.key] = record;
    this.write(tickets);
  }

  remove(key: string): void {
    const tickets = this.read();
    if (!(key in tickets)) return;
    delete tickets[key];
    this.write(tickets);
  }

  private write(tickets: Record<string, BacklogRecord>): void {
    fs.mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, BACKLOG_FILE);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, tickets }, null, 2));
    fs.renameSync(`${file}.tmp`, file);
  }

  all(): BacklogRecord[] {
    return Object.values(this.read());
  }
}

export class MemoryBacklogStore implements BacklogStore {
  private readonly map = new Map<string, BacklogRecord>();
  get(key: string): BacklogRecord | undefined {
    const r = this.map.get(key);
    return r ? structuredClone(r) : undefined;
  }
  put(record: BacklogRecord): void {
    this.map.set(record.key, structuredClone(record));
  }
  all(): BacklogRecord[] {
    return [...this.map.values()].map((r) => structuredClone(r));
  }
  remove(key: string): void {
    this.map.delete(key);
  }
}
