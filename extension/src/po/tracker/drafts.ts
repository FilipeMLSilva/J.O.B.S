// The drafts that are not in Jira yet: a "Ticket #7" on its own, or the items of a "Batch #3". Persisted over a memento, `vscode`-free.
//   - a batch holds at most 25 items (BATCH_CAP);
//   - `claim` takes a draft for ONE write and refuses a draft that is created or being created, which is what makes a second run, or a double
//     click, create nothing twice; `markCreated` / `markRefused` release it;
//   - a batch is open while any of its drafts is ready, waiting on a question, or refused; it closes when each is created, dropped or merged.

import type { Memento } from '../../chats/switch.js';
import { draftIsOpen, type BatchDraft, type DraftStatus, type PoDraftPort } from '../actions/types.js';

export const DRAFTS_KEY = 'jobs.po.drafts.v1';
export const BATCH_CAP = 25;

export class DraftBook implements PoDraftPort {
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly memento: Memento,
    private readonly now: () => number = Date.now,
  ) {}

  private read(): BatchDraft[] {
    const raw = this.memento.get<BatchDraft[]>(DRAFTS_KEY);
    return Array.isArray(raw) ? raw : [];
  }

  private write(list: BatchDraft[]): void {
    void this.memento.update(DRAFTS_KEY, list);
  }

  /** Adds a draft; refuses an id that exists and a 26th item in a batch. */
  add(d: Omit<BatchDraft, 'updatedAt' | 'status'> & { status?: DraftStatus }): BatchDraft {
    const list = this.read();
    if (list.some((x) => x.id === d.id)) throw new Error(`the draft ${d.id} already exists`);
    if (d.batchId && list.filter((x) => x.batchId === d.batchId).length >= BATCH_CAP) throw new Error(`a batch holds at most ${BATCH_CAP} tickets`);
    const rec: BatchDraft = { status: 'ready', ...d, updatedAt: this.now() };
    this.write([...list, rec]);
    return rec;
  }

  all(): BatchDraft[] {
    return this.read();
  }

  items(batchId: string): BatchDraft[] {
    return this.read().filter((d) => d.batchId === batchId);
  }

  draft(id: string): BatchDraft | undefined {
    return this.read().find((d) => d.id === id);
  }

  private patch(id: string, p: Partial<BatchDraft>): void {
    this.write(this.read().map((d) => (d.id === id ? { ...d, ...p, updatedAt: this.now() } : d)));
  }

  claim(id: string): boolean {
    const d = this.draft(id);
    if (!d || d.status === 'created' || this.inFlight.has(id)) return false;
    this.inFlight.add(id);
    return true;
  }

  markCreated(id: string, ticketKey: string): void {
    this.patch(id, { status: 'created', createdKey: ticketKey });
    this.inFlight.delete(id);
  }

  markRefused(id: string, reason: string): void {
    this.patch(id, { status: 'refused', refusedReason: reason });
    this.inFlight.delete(id);
  }

  /** The person dropped it, merged it into another, or answered its last question (`gap` -> `ready`). */
  setStatus(id: string, status: Exclude<DraftStatus, 'created'>): void {
    this.patch(id, { status });
  }

  /** True while the batch has a draft that still needs the person. */
  isOpen(batchId: string): boolean {
    return this.items(batchId).some(draftIsOpen);
  }
}
