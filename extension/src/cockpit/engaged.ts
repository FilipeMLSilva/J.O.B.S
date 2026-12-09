//
//   joined     "Join this branch" / "Join this ticket": pair programming. The ticket stays with its owner (nothing in Jira changes); the joined branch
//              (or every branch of the joined ticket) is Running ("Joined") until the owner opens its pull request, which then follows its own state.
//   takenOver  "Take over the whole ticket" (or the usual Takeover): the ticket is the person's now, as if it had always been assigned to them, so the
//              previous owner's commits on its branches do not make it "In Progress by Other".
//
// Pure apart from the file store; `vscode`-free.

import * as fs from 'node:fs';
import * as path from 'node:path';

export interface EngagedState {
  /** Ticket keys (upper case) the person joined as a whole. */
  tickets: string[];
  /** Branches the person joined: `repo#branch`, with their ticket key. */
  branches: { id: string; key: string }[];
  /** Ticket keys (upper case) the person took over. */
  takenOver: string[];
}

export interface EngagedStore {
  load(): EngagedState;
  save(s: EngagedState): void;
}

const empty = (): EngagedState => ({ tickets: [], branches: [], takenOver: [] });

export class MemoryEngagedStore implements EngagedStore {
  private s = empty();
  load(): EngagedState {
    return { tickets: [...this.s.tickets], branches: [...this.s.branches], takenOver: [...this.s.takenOver] };
  }
  save(s: EngagedState): void {
    this.s = { tickets: [...s.tickets], branches: [...s.branches], takenOver: [...s.takenOver] };
  }
}

export const ENGAGED_FILE = 'cockpit-engaged.json';

export class FileEngagedStore implements EngagedStore {
  constructor(private readonly dir: string) {}
  load(): EngagedState {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(this.dir, ENGAGED_FILE), 'utf8')) as Partial<EngagedState>;
      return { tickets: Array.isArray(raw.tickets) ? raw.tickets : [], branches: Array.isArray(raw.branches) ? raw.branches : [], takenOver: Array.isArray(raw.takenOver) ? raw.takenOver : [] };
    } catch {
      return empty(); // nothing recorded
    }
  }
  save(s: EngagedState): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(path.join(this.dir, ENGAGED_FILE), JSON.stringify(s));
    } catch {
      // a convenience: losing it only shows a joined branch as the owner's again
    }
  }
}

export const branchId = (repo: string, branch: string): string => `${repo.toLowerCase().split('/').slice(-2).join('/')}#${branch}`;

export class Engaged {
  constructor(private readonly store: EngagedStore) {}

  joinTicket(key: string): void {
    const s = this.store.load();
    const k = key.toUpperCase();
    if (!s.tickets.includes(k)) s.tickets.push(k);
    this.store.save(s);
  }

  joinBranch(key: string, repo: string, branch: string): void {
    const s = this.store.load();
    const id = branchId(repo, branch);
    if (!s.branches.some((b) => b.id === id)) s.branches.push({ id, key: key.toUpperCase() });
    this.store.save(s);
  }

  tookOver(key: string): void {
    const s = this.store.load();
    const k = key.toUpperCase();
    if (!s.takenOver.includes(k)) s.takenOver.push(k);
    // Taking the ticket supersedes joining it.
    s.tickets = s.tickets.filter((t) => t !== k);
    s.branches = s.branches.filter((b) => b.key !== k);
    this.store.save(s);
  }

  /** Undo of a takeover: the ticket went back to its previous owner. */
  gaveBack(key: string): void {
    const s = this.store.load();
    s.takenOver = s.takenOver.filter((t) => t !== key.toUpperCase());
    this.store.save(s);
  }

  /** The ticket is done (or gone from the board): nothing to keep for it. */
  forget(key: string): void {
    const s = this.store.load();
    const k = key.toUpperCase();
    this.store.save({ tickets: s.tickets.filter((t) => t !== k), branches: s.branches.filter((b) => b.key !== k), takenOver: s.takenOver.filter((t) => t !== k) });
  }

  ticketJoined(key: string): boolean {
    return this.store.load().tickets.includes(key.toUpperCase());
  }

  branchJoined(repo: string, branch: string): boolean {
    const id = branchId(repo, branch);
    return this.store.load().branches.some((b) => b.id === id);
  }

  takenOver(key: string): boolean {
    return this.store.load().takenOver.includes(key.toUpperCase());
  }
}
