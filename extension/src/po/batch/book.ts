// The batches themselves: one record per "Batch #n" (its project, the pasted source, the type asked once for all, what is shared by every ticket, how many
// model calls it made). The TICKETS of a batch are not here: each is a draft of the S2 store (po/create/store.ts) with a `batch` field, so there is one place
// a draft lives. Persisted over a memento, `vscode`-free.

import type { Memento } from '../../chats/switch.js';
import type { IssueType } from '../create/model.js';

export const BATCHES_KEY = 'jobs.po.batches.v1';
/** The longest source text kept (the pasted list; 25 lines of 400 characters). */
export const SOURCE_KEEP = 10_500;

export interface BatchShared {
  epic?: { key: string; summary?: string };
  labels: string[];
  components: string[];
}

export interface BatchRecord {
  /** "Batch #3". */
  id: string;
  project: string;
  /** What the list is ("QA report, sprint 14"); the person's words, or "Pasted list". */
  label: string;
  /** Who the list came from (a reporter, "K. Johnson"), when the person said; shown as "<label> from <who>" in the batch's header. */
  from?: string;
  source: string;
  lineCount: number;
  /** The type asked once for all (undefined = not answered yet). */
  issueType?: IssueType;
  shared: BatchShared;
  /** Model calls made so far (standardise), for the "will make N" statement and the budget. */
  modelCalls: number;
  standardised: boolean;
  state: 'open' | 'closed' | 'discarded';
  startedAt: number;
  updatedAt: number;
}

export class BatchBook {
  constructor(
    private readonly memento: Memento,
    private readonly now: () => number = Date.now,
  ) {}

  private read(): BatchRecord[] {
    const raw = this.memento.get<BatchRecord[]>(BATCHES_KEY);
    return Array.isArray(raw) ? raw : [];
  }

  private save(list: BatchRecord[]): void {
    void this.memento.update(BATCHES_KEY, list);
  }

  all(): BatchRecord[] {
    return this.read();
  }

  get(id: string): BatchRecord | undefined {
    return this.read().find((b) => b.id === id);
  }

  add(b: Omit<BatchRecord, 'updatedAt' | 'startedAt' | 'state' | 'modelCalls' | 'standardised' | 'shared'> & Partial<Pick<BatchRecord, 'shared'>>): BatchRecord {
    const t = this.now();
    const rec: BatchRecord = { shared: { labels: [], components: [] }, modelCalls: 0, standardised: false, state: 'open', startedAt: t, updatedAt: t, ...b, source: b.source.slice(0, SOURCE_KEEP) };
    this.save([...this.read(), rec]);
    return rec;
  }

  patch(id: string, p: Partial<Omit<BatchRecord, 'id'>>): BatchRecord | undefined {
    const list = this.read();
    const i = list.findIndex((b) => b.id === id);
    if (i < 0) return undefined;
    list[i] = { ...list[i]!, ...p, updatedAt: this.now() };
    this.save(list);
    return list[i];
  }

  /** The shared values of a batch (the store reads them when it makes a ticket's classification). */
  shared(id: string): BatchShared | undefined {
    const b = this.get(id);
    return b && b.state === 'open' ? b.shared : undefined;
  }
}
