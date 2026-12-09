// "Changed since you last looked", remembered on this machine: one small JSON file in the J.O.B.S storage folder
// (`viewers-seen.json`), a map from PR key to what it looked like when you last opened it. Best effort: a missing or
// unreadable file means every PR is new to you, never an error.

import { writeFileSyncResilient } from '../resilience/storage.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SeenPr } from './types.js';

export const SEEN_FILE = 'viewers-seen.json';

export interface SeenStore {
  load(): Record<string, SeenPr>;
  save(map: Record<string, SeenPr>): void;
}

export class FileSeenStore implements SeenStore {
  constructor(private readonly dir: string) {}

  load(): Record<string, SeenPr> {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, SEEN_FILE), 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, SeenPr>) : {};
    } catch {
      return {};
    }
  }

  save(map: Record<string, SeenPr>): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileSyncResilient('viewers seen', path.join(this.dir, SEEN_FILE), JSON.stringify(map));
    } catch {
      // Remembering what you saw is a convenience; losing it only marks PRs as new again.
    }
  }
}

/** the PRs whose re-review you ignored, each with the head commit you let through (`viewers-rereview-ignored.json`). */
export const REREVIEW_IGNORED_FILE = 'viewers-rereview-ignored.json';

export interface ReReviewIgnores {
  load(): Record<string, string>;
  save(map: Record<string, string>): void;
}

export class FileReReviewIgnores implements ReReviewIgnores {
  constructor(private readonly dir: string) {}

  load(): Record<string, string> {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, REREVIEW_IGNORED_FILE), 'utf8')) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
    } catch {
      return {};
    }
  }

  save(map: Record<string, string>): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      writeFileSyncResilient('viewers re-review ignored', path.join(this.dir, REREVIEW_IGNORED_FILE), JSON.stringify(map));
    } catch {
      // Losing it only brings the Re-review back.
    }
  }
}

export class MemoryReReviewIgnores implements ReReviewIgnores {
  constructor(private map: Record<string, string> = {}) {}
  load(): Record<string, string> {
    return { ...this.map };
  }
  save(map: Record<string, string>): void {
    this.map = { ...map };
  }
}

export class MemorySeenStore implements SeenStore {
  constructor(private map: Record<string, SeenPr> = {}) {}
  load(): Record<string, SeenPr> {
    return { ...this.map };
  }
  save(map: Record<string, SeenPr>): void {
    this.map = { ...map };
  }
}
