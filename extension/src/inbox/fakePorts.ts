// Deterministic fakes for the inbox, used by *.test.ts.

import type { Clock, InboxStatePort, PrDto, PrListPort, TicketRow, TicketSearchPort, TimerPort } from './types.js';

export class FakeClock implements Clock {
  constructor(public time = 1_000_000) {}
  now(): number {
    return this.time;
  }
}

/** A fake timer queue: `fire()` runs the armed callback as if its delay elapsed. */
export class FakeTimers implements TimerPort {
  readonly armed = new Map<number, { fn: () => void; ms: number }>();
  private next = 1;

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.next++;
    this.armed.set(id, { fn, ms });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.armed.delete(handle as number);
  }

  /** Runs and removes every armed callback (there is at most one). */
  fire(): void {
    for (const [id, entry] of [...this.armed]) {
      this.armed.delete(id);
      entry.fn();
    }
  }
}

export class MemoryState implements InboxStatePort {
  value: number | undefined;
  lastFetch(): number | undefined {
    return this.value;
  }
  setLastFetch(ms: number): void {
    this.value = ms;
  }
}

export class FakePrs implements PrListPort {
  readonly asked: string[] = [];
  constructor(private readonly result: PrDto[] | Error) {}
  async list(repo: string): Promise<PrDto[]> {
    this.asked.push(repo);
    if (this.result instanceof Error) throw this.result;
    return this.result;
  }
}

export class FakeTickets implements TicketSearchPort {
  assignedCalls = 0;
  createdCalls = 0;
  constructor(
    public connected: boolean,
    private readonly rows: { assigned: TicketRow[]; created: TicketRow[] } | Error = { assigned: [], created: [] },
  ) {}
  ready(): boolean {
    return this.connected;
  }
  async assigned(): Promise<TicketRow[]> {
    this.assignedCalls += 1;
    if (this.rows instanceof Error) throw this.rows;
    return this.rows.assigned;
  }
  async recentlyCreated(): Promise<TicketRow[]> {
    this.createdCalls += 1;
    if (this.rows instanceof Error) throw this.rows;
    return this.rows.created;
  }
}

/** A sidecar that records requests and answers from a table. */
export class ScriptedSidecar {
  readonly calls: { method: string; params: unknown }[] = [];
  constructor(private readonly answers: Record<string, unknown | ((params: unknown) => unknown)>) {}
  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params });
    const answer = this.answers[method];
    if (answer === undefined) throw new Error(`not scripted: ${method}`);
    const value = typeof answer === 'function' ? (answer as (p: unknown) => unknown)(params) : answer;
    if (value instanceof Error) throw value;
    return value as T;
  }
  methods(): string[] {
    return this.calls.map((c) => c.method);
  }
}
