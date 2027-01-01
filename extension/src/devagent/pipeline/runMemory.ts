//
// One small JSON file per ticket in J.O.B.S's storage folder (`run-memory/<KEY>.json`). Best effort: a missing or unreadable file is "nothing
// remembered", never an error.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { StructuredPlan } from './planContract.js';
import type { SelfReviewFinding } from './selfReview.js';

export interface RunMemo {
  /** The ticket's title and description as the memo was made (a hash): a changed ticket starts fresh. */
  ticket: string;
  /** The ticket as last read, for a run that cannot reach Jira. */
  text?: { title: string; description: string; type?: string };
  /** false: Development started on this plan and has not finished, so what the worktree holds is half written. Absent: an older memory. */
  developed?: boolean;
  research?: string;
  plan?: string;
  planAt?: number;
  /** The plan as data (items, criteria mapping, capabilities, risks), when the Planner made one: kept with the text, so a plan asked again or approved later keeps it. */
  planStructured?: StructuredPlan;
  /** The person approved this plan (or autonomy did). */
  planApproved?: boolean;
  /** The plan is a follow-up on work delivered earlier (a run after the delivery, or the cockpit's Address comments plan). */
  followUp?: boolean;
  /** The approved plan(s) of the work delivered earlier: background for the follow-up, never the contract itself. */
  deliveredPlan?: string;
  deliveredAt?: number;
  /** The last finished Self-Review of this ticket's change, so a resume does not review the same change again and a changed one keeps its history. */
  review?: RememberedReview;
  /** The criteria proposed for a ticket that has none, until the person answers the plan: a resume shows the ones the plan was written against. */
  proposed?: string[];
  /** The criteria checker's last answer, only when every criterion was met: a resume that would ask the very same thing does not ask again. */
  checked?: RememberedCheck;
}

export interface RememberedCheck {
  /** What the checker was asked (`checkKey`). */
  key: string;
  at: number;
  verdicts: { acc: string; met: boolean; reason: string }[];
}

export interface RememberedReview {
  /** The plan and the ticket it was reviewed against (`reviewBasis`). */
  basis: string;
  /** The basis and the exact diff (`reviewKey`). */
  key: string;
  at: number;
  /** The blocking findings left open for the person; none: it passed. */
  open?: string;
  /** The person accepted the open findings as they are (Self-Review's question): a resume does not ask again for the same change. */
  accepted?: boolean;
  /** The blocking findings of each round, oldest first (the loop's no-progress memory). */
  history?: SelfReviewFinding[][];
  /** The diff the last round read (a later round blocks only on what changed since). */
  prevDiff?: string;
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex');
export const reviewBasis = (plan: string, ticket: string): string => sha(`${plan}\0${ticket}`);
export const reviewKey = (basis: string, diff: string): string => sha(`${basis}\0${diff}`);

/** The question the criteria checker answers: the ticket, the criteria, the change itself and what its tests proved. When a suite ran is not part of it. */
export function checkKey(q: { task: string; acceptance: readonly string[]; diffs: readonly string[]; tests: string; files?: readonly { path: string; content: string }[] }): string {
  const tests = q.tests.replace(/ at \d\d:\d\d\b/g, '').replace(/; run record [^)\s]+/g, '');
  return sha(JSON.stringify([q.task, q.acceptance, q.diffs.map((d) => d.trim()).filter(Boolean), tests, q.files ?? null]));
}

/** The longest delivered background kept (the newest part wins). */
const DELIVERED_CHARS = 30_000;

/**
 * A run was delivered: forget its research and plan (the next run researches and plans afresh) and keep its approved plan as the delivered
 * background. A follow-up delivered on top adds its plan after the earlier one. Nothing approved and nothing delivered before: forgotten entirely.
 */
export async function retainDelivered(memory: RunMemory, key: string, now: number = Date.now()): Promise<void> {
  const memo = await memory.read(key).catch(() => undefined);
  const plan = memo?.planApproved && memo.plan?.trim() ? memo.plan.trim() : undefined;
  const before = memo?.deliveredPlan?.trim();
  if (!memo || (!plan && !before)) return memory.clear(key);
  let delivered = plan ? (before ? `${before}\n\n## Follow-up delivered later\n${plan}` : plan) : before!;
  if (delivered.length > DELIVERED_CHARS) delivered = `[earlier part shortened]\n${delivered.slice(-DELIVERED_CHARS)}`;
  await memory.write(key, { ticket: memo.ticket, deliveredPlan: delivered, deliveredAt: plan ? now : memo.deliveredAt ?? now });
}

/** A follow-up plan approved outside a run (the cockpit's Address comments): the ticket's contract from now on, the delivered work kept. */
export async function recordFollowUpPlan(memory: RunMemory, key: string, plan: string, now: number = Date.now()): Promise<void> {
  const memo = await memory.read(key).catch(() => undefined);
  const next: RunMemo = { ...(memo ?? { ticket: '' }), plan, planAt: now, planApproved: true, followUp: true };
  delete next.developed;
  await memory.write(key, next);
}

export interface RunMemory {
  read(key: string): Promise<RunMemo | undefined>;
  write(key: string, memo: RunMemo): Promise<void>;
  clear(key: string): Promise<void>;
}

/** The hash a memo is matched by. */
export function ticketHash(t: { title: string; description: string }): string {
  return createHash('sha256').update(`${t.title}\n${t.description}`).digest('hex').slice(0, 16);
}

export class FileRunMemory implements RunMemory {
  constructor(private readonly storagePath: string) {}

  private file(key: string): string {
    return join(this.storagePath, 'run-memory', `${key.toUpperCase().replace(/[^A-Z0-9_-]/g, '_')}.json`);
  }

  async read(key: string): Promise<RunMemo | undefined> {
    try {
      const v = JSON.parse(await readFile(this.file(key), 'utf8')) as unknown;
      return v && typeof v === 'object' && typeof (v as RunMemo).ticket === 'string' ? (v as RunMemo) : undefined;
    } catch {
      return undefined;
    }
  }

  async write(key: string, memo: RunMemo): Promise<void> {
    try {
      await mkdir(join(this.storagePath, 'run-memory'), { recursive: true });
      await writeFile(this.file(key), JSON.stringify(memo), 'utf8');
    } catch {
      // Losing the memo only means the next run researches and plans again.
    }
  }

  async clear(key: string): Promise<void> {
    await rm(this.file(key), { force: true }).catch(() => undefined);
  }
}

export class MemoryRunMemory implements RunMemory {
  readonly memos = new Map<string, RunMemo>();
  async read(key: string): Promise<RunMemo | undefined> {
    const m = this.memos.get(key.toUpperCase());
    return m ? { ...m } : undefined;
  }
  async write(key: string, memo: RunMemo): Promise<void> {
    this.memos.set(key.toUpperCase(), { ...memo });
  }
  async clear(key: string): Promise<void> {
    this.memos.delete(key.toUpperCase());
  }
}
