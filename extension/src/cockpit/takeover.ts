// the tickets the person took over (from someone else, or from nobody) and has not continued yet. "Takeover" in the cockpit
// marks one; the next pipeline run of that ticket checks out the previous owner's branch and pulls it (its Checkout & Pull milestone), then
// clears it. One small JSON file in the J.O.B.S storage folder, so a reload between Takeover and Continue keeps it.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeFileSyncResilient } from '../resilience/storage.js';

export const TAKEOVERS_FILE = 'takeovers.json';

export interface Takeover {
  /** The Jira user the ticket was assigned to before (null: nobody). */
  from: string | null;
  at: number;
  /** a takeover of the WHOLE ticket from its collapsed item or one of its PRs: every repository (`owner/name`) that has one
   * of its pull requests or branches. The run then works in all of them, on their existing branches. Absent: the run deduces its repos. */
  repos?: string[];
  /** "Takeover this branch": the one branch (in the one repository of `repos`) the run continues; the ticket's other
   * branches and pull requests are left as they are. Absent: the ticket's branch is picked as before (`pickTakeoverBranch`). */
  branch?: string;
}

export interface TakeoverStore {
  load(): Record<string, Takeover>;
  save(map: Record<string, Takeover>): void;
}

export class FileTakeoverStore implements TakeoverStore {
  constructor(private readonly dir: string) {}
  load(): Record<string, Takeover> {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, TAKEOVERS_FILE), 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, Takeover>) : {};
    } catch {
      return {};
    }
  }
  save(map: Record<string, Takeover>): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileSyncResilient('takeovers', path.join(this.dir, TAKEOVERS_FILE), JSON.stringify(map));
    } catch {
      // Losing it only means the next run cuts the branch as a normal start would.
    }
  }
}

export class MemoryTakeoverStore implements TakeoverStore {
  constructor(private map: Record<string, Takeover> = {}) {}
  load(): Record<string, Takeover> {
    return { ...this.map };
  }
  save(map: Record<string, Takeover>): void {
    this.map = { ...map };
  }
}

export class Takeovers {
  constructor(
    private readonly store: TakeoverStore,
    private readonly now: () => number = Date.now,
  ) {}
  mark(key: string, from: string | null, repos?: readonly string[], branch?: string): void {
    const map = this.store.load();
    map[key.toUpperCase()] = { from, at: this.now(), ...(repos && repos.length ? { repos: [...new Set(repos)] } : {}), ...(branch ? { branch } : {}) };
    this.store.save(map);
  }
  pending(key: string): Takeover | undefined {
    return this.store.load()[key.toUpperCase()];
  }
  /** The run checked the branch out (or the takeover was undone). */
  done(key: string): void {
    const map = this.store.load();
    if (!(key.toUpperCase() in map)) return;
    delete map[key.toUpperCase()];
    this.store.save(map);
  }
}

let hub: Takeovers | undefined;
export function setTakeovers(t: Takeovers): void {
  hub = t;
}
/** The window's takeovers (the cockpit sets it); undefined before the cockpit is up. */
export function takeovers(): Takeovers | undefined {
  return hub;
}
