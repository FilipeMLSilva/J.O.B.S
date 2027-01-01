// One thing at a time across every window of this PC, for work that takes milliseconds: a file made with an exclusive create is the lock. `vscode`-free.
import { promises as fs } from 'node:fs';
import * as path from 'node:path';

/** A lock older than this belongs to a window that died: holding it takes milliseconds. */
const LOCK_STALE_MS = 10_000;
const LOCK_TRIES = 200;
const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
/** Windows refuses a rename or a create for a moment while another program reads the file. */
const BUSY = new Set(['EEXIST', 'EPERM', 'EACCES', 'EBUSY']);

export async function withLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await retry(async () => {
    try {
      await (await fs.open(file, 'wx')).close();
    } catch (err) {
      const stat = await fs.stat(file).catch(() => undefined);
      if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) await fs.rm(file, { force: true }).catch(() => undefined);
      throw err;
    }
  });
  try {
    return await work();
  } finally {
    await fs.rm(file, { force: true }).catch(() => undefined);
  }
}

/** Tries again while Windows says the file is busy. */
export async function retry(go: () => Promise<void>): Promise<void> {
  for (let n = 1; ; n++) {
    try {
      return await go();
    } catch (err) {
      if (n >= LOCK_TRIES || !BUSY.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
      await pause(5 + Math.random() * 20);
    }
  }
}
