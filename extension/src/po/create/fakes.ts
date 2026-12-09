// A rig for the Create tests: the S0 PO rig (a scripted gate, a recording writer) with the Create service over it: a draft store, the creation book,
// a scripted model and scripted project lists. Test-only; no `vscode`.

import { poRig, memento, type PoRig } from '../actions/fakes.js';
import { BatchBook } from '../batch/book.js';
import { BatchService } from '../batch/service.js';
import type { Memento } from '../../chats/switch.js';
import { PoActionRegistry } from '../actions/registry.js';
import type { PoActionPorts, ProjectLists } from '../actions/types.js';
import { CreationBook, DraftNumbers } from '../tracker/creations.js';
import { CombinedDrafts } from './drafts.js';
import type { AdhocWork, PoModelPort } from './propose.js';
import { TicketService, creationPatch } from './service.js';
import { TicketDraftStore } from './store.js';

export const LISTS: ProjectLists = {
  priorities: ['Highest', 'High', 'Medium', 'Low'],
  epics: [
    { key: 'SHOP-9', summary: 'Guest checkout' },
    { key: 'SHOP-5', summary: 'Order exports' },
  ],
  labels: ['basket', 'guest', 'checkout', 'ux'],
  components: ['Basket', 'Checkout', 'Pricing'],
  problems: [],
};

export interface CreateRig extends PoRig {
  store: TicketDraftStore;
  creations: CreationBook;
  service: TicketService;
  /** Prompts the model was asked, and what it answers next (a function of the prompt). */
  asked: string[];
  /** `wait`: 2.5.5, every answer waits for it (several calls in flight at once). */
  model: { answer: (prompt: string) => string | Error; secret: boolean; wait?: Promise<void> };
  lists: { value: ProjectLists };
  /** The batch book and service over the same store and numbering, and a read-only Jira stand-in that records every search. */
  mem: Memento;
  numbers: DraftNumbers;
  book: BatchBook;
  batches: BatchService;
  combined: CombinedDrafts;
  jira: { jqls: string[]; issues: Record<string, string>; hits: { key: string; summary: string }[]; failSearch: boolean };
  /** A registry over the Create ports (the S0 registry has none). */
  create: PoActionRegistry;
  ports: PoActionPorts;
  /** The ad-hoc work of the window (by id, with its name), and how often it was read. */
  adhoc: { items: Record<string, AdhocWork>; reads: number };
}

export function createRig(over: { mode?: 'dev' | 'po'; stopped?: boolean; noModel?: boolean } = {}): CreateRig {
  const rig = poRig(over);
  const mem = memento();
  const numbers = new DraftNumbers(mem);
  const creations = new CreationBook(mem, numbers, () => 3_000);
  const book = new BatchBook(mem, () => 3_000);
  const store: TicketDraftStore = new TicketDraftStore(mem, {
    now: () => 3_000,
    lifecycle: () => rig.lifecycle,
    onChange: (d) => {
      creations.update(d.id, creationPatch(d));
      batchesRef.current?.onTicketChange(d);
    },
    shared: (id) => book.shared(id),
  });
  const batchesRef: { current?: BatchService } = {};
  const asked: string[] = [];
  const model: { answer: (p: string) => string | Error; secret: boolean; wait?: Promise<void> } = { answer: (_p: string): string | Error => '{}', secret: false };
  const lists = { value: LISTS };
  const port: PoModelPort = {
    ask: async (prompt) => {
      asked.push(prompt);
      if (model.wait) await model.wait;
      const a = model.answer(prompt);
      if (a instanceof Error) throw a;
      return a;
    },
    hasSecret: async () => model.secret,
  };
  const adhoc = { items: {} as Record<string, AdhocWork>, reads: 0 };
  const service = new TicketService({
    store,
    creations,
    projects: () => ['SHOP', 'BILL'],
    lists: async () => lists.value,
    model: () => (over.noModel ? undefined : port),
    adhoc: {
      find: (hint) => {
        const [id, w] = Object.entries(adhoc.items).find(([k, v]) => k === hint || v.title?.toLowerCase() === hint.toLowerCase()) ?? [];
        return id ? { id, ...(w?.title ? { title: w.title } : {}) } : undefined;
      },
      context: async (id) => (adhoc.reads++, adhoc.items[id]),
    },
  });
  const jira = { jqls: [] as string[], issues: {} as Record<string, string>, hits: [] as { key: string; summary: string }[], failSearch: false };
  const batches = new BatchService({
    store,
    book,
    numbers,
    creations,
    projects: () => ['SHOP', 'BILL'],
    lists: async () => lists.value,
    model: () => (over.noModel ? undefined : port),
    jira: {
      search: async (q: { jql: string }) => {
        jira.jqls.push(q.jql);
        if (jira.failSearch) throw new Error('Jira did not answer');
        return { issues: jira.hits.map((h) => ({ key: h.key, fields: { summary: h.summary } })), total: jira.hits.length };
      },
      issue: async (key: string) => {
        jira.jqls.push(`GET ${key}`);
        if (!(key in jira.issues)) throw new Error('not found');
        return { key, fields: { summary: jira.issues[key] } };
      },
    } as never,
    decisions: { open: (d) => rig.state.openDecision(d), resolve: (id) => rig.state.resolveDecision(id) },
    now: () => 3_000,
  });
  batchesRef.current = batches;
  const drafts = new CombinedDrafts(store, rig.drafts);
  const ports: PoActionPorts = { ...rig.ports, tickets: service, batches, drafts };
  return { ...rig, combined: drafts, ports, store, creations, service, asked, model, lists, mem, numbers, book, batches, jira, adhoc, create: new PoActionRegistry(ports) };
}
