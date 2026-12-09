// finish: what research keeps across a reload, in plain JSON files under the extension's storage folder (no `vscode`; the folder is handed in).
//   FileRunStore     a run's record per ticket (blocks, reports, facts, snapshot), so a run resumes and its findings survive a restart;
//   JsonFile         one small JSON document written atomically (temp file, then rename): the person's overrule / skip decisions and the autonomy log.
// A file that cannot be read (damaged, half-written) is treated as empty and kept beside as `.bad`, never thrown at the person: research then simply runs again.

import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RunRecord, RunStore } from './run.js';

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 80) || 'x';

export class JsonFile<T> {
  constructor(
    private readonly path: string,
    private readonly empty: () => T,
  ) {}

  read(): T {
    try {
      if (!existsSync(this.path)) return this.empty();
      return JSON.parse(readFileSync(this.path, 'utf8')) as T;
    } catch {
      try {
        copyFileSync(this.path, `${this.path}.bad`);
      } catch {
        // nothing to keep
      }
      return this.empty();
    }
  }

  write(value: T): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(value), 'utf8');
    renameSync(tmp, this.path);
  }
}

export class FileRunStore implements RunStore {
  constructor(private readonly dir: string) {}

  private file(ticket: string): JsonFile<RunRecord | undefined> {
    return new JsonFile<RunRecord | undefined>(join(this.dir, `${safeName(ticket)}.run.json`), () => undefined);
  }

  load(ticket: string): RunRecord | undefined {
    const r = this.file(ticket).read();
    return r && typeof r === 'object' && typeof r.textHash === 'string' && r.snapshot && r.snapshot.ticket === ticket ? r : undefined;
  }

  save(ticket: string, record: RunRecord): void {
    try {
      this.file(ticket).write(record);
    } catch {
      // a disk that will not take it never breaks a run; the run is just not resumable
    }
  }
}
