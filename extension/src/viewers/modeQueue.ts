// The mode-lock queue, shared by the PO hand-off (h16) and the backlog refine (h17). Switching to PO mode is refused by
// `mode/set` while a decision is pending or, in this sidecar, while a task runs. Both callers QUEUE instead of failing:
// they say what they are waiting for, ask and write nothing meanwhile, and continue by themselves once the lock is free. The
// wait is bounded. Dev work is never interrupted; this only ever waits for it. `vscode`-free.

export interface QueueSidecar {
  request<T = unknown>(method: string, params: unknown): Promise<T>;
}

/** One waiting decision, as `decision/list` returns it; `id: 'a running task'` stands for a pipeline that is still running. */
export interface PendingDecision {
  id: string;
  ticketId?: string;
  payload?: { question?: string };
}

/** How long a queued caller waits for the lock, and how often it looks. */
export const QUEUE_POLL_MS = 2000;
export const QUEUE_MAX_WAIT_MS = 15 * 60_000;

const RUNNING_TASK: PendingDecision = { id: 'a running task', payload: { question: 'the running pipeline to finish' } };

/** "waiting for: <the pending decision>, answer it and this continues." */
export function queuedMessage(pending: readonly PendingDecision[]): string {
  const first = pending[0]!;
  const what = [first.ticketId, first.payload?.question].filter(Boolean).join(': ') || first.id;
  const more = pending.length > 1 ? ` (and ${pending.length - 1} more)` : '';
  return `waiting for: ${what}${more}, answer it and this continues.`;
}

export interface ModeQueueDeps {
  sidecar: QueueSidecar;
  storagePath: string;
  trace: (line: string) => void;
  /** The trace prefix, for example `po-handoff-create`. */
  label: string;
  /** What the editor and the terminal say when the wait starts: `${who} is waiting for: ...`. */
  who: string;
  /** Also wait while a task runs in this sidecar (the backlog refine does; the hand-off waits for decisions only). */
  waitForTasks?: boolean;
  now?: () => number;
  onQueued?: (message: string) => void;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  maxWaitMs?: number;
}

interface ModeState {
  pendingCount?: number;
  tasksRunning?: number;
}

export class ModeQueue {
  constructor(private readonly deps: ModeQueueDeps) {}

  /** How many decisions and tasks `mode/set` would count. `mode/get` reads the store fresh from disk; `decision/list` only says WHAT is pending. */
  private async counts(): Promise<{ pending: number; tasks: number }> {
    const { sidecar, storagePath } = this.deps;
    try {
      let got: ModeState;
      try {
        got = await sidecar.request<ModeState>('mode/get', {});
      } catch {
        got = await sidecar.request<ModeState>('mode/init', { storagePath });
      }
      return { pending: got.pendingCount ?? 0, tasks: this.deps.waitForTasks ? (got.tasksRunning ?? 0) : 0 };
    } catch {
      return { pending: 0, tasks: 0 }; // unreadable: `mode/set` still enforces the lock and says so
    }
  }

  private async blockers(): Promise<PendingDecision[]> {
    const { pending, tasks } = await this.counts();
    const out: PendingDecision[] = [];
    if (pending > 0) {
      try {
        const listed = (await this.deps.sidecar.request<{ pending?: PendingDecision[] }>('decision/list', {})).pending ?? [];
        out.push(...(listed.length > 0 ? listed : [{ id: 'a pending decision' }]));
      } catch {
        out.push({ id: 'a pending decision' });
      }
    }
    if (tasks > 0) out.push(RUNNING_TASK);
    return out;
  }

  /** Waits (bounded) until nothing is pending or running. Returns what still blocked when it gave up, or [] when it may go on. */
  async wait(): Promise<PendingDecision[]> {
    const first = await this.blockers();
    if (first.length === 0) return [];
    const message = queuedMessage(first);
    this.deps.trace(`[jobs-viewers] ${this.deps.label}: queued - ${message}`);
    this.deps.onQueued?.(`${this.deps.who} is ${message}`);
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const pollMs = this.deps.pollMs ?? QUEUE_POLL_MS;
    const now = this.deps.now ?? Date.now;
    const deadline = now() + (this.deps.maxWaitMs ?? QUEUE_MAX_WAIT_MS);
    let left = first;
    while (left.length > 0 && now() < deadline) {
      await sleep(pollMs);
      const { pending, tasks } = await this.counts();
      left = pending === 0 && tasks === 0 ? [] : left;
    }
    if (left.length === 0) this.deps.trace(`[jobs-viewers] ${this.deps.label}: the pending decision was answered, continuing`);
    return left;
  }
}
