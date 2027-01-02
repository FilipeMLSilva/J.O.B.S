// What Flow remembers, in one small file every window of this PC shares (`<storage>/flow/memory.json`). Reading it, deciding and writing it back is one
// closed step (`update`), held by a lock file, so two windows never lose each other's try or make the same move. `vscode`-free.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { retry, withLock } from '../fileLock.js';
import { NO_MEMORY, type FlowMemory, type Merged, type Tries } from './core.js';

export interface FlowStore {
  load(): Promise<FlowMemory>;
  /** `change` gets what is there now and gives what is to be kept (the same object: nothing is written). Resolves with what is kept. */
  update(change: (mem: FlowMemory) => FlowMemory): Promise<FlowMemory>;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Only what has the right shape is kept: a damaged file costs the memory of the tries, never the mode. */
export function readMemory(text: string | undefined): FlowMemory {
  if (!text) return NO_MEMORY;
  let v: Record<string, unknown>;
  try {
    v = obj(JSON.parse(text));
  } catch {
    return NO_MEMORY;
  }
  const tries: Record<string, Tries> = {};
  for (const [id, x] of Object.entries(obj(v['tries']))) {
    const t = obj(x);
    if (Number.isInteger(t['n']) && Number.isFinite(t['at'])) tries[id] = { n: t['n'] as number, at: t['at'] as number, why: typeof t['why'] === 'string' ? t['why'] : '', ...(t['ok'] === true ? { ok: true as const } : {}) };
  }
  const held = Array.isArray(v['held']) ? v['held'].filter((k): k is string => typeof k === 'string') : [];
  const taken = Object.fromEntries(Object.entries(obj(v['taken'])).filter((e): e is [string, number] => Number.isFinite(e[1])));
  const merged = (Array.isArray(v['merged']) ? v['merged'] : []).map(obj).filter((m) => typeof m['key'] === 'string' && typeof m['title'] === 'string' && Number.isFinite(m['at'])) as unknown as Merged[];
  const rounds = Object.fromEntries(Object.entries(obj(v['rounds'])).filter((e): e is [string, number] => Number.isInteger(e[1])));
  const took = Object.fromEntries(Object.entries(obj(v['took'])).flatMap(([k, x]) => { const t = obj(x); return typeof t['flow'] === 'string' && Number.isFinite(t['at']) ? [[k, { flow: t['flow'], at: t['at'] as number }]] : []; }));
  return { held, tries, taken, merged, ...(Object.keys(took).length ? { took } : {}), ...(Object.keys(rounds).length ? { rounds } : {}) };
}

export class FileFlowStore implements FlowStore {
  constructor(private readonly storagePath: string) {}
  private get dir(): string {
    return path.join(this.storagePath, 'flow');
  }
  private get file(): string {
    return path.join(this.dir, 'memory.json');
  }

  async load(): Promise<FlowMemory> {
    return readMemory(
      await fs.readFile(this.file, 'utf8').catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return undefined;
        throw err;
      }),
    );
  }

  async update(change: (mem: FlowMemory) => FlowMemory): Promise<FlowMemory> {
    return withLock(path.join(this.dir, 'memory.lock'), async () => {
      const had = await this.load();
      const next = change(had);
      if (next !== had) {
        const tmp = `${this.file}.${process.pid}.tmp`; // one writer at a time: the lock is held
        await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
        await retry(() => fs.rename(tmp, this.file));
      }
      return next;
    });
  }
}
