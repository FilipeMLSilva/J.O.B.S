// How many Copilot requests each model role made today. These calls are not free, so the budget view shows them per
// role. One row per request is appended to `model-roles.jsonl` in J.O.B.S storage (role, the model asked for, the exact id that
// answered, the outcome) and nothing else: no prompt, no answer, no ticket. `vscode`-free.

import { retryFsSync } from '../resilience/storage.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MODEL_ROLES, type ModelRole } from './roles.js';

export type UsageOutcome = 'ok' | 'fell-back' | 'failed' | 'declined';

export interface UsageRow {
  at: number;
  role: ModelRole;
  /** The model the call wanted. */
  wanted: string;
  /** The exact id that answered, when one did. */
  id?: string;
  outcome: UsageOutcome;
}

export interface UsageSink {
  record(row: UsageRow): void;
}

export const USAGE_FILE = 'model-roles.jsonl';

export class UsageLog implements UsageSink {
  private rows: UsageRow[] = [];
  private loaded = false;

  constructor(
    private readonly storagePath: string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  private file(): string | undefined {
    return this.storagePath ? path.join(this.storagePath, USAGE_FILE) : undefined;
  }

  private load(): void {
    if (this.loaded) return;
    this.loaded = true;
    const f = this.file();
    if (!f) return;
    try {
      this.rows = fs
        .readFileSync(f, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l) as UsageRow)
        .filter((r) => this.sameDay(r.at));
    } catch {
      this.rows = [];
    }
  }

  private sameDay(at: number): boolean {
    return new Date(at).toDateString() === new Date(this.now()).toDateString();
  }

  record(row: UsageRow): void {
    this.load();
    this.rows.push(row);
    const f = this.file();
    if (!f) return;
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      retryFsSync('model usage', () => fs.appendFileSync(f, `${JSON.stringify(row)}\n`, 'utf8'));
    } catch {
      // The count stays in memory; a full disk must not stop a model call.
    }
  }

  /** Requests made today per role. `failed` and `declined` are not requests that reached a model, so they are not counted. */
  today(): Record<ModelRole, number> {
    this.load();
    const out = { summarize: 0, light: 0, development: 0, plan: 0 } as Record<ModelRole, number>;
    for (const r of this.rows) if (this.sameDay(r.at) && (r.outcome === 'ok' || r.outcome === 'fell-back')) out[r.role]++;
    return out;
  }

  /** One line for the budget view and `@jobs /models`. */
  line(): string {
    const t = this.today();
    return `By role today: ${MODEL_ROLES.map((r) => `${r} ${t[r]}`).join(', ')} (all count against the Copilot request budget)`;
  }
}
