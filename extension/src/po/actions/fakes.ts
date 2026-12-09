// Fakes for the PO action tests: a scripted gate, a recording writer, a change table, a recording view, an event list. Test-only; no `vscode`.

import { PendingHub } from '../pending/hub.js';
import type { Memento } from '../../chats/switch.js';
import type { ExecMode } from '../../wizard/types.js';
import { PoActionRegistry } from './registry.js';
import { createdTitle, creatingTitle, DRAFT_NUMBER_RE } from '../tracker/creations.js';
import { DraftBook } from '../tracker/drafts.js';
import { PoLocalState } from './state.js';
import type { PoActionPorts, PoChange, PoConsent, PoEvent, PoLifecycleConfig, PoWriteOp, PoWriteOutcome } from './types.js';

export function memento(initial: Record<string, unknown> = {}): Memento & { data: Record<string, unknown> } {
  const data = { ...initial };
  return { data, get: <T>(k: string) => data[k] as T | undefined, update: (k, v) => void (data[k] = v) };
}

export interface PoRig {
  /** Pending changes and the set search's answers. */
  pending: PendingHub;
  setIssues: { key: string; fields: Record<string, unknown> }[];
  registry: PoActionRegistry;
  ports: PoActionPorts;
  state: PoLocalState;
  drafts: DraftBook;
  gate: { mode: ExecMode; stopped: boolean };
  writes: { op: PoWriteOp; consent: PoConsent }[];
  /** What the writer answers next (default: written). */
  writerAnswer: { next: PoWriteOutcome | undefined };
  changes: Map<string, PoChange>;
  views: string[];
  events: PoEvent[];
  traces: string[];
  lifecycle: PoLifecycleConfig;
}

export const DEFAULT_LIFECYCLE: PoLifecycleConfig = { mode: 'labels', refineByDevs: 'refine-by-devs', poCheck: 'po-check', backlogReady: 'backlog-ready' };

export function poRig(over: { mode?: ExecMode; stopped?: boolean } = {}): PoRig {
  const gate = { mode: over.mode ?? 'po', stopped: over.stopped ?? false };
  const writes: PoRig['writes'] = [];
  const writerAnswer: PoRig['writerAnswer'] = { next: undefined };
  const changes = new Map<string, PoChange>();
  const views: string[] = [];
  const events: PoEvent[] = [];
  const traces: string[] = [];
  const lifecycle = { ...DEFAULT_LIFECYCLE };
  const state = new PoLocalState(memento(), () => 1_000);
  const drafts = new DraftBook(memento(), () => 1_000);
  let created = 0;
  const ports: PoActionPorts = {
    gate: { mode: async () => gate.mode, stopped: async () => gate.stopped },
    drafts,
    writer: {
      apply: async (op, consent) => {
        writes.push({ op, consent });
        const answer = writerAnswer.next ?? (op.kind === 'updateTicket' ? { kind: 'written' as const, summary: 'ok', createdKey: op.key } : op.kind === 'createTicket' || op.kind === 'createEpic' ? { kind: 'written' as const, summary: 'ok', createdKey: `SHOP-${100 + ++created}` } : { kind: 'written' as const, summary: 'ok' });
        writerAnswer.next = undefined;
        return answer;
      },
    },
    state,
    changes: { get: async (key, id) => changes.get(`${key}|${id}`) },
    view: {
      focus: async (key) => void views.push(`focus ${key}`),
      openInJira: async (key) => (views.push(`jira ${key}`), `https://jira.example.test/browse/${key}`),
      openInChat: async (key) => (views.push(`chat ${key}`), (DRAFT_NUMBER_RE.test(key) ? creatingTitle(key) : createdTitle(key))),
      openBoard: async (project) => (views.push(`board ${project ?? ''}`), `The Board of ${project ?? 'the first project'} is open.`),
    },
    events: { emit: (e) => void events.push(e) },
    lifecycle: () => lifecycle,
    now: () => 2_000,
    trace: (l) => void traces.push(l),
  };
  const registry = new PoActionRegistry(ports);
  // Pending changes over this rig's registry; the set search answers from `setIssues` (writes nothing)
  const setIssues: { key: string; fields: Record<string, unknown> }[] = [];
  const pending = new PendingHub({ registry: () => registry, search: async (q) => ({ total: setIssues.length, issues: setIssues.slice(q.startAt, q.startAt + q.maxResults) }), projects: () => ['SHOP'], lifecycle: () => lifecycle, now: () => 2_000, sleep: async () => undefined });
  ports.pending = pending;
  return { registry, ports, state, drafts, gate, writes, writerAnswer, changes, views, events, traces, lifecycle, pending, setIssues };
}
