// / S3: the registry's draft port over the drafts of the ONE store: a single Create-template "Ticket #n" and the tickets of a batch (also drafts of this store,
// with a `batch` field). The pre-2.3.0 `DraftBook` (S0) stays only as an optional second source for the tests that predate the store. `vscode`-free.

import type { BatchDraft, PoDraftPort } from '../actions/types.js';
import type { DraftBook } from '../tracker/drafts.js';
import type { TicketDraftStore } from './store.js';

export class CombinedDrafts implements PoDraftPort {
  constructor(
    private readonly tickets: Pick<TicketDraftStore, 'get' | 'asBatchDraft' | 'claim' | 'markCreated' | 'markRefused' | 'itemsOf' | 'all'>,
    private readonly book?: Pick<DraftBook, 'items' | 'draft' | 'claim' | 'markCreated' | 'markRefused' | 'all'>,
  ) {}

  items(batchId: string): BatchDraft[] {
    const mine = this.tickets
      .itemsOf(batchId)
      .map((t) => this.tickets.asBatchDraft(t.id))
      .filter((d): d is BatchDraft => !!d);
    return mine.length ? mine : (this.book?.items(batchId) ?? []);
  }

  /** The tickets that are lines of a batch, for the tracker's batch rows (a single draft's row is rebuilt from its creation record). */
  all(): BatchDraft[] {
    const batch = this.tickets
      .all()
      .filter((t) => t.batch)
      .map((t) => this.tickets.asBatchDraft(t.id))
      .filter((d): d is BatchDraft => !!d);
    return [...batch, ...(this.book?.all() ?? [])];
  }

  draft(id: string): BatchDraft | undefined {
    return this.tickets.asBatchDraft(id) ?? this.book?.draft(id);
  }

  claim(id: string): boolean {
    if (this.tickets.get(id)) return this.tickets.claim(id);
    return this.book?.claim(id) ?? false;
  }

  markCreated(id: string, ticketKey: string): void {
    if (this.tickets.get(id)) this.tickets.markCreated(id, ticketKey);
    else this.book?.markCreated(id, ticketKey);
  }

  markRefused(id: string, reason: string): void {
    if (this.tickets.get(id)) this.tickets.markRefused(id, reason);
    else this.book?.markRefused(id, reason);
  }
}
