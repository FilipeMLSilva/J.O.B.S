//

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

/** The tools that only read (or write J.O.B.S's own notes): never held by a lane. Every other tool naming a ticket takes its lane. */
export const LANE_FREE: ReadonlySet<string> = new Set([
  'jobs_secretScan', 'jobs_docsSearch', 'jobs_confluenceSearch', 'jobs_confluenceRead', 'jobs_jiraRead', 'jobs_awsWhoAmI', 'jobs_awsLogs', 'jobs_inbox',
  'jobs_archiveSearch', 'jobs_sessionContext', 'jobs_handoffContext', 'jobs_handoffNote', 'jobs_agentFacts', 'jobs_checkAgent', 'jobs_adhocStatus',
  'jobs_setupRead', 'jobs_configCatalog', 'jobs_itsmRead', 'jobs_poFocus', 'jobs_poPendingChanges', 'jobs_poOpenInJira', 'jobs_poOpenInChat', 'jobs_poOpenBoard',
  'jobs_noticeScan', 'jobs_storyCheck', 'jobs_flowRead', 'jobs_flowPropose',
  // An agent's question waits for the person's answer: it never holds the ticket's lane
  'jobs_ask',
]);

/** How long a write waits for the ticket's lane before it is told the ticket is busy (nothing done). */
export const LANE_WAIT_MS = 10 * 60_000;
/** How long a person's click waits for its turn. */
export const CLICK_WAIT_MS = 2 * 60_000;

/** The lane a tool call takes: its ticket (`ABC-12`) or ITSM record (`INC0012345`); undefined when it names none or only reads. */
export function laneOf(tool: string, input: Record<string, unknown>): string | undefined {
  if (LANE_FREE.has(tool)) return undefined;
  for (const k of ['ticketKey', 'key', 'ticket', 'issueKey', 'number']) {
    const v = input[k];
    const s = typeof v === 'string' ? v.trim() : '';
    if (/^[A-Za-z][A-Za-z0-9_]{1,19}-\d{1,9}$/.test(s) || /^[A-Za-z]{2,8}\d{5,12}$/.test(s)) return s.toUpperCase();
  }
  // a chat job with no ticket: its folder is the lane, so two chats never check or send one worktree at the same time
  if (tool === 'jobs_pushChatJob' && typeof input.worktree === 'string' && input.worktree.trim()) return input.worktree.trim().replace(/\\/g, '/').replace(/\/+$/, '').toUpperCase();
  return undefined;
}

/** The call's identity: the tool and its input (J.O.B.S's own added keys left out), so the same call made twice is recognised. */
export function callId(tool: string, input: Record<string, unknown>): string {
  const plain = Object.fromEntries(Object.entries(input).filter(([k]) => !k.startsWith('_') && typeof k === 'string').sort(([a], [b]) => a.localeCompare(b)));
  return `${tool}:${createHash('sha1').update(JSON.stringify(plain)).digest('hex').slice(0, 16)}`;
}

interface Job {
  id: string;
  tool: string;
  result?: Promise<string>;
  /** It gave its lane back (it only follows now). */
  yielded?: boolean;
}

const held = new AsyncLocalStorage<() => void>();

/** Gives the current call's lane back (the call goes on, holding nothing): a tool that from here on only follows a run. Outside a lane: nothing. */
export function yieldLane(): void {
  held.getStore()?.();
}

export class TicketLanes {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly jobs = new Map<string, Job[]>();
  private readonly onChange = new Set<() => void>();

  constructor(
    private readonly waitMs = LANE_WAIT_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** What each busy lane is doing: its running tool first, then the queued ones (for the cockpit and the trace). */
  busy(): { lane: string; tools: string[] }[] {
    return [...this.jobs].map(([lane, j]) => ({ lane, tools: j.filter((x) => !x.yielded).map((x) => x.tool) })).filter((b) => b.tools.length);
  }

  changed(l: () => void): () => void {
    this.onChange.add(l);
    return () => void this.onChange.delete(l);
  }

  /**
   * Runs `fn` in `lane`, after the calls before it. The same call (`id`) queued or running is joined. `cancelled` settling while it waits takes it out
   * of the queue (nothing run). Waiting longer than the lane's limit: nothing is run, and the answer says what the ticket is busy with.
   */
  run(lane: string, id: string, tool: string, fn: () => Promise<string>, opts: { cancelled?: Promise<void>; onQueued?: (behind: string) => void } = {}): Promise<string> {
    const list = this.jobs.get(lane) ?? [];
    const same = list.find((j) => j.id === id && j.result);
    if (same) return same.result!.then((r) => `${r}\n\n(The same call was already running for ${lane}: this is its answer; nothing was done twice.)`);
    const before = this.tails.get(lane) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    let released = false;
    const job: Job = { id, tool };
    const free = (): void => {
      if (released) return;
      released = true;
      job.yielded = true;
      release();
      this.emit();
    };
    this.tails.set(lane, before.then(() => mine));
    const ahead = list.filter((j) => !j.yielded).map((j) => j.tool);
    if (ahead.length) opts.onQueued?.(ahead[0]!);
    const started = this.now();
    const result = (async (): Promise<string> => {
      const WAIT = Symbol('wait');
      const CANCEL = Symbol('cancel');
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gotTurn = await Promise.race([
        before.then(() => true as const),
        new Promise<typeof WAIT>((r) => (timer = setTimeout(() => r(WAIT), this.waitMs))),
        ...(opts.cancelled ? [opts.cancelled.then(() => CANCEL)] : []),
      ]);
      clearTimeout(timer);
      if (gotTurn !== true) {
        // Out of the queue: the calls behind this one do not wait for it.
        void before.then(free);
        return gotTurn === CANCEL ? `Not run: the call was cancelled while ${lane} was busy with ${ahead.join(', ')}.` : `Not run: ${lane} is still busy with ${ahead.join(', ')} after ${Math.round(this.waitMs / 60_000)} min. Nothing was done; call it again once that has finished.`;
      }
      const waited = this.now() - started;
      try {
        const out = await held.run(free, fn);
        return waited >= 1000 && ahead.length ? `(Waited ${Math.round(waited / 1000)} s for ${ahead.join(', ')} on ${lane} first: one change at a time per ticket.)\n\n${out}` : out;
      } finally {
        free();
      }
    })();
    job.result = result;
    this.jobs.set(lane, [...list, job]);
    this.emit();
    void result.finally(() => {
      const left = (this.jobs.get(lane) ?? []).filter((j) => j !== job);
      if (left.length) this.jobs.set(lane, left);
      else this.jobs.delete(lane);
      this.emit();
    });
    return result;
  }

  /** A cockpit action on the ticket (a click): it takes its turn in the same lane as the tools, and is never dropped or joined. */
  async serial<T>(lane: string, tool: string, fn: () => Promise<T>, waitMs = CLICK_WAIT_MS): Promise<T> {
    const key = lane.toUpperCase();
    const before = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.tails.set(key, before.then(() => mine));
    const job: Job = { id: `${tool}:${this.now()}:${Math.random()}`, tool };
    this.jobs.set(key, [...(this.jobs.get(key) ?? []), job]);
    this.emit();
    const ahead = (this.jobs.get(key) ?? []).filter((j) => j !== job && !j.yielded).map((j) => j.tool);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const inTime = await Promise.race([before.then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), waitMs)))]);
    clearTimeout(timer);
    try {
      // a tool that never ends must not hold the person's click for good: nothing is done, and it is said
      if (!inTime) throw new Error(`${key} is still busy with ${ahead.join(', ') || 'another change'} after ${Math.max(1, Math.round(waitMs / 60_000))} min, so nothing was changed. Stop that in its chat, then try again.`);
      return await held.run(() => ((job.yielded = true), release(), this.emit()), fn);
    } finally {
      // given up: the calls behind this one still wait for what is ahead of it
      if (inTime) release();
      else void before.then(release);
      const left = (this.jobs.get(key) ?? []).filter((j) => j !== job);
      if (left.length) this.jobs.set(key, left);
      else this.jobs.delete(key);
      this.emit();
    }
  }

  private emit(): void {
    for (const l of this.onChange) l();
  }
}

let hub: TicketLanes | undefined;
/** The window's lanes (one per window: tools, cockpit buttons and dispatches share them). */
export function ticketLanes(): TicketLanes {
  return (hub ??= new TicketLanes());
}

/** A cancellation token's shape (VS Code's), without importing the editor. */
export interface CancelToken {
  isCancellationRequested: boolean;
  onCancellationRequested(l: () => void): { dispose(): void };
}

/** Settles when the token is cancelled. */
export function cancelledBy(token: CancelToken | undefined): Promise<void> | undefined {
  if (!token) return undefined;
  if (token.isCancellationRequested) return Promise.resolve();
  return new Promise<void>((r) => {
    const d = token.onCancellationRequested(() => (d.dispose(), r()));
  });
}

/** Runs a tool call in its ticket's lane (or straight away when it takes none). The one wrapper every tool registration uses. */
export function inLane(tool: string, input: Record<string, unknown>, token: CancelToken | undefined, fn: () => Promise<string>, trace: (line: string) => void = () => undefined): Promise<string> {
  const lane = laneOf(tool, input);
  if (!lane) return fn();
  const cancelled = cancelledBy(token);
  return ticketLanes().run(lane, callId(tool, input), tool, fn, { ...(cancelled ? { cancelled } : {}), onQueued: (behind) => trace(`[jobs-lanes] ${tool} on ${lane} waits for ${behind}`) });
}
