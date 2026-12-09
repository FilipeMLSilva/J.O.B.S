// The result store. ONE state file in J.O.B.S storage, keyed by (agent file hash, slot, model, fixture-set version); the baseline (the J.O.B.S default
// agent's own run) is keyed by (slot, model, fixture-set version). A key whose part changed (the agent file was edited, the model changed, a fixture changed) simply
// does not exist: a stale result is a miss, never a stale hit. The write is atomic (temp file, then rename). `vscode`-free.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { CheckableSlot, SlotRun } from './types.js';

export interface StorePort {
  /** The file's text, or undefined when there is none. */
  read(): Promise<string | undefined>;
  /** Replaces the file whole; atomic. */
  write(text: string): Promise<void>;
}

/** The file on disk: write to `<file>.tmp-<pid>-<n>`, then rename over it (the counter keeps two writers' temp files apart). */
let tmpCounter = 0;
export function fileStorePort(file: string): StorePort {
  return {
    async read() {
      try {
        return await readFile(file, 'utf8');
      } catch {
        return undefined;
      }
    },
    async write(text) {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}-${(tmpCounter += 1)}`;
      await writeFile(tmp, text, 'utf8');
      await rename(tmp, file);
    },
  };
}

export const STORE_FILE = 'agent-checks.json';
const MAX_ENTRIES = 300;

/** The hash of an agent file's text (line endings normalised), so a re-save with no change is the same key. */
export const agentHash = (text: string): string => createHash('sha256').update(text.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);

export const candidateKey = (hash: string, slot: CheckableSlot, model: string, version: string): string => `agent:${hash}|${slot}|${model}|${version}`;
export const baselineKey = (slot: CheckableSlot, model: string, version: string): string => `baseline|${slot}|${model}|${version}`;

interface FileShape {
  version: 1;
  entries: Record<string, SlotRun>;
}

export class CheckStore {
  /** Writes are queued: two runs finishing together cannot overwrite each other's entry. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly port: StorePort) {}

  private async load(): Promise<FileShape> {
    const text = await this.port.read();
    if (text) {
      try {
        const v = JSON.parse(text) as Partial<FileShape>;
        if (v && v.version === 1 && v.entries && typeof v.entries === 'object') return { version: 1, entries: v.entries };
      } catch {
        // an unreadable file is an empty store: every key is a miss and the next put rewrites it
      }
    }
    return { version: 1, entries: {} };
  }

  async get(key: string): Promise<SlotRun | undefined> {
    return (await this.load()).entries[key];
  }

  /** The run for this key; a run that did not complete (`notRun`) is a miss for a cache lookup (the check runs again) but is still what the screen shows. */
  async getComplete(key: string): Promise<SlotRun | undefined> {
    const r = await this.get(key);
    return r && !r.notRun ? r : undefined;
  }

  put(key: string, run: SlotRun): Promise<void> {
    const next = this.queue.then(async () => {
      const f = await this.load();
      f.entries[key] = run;
      const keys = Object.keys(f.entries);
      if (keys.length > MAX_ENTRIES) {
        for (const k of keys.sort((a, b) => f.entries[a]!.ranAt - f.entries[b]!.ranAt).slice(0, keys.length - MAX_ENTRIES)) delete f.entries[k];
      }
      await this.port.write(`${JSON.stringify(f, null, 1)}\n`);
    });
    this.queue = next.catch(() => undefined);
    return next;
  }
}

const stores = new Map<string, CheckStore>();
/** ONE `CheckStore` per file: its write queue is per instance, so every caller of the same file must share it. */
export function sharedCheckStore(file: string): CheckStore {
  let s = stores.get(file);
  if (!s) {
    s = new CheckStore(fileStorePort(file));
    stores.set(file, s);
  }
  return s;
}
