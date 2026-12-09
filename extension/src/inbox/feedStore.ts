// The feed's snapshots and event list, kept in J.O.B.S storage (`inbox-feed.json`). Written atomically (a temp file
// then a rename), so a crash mid-write leaves the old state and never half a file. An unreadable file is treated as
// no state: the next poll is a fresh baseline, which loses events but never invents them.

import { quarantine, writeAtomic } from '../resilience/storage.js';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { FeedState, FeedStorePort } from './feedTypes.js';

export const FEED_FILE = 'inbox-feed.json';

export class FileFeedStore implements FeedStorePort {
  private readonly file: string;

  constructor(storageDir: string) {
    this.file = path.join(storageDir, FEED_FILE);
  }

  async load(): Promise<FeedState | undefined> {
    let text: string;
    try {
      text = await fs.readFile(this.file, 'utf8');
    } catch {
      return undefined;
    }
    try {
      const parsed = JSON.parse(text) as Partial<FeedState> | null;
      if (!parsed || parsed.version !== 1 || typeof parsed.snapshot !== 'object') {
        quarantine('inbox feed', this.file, 'not the feed state J.O.B.S writes');
        return undefined;
      }
      return { ...parsed, events: parsed.events ?? [], http: { etags: {}, ...parsed.http }, me: parsed.me ?? {}, backoff: parsed.backoff ?? { until: 0, attempts: 0 }, seenAt: parsed.seenAt ?? 0 } as FeedState;
    } catch {
      quarantine('inbox feed', this.file, 'not valid JSON');
      return undefined;
    }
  }

  async save(state: FeedState): Promise<void> {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await writeAtomic('inbox feed', this.file, JSON.stringify(state, null, 2));
  }
}
