// The approved plan of a run, structured plus text, kept in run storage: `<storage>/runs/<KEY>/plan.json`. ONE store, many readers: the PR review of J.O.B.S
// work (`DeepReviewPorts.plan`), Self mode and the tests question (through the session), and the chat push. Only an APPROVED plan is saved. A missing, empty or damaged file
// is simply no plan. `vscode`-free.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StructuredPlan } from './planContract.js';

export interface StoredPlan {
  key: string;
  /** The approved plan text (with the person's notes, when they gave any). */
  text: string;
  /** The plan as data (items, criteria mapping, capabilities, risks), when the Planner produced it. A plan assembled without a model has none. */
  structured?: StructuredPlan;
  approvedAt: number;
}

export interface PlanStore {
  save(plan: StoredPlan): Promise<void>;
  read(key: string): Promise<StoredPlan | undefined>;
}

const folderOf = (key: string): string => key.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '_');

const valid = (v: unknown): v is StoredPlan => {
  const o = v as Partial<StoredPlan> | null;
  return !!o && typeof o === 'object' && typeof o.key === 'string' && typeof o.text === 'string' && o.text.trim() !== '' && typeof o.approvedAt === 'number';
};

export class FilePlanStore implements PlanStore {
  constructor(private readonly dir: string) {}

  private fileOf(key: string): string {
    return join(this.dir, 'runs', folderOf(key), 'plan.json');
  }

  async save(plan: StoredPlan): Promise<void> {
    const file = this.fileOf(plan.key);
    await mkdir(join(this.dir, 'runs', folderOf(plan.key)), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(plan, null, 1), 'utf8');
    await rename(tmp, file);
  }

  async read(key: string): Promise<StoredPlan | undefined> {
    try {
      const v: unknown = JSON.parse(await readFile(this.fileOf(key), 'utf8'));
      return valid(v) ? v : undefined;
    } catch {
      return undefined;
    }
  }
}

/** In memory (tests, a host with no run storage). */
export class MemoryPlanStore implements PlanStore {
  private readonly plans = new Map<string, StoredPlan>();
  async save(plan: StoredPlan): Promise<void> {
    this.plans.set(folderOf(plan.key), plan);
  }
  async read(key: string): Promise<StoredPlan | undefined> {
    return this.plans.get(folderOf(key));
  }
}

/** The plan a PR review of `key` is given: only for a pull request that is the person's own or one J.O.B.S delivered. A foreign pull request, a keyless one (`PR-n`) and a ticket with no approved plan get none. */
export async function planForReview(store: PlanStore | undefined, key: string, ownership: 'own' | 'jobs' | 'foreign'): Promise<string | undefined> {
  if (!store || ownership === 'foreign' || /^PR-\d+$/i.test(key.trim())) return undefined;
  return (await store.read(key).catch(() => undefined))?.text;
}
