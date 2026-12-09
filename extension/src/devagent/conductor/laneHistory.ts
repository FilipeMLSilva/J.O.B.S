// The sizes (files, lines) of the runs that reached Self-Review, kept in the extension's storage. The direct lane's thresholds are derived from them (lane.ts).

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { PastRun } from './lane.js';

export const HISTORY_CAP = 200;

const adding = new Map<string, Promise<unknown>>();

export class FileLaneHistory {
  private readonly file: string;
  constructor(private readonly dir: string) {
    this.file = join(dir, 'lane-history.json');
  }

  async read(): Promise<PastRun[]> {
    try {
      const v: unknown = JSON.parse(await readFile(this.file, 'utf8'));
      if (!Array.isArray(v)) return [];
      return v.filter((r): r is PastRun => typeof r === 'object' && r !== null && Number.isFinite((r as PastRun).files) && Number.isFinite((r as PastRun).lines));
    } catch {
      return [];
    }
  }

  /** Runs side by side (each host run makes its own FileLaneHistory) add one after another: two at once lost a run, or wrote one temp file twice. */
  add(run: PastRun): Promise<void> {
    const previous = adding.get(this.file) ?? Promise.resolve();
    const next = previous.then(() => this.addNow(run));
    const tail = next.catch(() => undefined);
    adding.set(this.file, tail);
    void tail.then(() => adding.get(this.file) === tail && adding.delete(this.file));
    return next;
  }

  private async addNow(run: PastRun): Promise<void> {
    const all = [...(await this.read()), { files: run.files, lines: run.lines }].slice(-HISTORY_CAP);
    await mkdir(this.dir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(all), 'utf8');
    await rename(tmp, this.file);
  }
}
