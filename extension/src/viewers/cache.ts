// The disk cache behind "cache-first paint" (stage S2): the last GOOD pull request listing and the last Jira board, kept in J.O.B.S
// storage (globalStorage), so opening or reloading a viewer paints something at once instead of an empty page, with the freshness
// line saying "Stale · Press to refresh" until a fetch confirms it. vscode-free.
//
// Only data the viewers already show: rows of public-to-you fields (titles, logins, times, states). No token, no header, no body of a
// comment. The file is versioned; a file that cannot be read, is the wrong version or the wrong shape is "no cache", never an error.
// A listing is saved only when EVERY repo was read (a partly failed read keeps the last full one), and writes are atomic (tmp + rename).

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PrListing } from './types.js';
import type { TicketRowView } from './ticketActions.js';

export const CACHE_VERSION = 1;
export const CACHE_FILE = 'viewers-cache.json';

export interface CachedBoard {
  me: string | undefined;
  tickets: TicketRowView[];
}

interface CacheFile {
  version: number;
  prs?: { savedAt: number; listing: PrListing };
  board?: { savedAt: number; board: CachedBoard };
}

export interface ViewerCache {
  loadPrs(): { listing: PrListing; savedAt: number } | undefined;
  /** Saves a listing when every group was read; returns whether it was saved. */
  savePrs(listing: PrListing, now: number): boolean;
  loadBoard(): { board: CachedBoard; savedAt: number } | undefined;
  saveBoard(board: CachedBoard, now: number): boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A listing that has the shape the viewer needs; anything else is dropped. */
export function validListing(v: unknown): v is PrListing {
  if (!isObj(v) || typeof v.me !== 'string' || typeof v.fetchedAt !== 'number' || !Array.isArray(v.groups)) return false;
  return v.groups.every((g) => isObj(g) && typeof g.repo === 'string' && Array.isArray(g.rows) && g.rows.every((r) => isObj(r) && typeof r.number === 'number' && typeof r.title === 'string' && typeof r.repo === 'string'));
}

export function validBoard(v: unknown): v is CachedBoard {
  return isObj(v) && Array.isArray(v.tickets) && v.tickets.every((t) => isObj(t) && typeof t.key === 'string' && typeof t.summary === 'string');
}

export class FileViewerCache implements ViewerCache {
  private readonly file: string;

  constructor(storagePath: string) {
    this.file = path.join(storagePath, CACHE_FILE);
  }

  private read(): CacheFile | undefined {
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as unknown;
      return isObj(raw) && raw.version === CACHE_VERSION ? (raw as unknown as CacheFile) : undefined;
    } catch {
      return undefined;
    }
  }

  private write(next: CacheFile): boolean {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next));
      fs.renameSync(tmp, this.file);
      return true;
    } catch {
      return false; // a cache that cannot be written is only a slower next open
    }
  }

  loadPrs(): { listing: PrListing; savedAt: number } | undefined {
    const p = this.read()?.prs;
    return p && typeof p.savedAt === 'number' && validListing(p.listing) ? { listing: p.listing, savedAt: p.savedAt } : undefined;
  }

  savePrs(listing: PrListing, now: number): boolean {
    if (listing.groups.length === 0 || listing.groups.some((g) => g.error)) return false;
    return this.write({ ...(this.read() ?? { version: CACHE_VERSION }), version: CACHE_VERSION, prs: { savedAt: now, listing } });
  }

  loadBoard(): { board: CachedBoard; savedAt: number } | undefined {
    const b = this.read()?.board;
    return b && typeof b.savedAt === 'number' && validBoard(b.board) ? { board: b.board, savedAt: b.savedAt } : undefined;
  }

  saveBoard(board: CachedBoard, now: number): boolean {
    return this.write({ ...(this.read() ?? { version: CACHE_VERSION }), version: CACHE_VERSION, board: { savedAt: now, board } });
  }
}

/** An in-memory cache (tests, and hosts with no storage). */
export class MemoryViewerCache implements ViewerCache {
  prs: { listing: PrListing; savedAt: number } | undefined;
  board: { board: CachedBoard; savedAt: number } | undefined;
  loadPrs(): { listing: PrListing; savedAt: number } | undefined {
    return this.prs;
  }
  savePrs(listing: PrListing, now: number): boolean {
    if (listing.groups.length === 0 || listing.groups.some((g) => g.error)) return false;
    this.prs = { listing, savedAt: now };
    return true;
  }
  loadBoard(): { board: CachedBoard; savedAt: number } | undefined {
    return this.board;
  }
  saveBoard(board: CachedBoard, now: number): boolean {
    this.board = { board, savedAt: now };
    return true;
  }
}
