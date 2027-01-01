// E7: the real store. One hand-editable recipes file in global storage
// (`automations.json`, with its JSON Schema beside it), and small machine-owned
// files under `automations/` for state, the run log and the trace.
// Free of `vscode`; node fs only.

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { RECIPES_FILE, SCHEMA_FILE, parseRecipesFile, recipesSchema, seededFile, type RecipesFile } from './model.js';
import type { AutomationStore, LoadedRecipes, RunRecord, StateFile } from './ports.js';

const MAX_LOG_BYTES = 512 * 1024;
/** A claim outlives anything that could ask for the same start again (a schedule looks back at most to the last start of the editor). */
const CLAIM_KEPT_MS = 90 * 24 * 3600 * 1000;

async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, text, 'utf8');
  await fs.rename(tmp, file);
}

async function readIfExists(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export class FileStore implements AutomationStore {
  constructor(private readonly storagePath: string) {}

  get recipesPath(): string {
    return path.join(this.storagePath, RECIPES_FILE);
  }
  get schemaPath(): string {
    return path.join(this.storagePath, SCHEMA_FILE);
  }
  get dataDir(): string {
    return path.join(this.storagePath, 'automations');
  }

  private async ensureSchema(): Promise<void> {
    const wanted = `${JSON.stringify(recipesSchema(), null, 2)}\n`;
    if ((await readIfExists(this.schemaPath)) !== wanted) await writeAtomic(this.schemaPath, wanted);
  }

  async loadRecipes(): Promise<LoadedRecipes> {
    await this.ensureSchema();
    const text = await readIfExists(this.recipesPath);
    if (text === undefined) {
      // First use: the file is created with the paused example recipe.
      const file = seededFile();
      await this.saveRecipes(file);
      return { file, problems: [], unreadable: false };
    }
    return parseRecipesFile(text);
  }

  async saveRecipes(file: RecipesFile): Promise<void> {
    await this.ensureSchema();
    await writeAtomic(this.recipesPath, `${JSON.stringify(file, null, 2)}\n`);
  }

  async loadState(): Promise<StateFile> {
    const text = await readIfExists(path.join(this.dataDir, 'state.json'));
    if (!text) return {};
    try {
      const v = JSON.parse(text) as unknown;
      return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as StateFile) : {};
    } catch {
      return {}; // a damaged state file only means the schedule restarts from now
    }
  }

  async saveState(state: StateFile): Promise<void> {
    await writeAtomic(path.join(this.dataDir, 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
  }

  /** One empty file per start, made with an exclusive create: the file system lets only one window succeed. */
  async claim(key: string): Promise<boolean> {
    const dir = path.join(this.dataDir, 'claims');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, createHash('sha256').update(key).digest('hex').slice(0, 32));
    try {
      await (await fs.open(file, 'wx')).close();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err; // could not tell: the caller says so and runs nothing
    }
    await this.dropOldClaims(dir);
    return true;
  }

  private async dropOldClaims(dir: string): Promise<void> {
    const limit = Date.now() - CLAIM_KEPT_MS;
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      const file = path.join(dir, name);
      const stat = await fs.stat(file).catch(() => undefined);
      if (stat && stat.mtimeMs < limit) await fs.rm(file, { force: true }).catch(() => undefined);
    }
  }

  private async appendLine(name: string, value: unknown): Promise<void> {
    const file = path.join(this.dataDir, name);
    await fs.mkdir(this.dataDir, { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(value)}\n`, 'utf8');
    const stat = await fs.stat(file);
    if (stat.size > MAX_LOG_BYTES) {
      const lines = (await fs.readFile(file, 'utf8')).split('\n').filter(Boolean);
      await writeAtomic(file, `${lines.slice(Math.floor(lines.length / 2)).join('\n')}\n`);
    }
  }

  appendRun(record: RunRecord): Promise<void> {
    return this.appendLine('runs.jsonl', record);
  }

  async recentRuns(limit: number): Promise<RunRecord[]> {
    const text = await readIfExists(path.join(this.dataDir, 'runs.jsonl'));
    if (!text) return [];
    const out: RunRecord[] = [];
    for (const line of text.split('\n').filter(Boolean).slice(-limit)) {
      try {
        out.push(JSON.parse(line) as RunRecord);
      } catch {
        // a torn line is skipped
      }
    }
    return out;
  }

  appendTrace(line: { runId: string; step: string; detail?: string; at: number }): Promise<void> {
    return this.appendLine('trace.jsonl', line);
  }
}
