//

import { promises as fsp } from 'node:fs';
import { dirname, join } from 'node:path';

const FILE = 'job-plans.json';
/** A job plan older than this is a finished job's: not read any more. */
export const JOB_PLAN_TTL_MS = 14 * 24 * 60 * 60_000;

type Stored = Record<string, { text: string; at: number }>;

const DECIDED = 'Decided on each comment after reading the code (where it differs from the plan above, this is what the change follows):';

export class JobPlans {
  constructor(
    private readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  private get file(): string {
    return join(this.dir, FILE);
  }

  private async all(): Promise<Stored> {
    try {
      const v = JSON.parse(await fsp.readFile(this.file, 'utf8')) as unknown;
      return v && typeof v === 'object' && !Array.isArray(v) ? (v as Stored) : {};
    } catch {
      return {};
    }
  }

  /** The approved plan replaces the ticket's earlier one; an empty plan (the person took the job over in the chat) clears it. */
  async set(key: string, text: string): Promise<void> {
    const all = await this.all();
    const k = key.toUpperCase();
    if (text.trim()) all[k] = { text: text.trim(), at: this.now() };
    else delete all[k];
    await fsp.mkdir(dirname(this.file), { recursive: true });
    await fsp.writeFile(this.file, `${JSON.stringify(all, null, 2)}\n`);
  }

  /** What was decided on each comment once the code was read, after the plan the person approved, when there is one. Said again, it replaces what it said. */
  async decided(key: string, text: string): Promise<void> {
    const before = ((await this.get(key)) ?? '').split(DECIDED)[0]!.trim();
    await this.set(key, `${before ? `${before}\n\n` : ''}${DECIDED}\n${text}`);
  }

  async get(key: string): Promise<string | undefined> {
    const hit = (await this.all())[key.toUpperCase()];
    return hit && typeof hit.text === 'string' && this.now() - hit.at < JOB_PLAN_TTL_MS ? hit.text : undefined;
  }
}
