// The tracker, assembled. Pure: the sources hand in lists, this sorts and groups them into Needs you / Running / Watching.
//   Needs you  the Jira source (Pending, blocked, developer question, changed, comments, flag, stale), the open PO decisions (Dev's decision type
//              with the PO kinds), and the creations that wait on the PO or were refused by Jira
//   Running    creations ("Ticket #7" / "Batch #3", in chat or panel), agents researching or drafting (from the work ledger), ad-hoc PO work
//   Watching   the backlog tickets of the configured boards, minus whatever is already in Needs you or Running
// A ticket is in ONE group, and ONE row: Needs you wins over Running, Running over Watching. An item moves Watching -> Needs you when it gains a
// decision and back when it is resolved, because the groups are recomputed from the sources on every read.

import type { WorkRecord } from '../../cockpit/ledger.js';
import type { DecisionInput } from '../../queue/states.js';
import { draftIsOpen, type BatchDraft } from '../actions/types.js';
import { decisionItem } from './decisions.js';
import { pillOf } from './jira.js';
import { pillOfKind } from './pill.js';
import type { AgentRunRecord, CreationRecord, TrackerIssue, TrackerItem, TrackerTone, TrackerView } from './types.js';

export const compareNeedsYou = (a: TrackerItem, b: TrackerItem): number => a.priority - b.priority || a.since - b.since || a.key.localeCompare(b.key);
export const compareRecent = (a: TrackerItem, b: TrackerItem): number => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);
/** Watching: priority first, then the most recently updated. */
export const compareWatching = (a: TrackerItem, b: TrackerItem): number => a.priority - b.priority || b.updatedAt - a.updatedAt || a.key.localeCompare(b.key);

/**
 * Ledger agents that work for the PO: a refine agent is researching before it answers, a write agent is drafting; `isPoAdhoc` names the ad-hoc
 * work that is the PO's (the ledger has no such mark yet, so with no predicate none is). Other kinds are Dev's.
 */
export function agentRunsFromLedger(records: readonly WorkRecord[], inScope: (key: string) => boolean = () => true, isPoAdhoc: (r: WorkRecord) => boolean = () => false): AgentRunRecord[] {
  return records.flatMap((r): AgentRunRecord[] => {
    const asking = r.asks?.length ? { asking: r.asks[0]!.text } : {};
    if (r.kind === 'adhoc' && isPoAdhoc(r)) return [{ id: r.id, key: r.title, role: 'adhoc', title: r.title, status: r.status, startedAt: r.startedAt, updatedAt: r.updatedAt, ...asking }];
    if (r.kind !== 'agent' || !r.key || !inScope(r.key)) return [];
    const role = r.agent === 'refine' ? 'researching' : r.agent === 'write' ? 'drafting' : undefined;
    if (!role) return [];
    // A finished agent that asked the person afterwards still waits on them
    if (!asking.asking && r.status === 'done') return [];
    return [{ id: r.id, key: r.key, role, title: r.title, status: r.status, startedAt: r.startedAt, updatedAt: r.updatedAt, ...asking }];
  });
}

const RUNNING_DETAIL = { researching: 'Reading before it answers', drafting: 'Writing a draft', adhoc: 'Ad-hoc PO work' } as const;

/**
 */
export function askingItems(runs: readonly AgentRunRecord[]): TrackerItem[] {
  return runs
    .filter((r) => r.asking && r.status !== 'failed')
    .map((r) => ({
      id: `needs-you:${r.key}`,
      group: 'needs-you' as const,
      kind: 'needs-input' as const,
      key: r.key,
      project: r.key.replace(/-[^-]*$/, ''),
      title: r.title,
      ...pillOfKind('needs-input'),
      detail: r.asking!,
      priority: 2,
      since: r.updatedAt,
      updatedAt: r.updatedAt,
    }));
}

/** Running (or waiting) PO agents as Running rows. */
export function agentItems(runs: readonly AgentRunRecord[]): TrackerItem[] {
  return runs
    .filter((r) => !r.asking && (r.status === 'running' || r.status === 'waiting'))
    .map((r) => ({
      id: `running:${r.key}`,
      group: 'running' as const,
      kind: r.role,
      key: r.key,
      project: r.key.replace(/-[^-]*$/, ''),
      title: r.title,
      ...pillOfKind(r.role),
      detail: RUNNING_DETAIL[r.role],
      priority: 2,
      since: r.startedAt,
      updatedAt: r.updatedAt,
    }));
}

/** Creations: the ones waiting on the person or refused are Needs you; the rest are Running. Created and abandoned ones are gone. */
export function creationItems(records: readonly CreationRecord[], drafts: readonly BatchDraft[] = []): { needsYou: TrackerItem[]; running: TrackerItem[] } {
  const needsYou: TrackerItem[] = [];
  const running: TrackerItem[] = [];
  for (const r of records) {
    if (r.status === 'created' || r.status === 'abandoned') continue;
    const mine = drafts.filter((d) => d.batchId === r.number);
    if (r.kind === 'batch' && mine.length > 0 && !mine.some(draftIsOpen)) continue; // the batch closes when every item is created, dropped or merged
    if (r.kind === 'ticket' && drafts.some((d) => d.id === r.number && d.status === 'created')) continue;
    const base = { key: r.number, project: r.project, title: r.title, priority: 0.5, since: r.updatedAt, updatedAt: r.updatedAt };
    if (r.status === 'refused') {
      const { pill, tone } = pillOf('refused-create');
      needsYou.push({ ...base, id: `needs-you:${r.number}`, group: 'needs-you', kind: 'refused-create', pill, tone, detail: r.refusedReason ? `Jira refused it: ${r.refusedReason}` : 'Jira refused it' });
    } else if (r.status === 'gaps' && (r.gapsOpen ?? 0) > 0) {
      const { pill, tone } = pillOf('gap');
      needsYou.push({ ...base, id: `needs-you:${r.number}`, group: 'needs-you', kind: 'gap', pill, tone, detail: r.kind === 'ticket' && (r.gapsTotal ?? 0) >= 2 && (r.gapsTotal ?? 0) >= (r.gapsOpen ?? 0) ? `Gap ${(r.gapsTotal ?? 0) - (r.gapsOpen ?? 0) + 1} of ${r.gapsTotal} in the draft` : `${r.gapsOpen} question${r.gapsOpen === 1 ? '' : 's'} to answer` });
    } else if (r.status === 'review') {
      // a draft ready for the PO's check is the PO's turn
      const { pill, tone } = pillOf('draft-ready');
      needsYou.push({ ...base, id: `needs-you:${r.number}`, group: 'needs-you', kind: 'draft-ready', pill, tone, detail: r.kind === 'batch' ? `${r.count ?? '?'} tickets ready for your check` : 'Draft ready for your check', ...(r.kind === 'batch' && mine.length > 0 ? { children: mine.map((d) => draftItem(d, r)) } : {}) });
    } else {
      const kind = r.kind === 'batch' ? 'creating-batch' : 'creating-ticket';
      running.push({
        ...base,
        id: `running:${r.number}`,
        group: 'running',
        kind,
        ...pillOfKind(kind),
        detail: `${r.kind === 'batch' ? `${r.count ?? '?'} tickets` : 'One ticket'}, ${r.status === 'drafting' ? 'being drafted' : 'in chat'}`,
        title: r.kind === 'batch' && r.count !== undefined ? `${r.title} (${r.count})` : r.title,
        ...(r.kind === 'batch' && mine.length > 0 ? { children: mine.map((d) => draftItem(d, r)) } : {}),
      });
    }
  }
  return { needsYou, running };
}

/** One item of a batch, as a child row of its Running batch. */
export function draftItem(d: BatchDraft, batch: CreationRecord): TrackerItem {
  const tone: Record<BatchDraft['status'], TrackerTone> = { ready: 'green', gap: 'yellow', created: 'green', dropped: 'grey', merged: 'blue', refused: 'red' };
  const word: Record<BatchDraft['status'], string> = { ready: 'Ready', gap: 'Gap', created: 'Created', dropped: 'Dropped', merged: 'Merged', refused: 'Refused' };
  return {
    id: `running:${d.id}`,
    group: 'running',
    kind: 'creating-ticket',
    key: d.id,
    project: d.project,
    title: d.summary,
    ...pillOfKind('creating-ticket'),
    tone: tone[d.status],
    detail: d.status === 'created' && d.createdKey ? `Created as ${d.createdKey}` : d.refusedReason ? `Jira refused it: ${d.refusedReason}` : `${word[d.status]}, item of ${batch.number}`,
    priority: 2,
    since: d.updatedAt,
    updatedAt: d.updatedAt,
  };
}

/** A backlog ticket as a Watching row. */
export function watchingItem(i: TrackerIssue): TrackerItem {
  return {
    id: `watching:${i.key}`,
    group: 'watching',
    kind: 'watching',
    key: i.key,
    project: i.project,
    title: i.summary,
    ...pillOfKind('watching', i.priorityRank),
    detail: i.status,
    priority: i.priorityRank,
    since: i.createdAt,
    updatedAt: i.updatedAt,
  };
}

export interface TrackerSources {
  /** Needs you rows from Jira (`fetchJiraItems`). */
  jira: readonly TrackerItem[];
  /** The open PO decisions (`PoStatePort.openDecisions()`). */
  decisions?: readonly DecisionInput[];
  agents: readonly AgentRunRecord[];
  creations: readonly CreationRecord[];
  /** The drafts of the creations (a batch's items), from the draft book. */
  drafts?: readonly BatchDraft[];
  /** The backlog tickets of the configured boards (`readWatching`). */
  backlog?: readonly TrackerIssue[];
  /** `jobs.po.projects` is empty. */
  needsSetup?: boolean;
  /** finish: unfinished tickets made outside J.O.B.S (`incompleteItems`). The ticket's other reasons lead; this rides along or stands alone. */
  incomplete?: readonly TrackerItem[];
}

/** One Needs you row per key: a decision leads (it is the question), the other reasons ride along. */
function mergeNeedsYou(items: readonly TrackerItem[]): TrackerItem[] {
  const byKey = new Map<string, TrackerItem[]>();
  for (const i of items) byKey.set(i.key, [...(byKey.get(i.key) ?? []), i]);
  return [...byKey.values()].map((list) => {
    const lead = list.find((i) => i.decision) ?? list[0]!;
    const rest = list.filter((i) => i !== lead);
    const also = [...new Set([...(lead.also ?? []), ...rest.map((r) => r.kind), ...rest.flatMap((r) => r.also ?? [])])].filter((k) => k !== lead.kind) as NonNullable<TrackerItem['also']>;
    // a decision has no priority of its own: the ticket's (from its other row) sorts it
    const priority = lead.decision && rest.length ? Math.min(...rest.map((r) => r.priority)) : lead.priority;
    return { ...lead, priority, since: Math.min(lead.since, ...rest.map((r) => r.since)), ...(also.length ? { also } : {}) } as TrackerItem;
  });
}

const firstPerKey = (items: TrackerItem[]): TrackerItem[] => {
  const seen = new Set<string>();
  return items.filter((i) => (seen.has(i.key) ? false : (seen.add(i.key), true)));
};

export function buildTracker(src: TrackerSources): TrackerView {
  const made = creationItems(src.creations, src.drafts);
  const needsYou = mergeNeedsYou([...askingItems(src.agents), ...src.jira, ...(src.decisions ?? []).map(decisionItem), ...made.needsYou, ...(src.incomplete ?? [])]).sort(compareNeedsYou);
  const inNeeds = new Set(needsYou.map((i) => i.key));
  const running = firstPerKey([...agentItems(src.agents), ...made.running].filter((i) => !inNeeds.has(i.key)).sort(compareRecent));
  const taken = new Set([...inNeeds, ...running.map((i) => i.key)]);
  const watching = (src.backlog ?? [])
    .filter((i) => !taken.has(i.key))
    .map(watchingItem);
  const watchingSorted = firstPerKey(watching.sort(compareWatching));
  return { needsYou, running, watching: watchingSorted, needYouCount: needsYou.length, watchingCount: watchingSorted.length, needsSetup: src.needsSetup === true };
}

/**
 * The last tracker read with the local single-ticket drafts laid over it: each draft's row is rebuilt from its creation record (the record follows every change of
 * the draft, no Jira read needed), so what a draft waits on moves between Needs you and Running as soon as it changes. A batch row is rebuilt from its record and its tickets
 * (`batchDrafts`) the same way. Everything read from Jira stays.
 */
export function withLocalDrafts(view: TrackerView, records: readonly CreationRecord[], batchDrafts: readonly BatchDraft[] = []): TrackerView {
  // single tickets and batches: a batch row follows every change of its tickets (its children with it), and a closed or discarded batch leaves at once
  const tickets = records;
  const numbers = new Set(tickets.map((r) => r.number));
  const made = creationItems(tickets, batchDrafts);
  const needsYou = [...view.needsYou.filter((i) => !numbers.has(i.key)), ...made.needsYou].sort(compareNeedsYou);
  const inNeeds = new Set(needsYou.map((i) => i.key));
  const running = [...view.running.filter((i) => !numbers.has(i.key)), ...made.running.filter((i) => !inNeeds.has(i.key))].sort(compareRecent);
  return { ...view, needsYou, running, needYouCount: needsYou.length };
}
