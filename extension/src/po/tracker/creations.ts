// Draft numbers and the creation book.
//   "Ticket #7" and "Batch #3" name what is being created before Jira has a key. Sequential and never reused: a counter in
//   a memento that only goes up (the same rule as "Ad-Hoc #n", chats/adhocNames.ts), with a process floor so a write that has not landed yet
//   cannot hand the same number out twice. `vscode`-free; the memento is a port.

import type { Memento } from '../../chats/switch.js';
import type { CreationItemKind, CreationRecord, CreationStatus } from './types.js';

export const TICKET_COUNTER_KEY = 'jobs.po.draft.ticket.counter.v1';
export const BATCH_COUNTER_KEY = 'jobs.po.draft.batch.counter.v1';
export const CREATIONS_KEY = 'jobs.po.creations.v1';

export const ticketNumber = (n: number): string => `Ticket #${n}`;
export const batchNumber = (n: number): string => `Batch #${n}`;
/** A draft number. It has a space and a `#`, so it can never be taken for a Jira key (`SHOP-41`); `hasJiraKey` rests on that. */
export const DRAFT_NUMBER_RE = /^(Ticket|Batch) #\d+$/;
/** The canonical draft number for a typed one ("ticket #7", " Batch  #3 "), or undefined when it is not one. */
export function normaliseDraftNumber(text: string): string | undefined {
  const m = /^(ticket|batch)\s*#\s*(\d+)$/i.exec(text.trim());
  return m ? `${m[1]!.toLowerCase() === 'batch' ? 'Batch' : 'Ticket'} #${Number(m[2])}` : undefined;
}
/** The name of the chat while the ticket does not exist: "Creating - Ticket #7" (a batch: "Creating - Batch #3 (5)"). */
export const creatingTitle = (number: string, count?: number): string => `Creating - ${number}${count !== undefined ? ` (${count})` : ''}`;
/** The label every ticket of a batch carries in Jira ("Batch #3" has a space and a `#`, which a Jira label cannot hold): `batch-3`. */
export const batchLabelOf = (batchId: string): string => `batch-${/(\d+)/.exec(batchId)?.[1] ?? '0'}`;
/** The name once Jira gave it a key. */
export const createdTitle = (key: string): string => `PO - ${key}`;

export class DraftNumbers {
  private floor: Record<CreationItemKind, number> = { ticket: 0, batch: 0 };

  constructor(private readonly memento: Memento) {}

  private key(kind: CreationItemKind): string {
    return kind === 'ticket' ? TICKET_COUNTER_KEY : BATCH_COUNTER_KEY;
  }

  private counter(kind: CreationItemKind): number {
    const raw = this.memento.get<number>(this.key(kind));
    return Math.max(this.floor[kind], typeof raw === 'number' && Number.isInteger(raw) && raw > 0 ? raw : 0);
  }

  /** The next number, taken for good. Tickets are ONE sequence (also the tickets inside a batch); batches have their own. */
  next(kind: CreationItemKind): string {
    const n = this.counter(kind) + 1;
    this.floor[kind] = n;
    void this.memento.update(this.key(kind), n);
    return kind === 'ticket' ? ticketNumber(n) : batchNumber(n);
  }
}

/** The creations in flight and just finished, persisted. Numbers come from `DraftNumbers`. */
export class CreationBook {
  constructor(
    private readonly memento: Memento,
    private readonly numbers: DraftNumbers,
    private readonly now: () => number = Date.now,
  ) {}

  private read(): CreationRecord[] {
    const raw = this.memento.get<CreationRecord[]>(CREATIONS_KEY);
    return Array.isArray(raw) ? raw : [];
  }

  private save(list: CreationRecord[]): void {
    void this.memento.update(CREATIONS_KEY, list);
  }

  list(): CreationRecord[] {
    return this.read();
  }

  /** Starts a creation and gives it its number. */
  start(kind: CreationItemKind, title: string, project: string, count?: number): CreationRecord {
    const t = this.now();
    const rec: CreationRecord = { number: this.numbers.next(kind), kind, title, project, status: 'chat', ...(count !== undefined ? { count } : {}), startedAt: t, updatedAt: t };
    this.save([...this.read(), rec]);
    return rec;
  }

  update(number: string, patch: Partial<Pick<CreationRecord, 'title' | 'status' | 'gapsOpen' | 'refusedReason' | 'createdKey' | 'count'>>): CreationRecord | undefined {
    const list = this.read();
    const i = list.findIndex((r) => r.number === number);
    if (i < 0) return undefined;
    const next = { ...list[i]!, ...patch, updatedAt: this.now() } as CreationRecord;
    if (patch.gapsOpen !== undefined) next.gapsTotal = Math.max(list[i]!.gapsTotal ?? 0, patch.gapsOpen);
    list[i] = next;
    this.save(list);
    return next;
  }

  setStatus(number: string, status: CreationStatus): CreationRecord | undefined {
    return this.update(number, { status });
  }

  /** Keys of the tickets created through J.O.B.S (always in the PO's scope). */
  createdKeys(): string[] {
    return this.read().flatMap((r) => (r.createdKey ? [r.createdKey] : []));
  }

  /** Finished creations older than `days` are forgotten; the COUNTERS are never touched, so a number is not reused. */
  prune(days = 30): void {
    const cutoff = this.now() - days * 86_400_000;
    this.save(this.read().filter((r) => !['created', 'abandoned'].includes(r.status) || r.updatedAt >= cutoff));
  }
}
