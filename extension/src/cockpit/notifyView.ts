//
// One record per ticket holds here too: a notification about a PR of a ticket that is a collapsed item lands on that item; one about a ticket lands
// on the ticket's row (or its collapsed item). The match is by KEY (`pr:owner/name#12`, `key:ABC-12`), so a row, a group and a tray line agree.

import { groupByDay, type DayGroup } from '../notify/history.js';
import { parsePrItem, TYPE_LABEL } from '../notify/actions.js';
import { isAutonomousEntry, toneGroupOf, TONE_GROUPS, type NotifyEntry, type NotifyType, type ToneGroup } from '../notify/types.js';
import type { QueueItem, Tone } from '../queue/states.js';
import { repoTail } from './ledger.js';
import { badgeOf } from '../po/cockpit/render.js';

export type NotifyFilter = 'all' | ToneGroup;
export const NOTIFY_FILTERS: readonly NotifyFilter[] = ['all', ...TONE_GROUPS];

/** How long the cockpit must have been out of sight before "Since you were away" shows (and has something to say). */
export const AWAY_MIN_MS = 10 * 60_000;

// ---------------------------------------------------------------------------------------------------------------------- matching an entry to an item

const TICKET_KEY = /^[A-Za-z][A-Za-z0-9]+-\d+$/;
/** An ITSM record number (`INC0012345`): a notification about one lands on the ITSM item. */
const ITSM_NUMBER = /^[A-Za-z]{2,10}\d{6,12}$/;

export interface EntryRef {
  pr?: { repo: string; number: number };
  key?: string;
}

/** What an entry is about: a pull request (`host/owner/name#12`) or a ticket / run key. Empty for a general one (an autonomous action with no item). */
export function refOf(e: Pick<NotifyEntry, 'item' | 'target'>): EntryRef {
  const target = e.target;
  if (target?.kind === 'pr') {
    const pr = parsePrItem(target.item);
    if (pr) return { pr };
  }
  const item = (e.item || target?.item || '').trim();
  const pr = parsePrItem(item);
  if (pr) return { pr };
  if (TICKET_KEY.test(item) || ITSM_NUMBER.test(item)) return { key: item.toUpperCase() };
  return {};
}

export const prKey = (repo: string, number: number): string => `pr:${repoTail(repo)}#${number}`;
export const ticketKey = (key: string): string => `key:${key.toUpperCase()}`;

export function keyOfRef(ref: EntryRef): string | undefined {
  return ref.pr ? prKey(ref.pr.repo, ref.pr.number) : ref.key ? ticketKey(ref.key) : undefined;
}

const ownKeys = (i: QueueItem): string[] => {
  if (i.ref.repo !== undefined && i.ref.number !== undefined) return [prKey(i.ref.repo, i.ref.number)];
  // An ITSM row answers to its own number as well as to the Jira key it owns.
  return [...(i.ref.key ? [ticketKey(i.ref.key)] : []), ...(i.itsm ? [ticketKey(i.itsm.number)] : [])];
};

/** The unread keys a queue row answers to. A collapsed item answers to its ticket and to every pull request inside it. */
export function keysOfItem(item: QueueItem): string[] {
  if (item.kind !== 'prgroup') return ownKeys(item);
  const keys = new Set<string>([ticketKey(item.key), ...(item.itsm ? [ticketKey(item.itsm.number)] : [])]);
  for (const c of item.children ?? []) for (const k of ownKeys(c)) keys.add(k);
  if (item.ticketRow) for (const k of ownKeys(item.ticketRow)) keys.add(k);
  return [...keys];
}

/** Unread notifications per key (one per notification, a coalesced burst counting once). */
export function unreadCounts(entries: readonly NotifyEntry[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of entries) {
    if (e.read) continue;
    const k = keyOfRef(refOf(e));
    if (k) out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

/** How many unread notifications a row carries (a collapsed item: all of its ticket's and its pull requests'). */
export function unreadOfItem(item: QueueItem, counts: Readonly<Record<string, number>>): number {
  return keysOfItem(item).reduce((n, k) => n + (counts[k] ?? 0), 0);
}

/** The queue item an entry belongs to, among `items` (already grouped by ticket, so a PR of a collapsed ticket resolves to the collapsed item). */
export function itemFor(entry: Pick<NotifyEntry, 'item' | 'target'>, items: readonly QueueItem[]): QueueItem | undefined {
  const k = keyOfRef(refOf(entry));
  // An entry about a row with no ticket key or pull request (ad-hoc work, an agent row) names the row itself
  const id = (entry.item ?? '').trim();
  const byId = id ? items.find((i) => i.id === id) ?? items.find((i) => i.children?.some((c) => c.id === id)) : undefined;
  if (!k) return byId;
  // A collapsed item first (the ticket is one record), then a row with the same key.
  return items.find((i) => i.kind === 'prgroup' && keysOfItem(i).includes(k)) ?? items.find((i) => keysOfItem(i).includes(k)) ?? byId;
}

/** The unread notifications a focused item reads (its row, its collapsed item, a PR inside it). */
export function unreadIdsFor(item: QueueItem, entries: readonly NotifyEntry[]): string[] {
  const keys = new Set(keysOfItem(item));
  return entries.filter((e) => !e.read && keys.has(keyOfRef(refOf(e)) ?? '')).map((e) => e.id);
}

// ---------------------------------------------------------------------------------------------------------------------- words and colours

/** `2m`, `6m`, `1h`, `3d`: the age a tray line and a whole-view row of today carry. */
export function ageShort(ms: number, now: number): string {
  const min = Math.floor(Math.max(0, now - ms) / 60_000);
  if (min < 1) return 'now';
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

const hhmm = (ms: number): string => {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

const dayOf = (t: number): number => {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};

/** Today: how long ago. Another day: the time it happened (the design). */
export function whenOf(ms: number, now: number): string {
  return dayOf(ms) === dayOf(now) ? ageShort(ms, now) : hhmm(ms);
}

/** The state colour of the dot: CI failed and changes requested red, the rest that needs you amber, good news green, other updates blue, J.O.B.S's own grey. */
export function dotOf(e: NotifyEntry): Tone {
  if (isAutonomousEntry(e)) return 'grey';
  const group = toneGroupOf(e);
  const kinds = e.types?.length ? e.types : [e.type];
  if (group === 'needs_you') return kinds.includes('ci_failed') || kinds.includes('changes_requested') ? 'red' : 'yellow';
  return e.tone === 'good_news' ? 'green' : 'blue';
}

/** `PR #45`, `ABC-12`, or `J.O.B.S` for something about no item. */
export function labelOf(e: Pick<NotifyEntry, 'item' | 'target'>): string {
  const ref = refOf(e);
  if (ref.pr) return `PR #${ref.pr.number}`;
  if (ref.key) return ref.key;
  return 'J.O.B.S';
}

/** `acme/api` of `host/acme/api#45`. */
export function repoShort(e: Pick<NotifyEntry, 'item' | 'target'>): string {
  const ref = refOf(e);
  return ref.pr ? repoTail(ref.pr.repo) : '';
}

/** What happened, in one line: the latest of a burst (its count is a pill), else the text. */
export function whatOf(e: NotifyEntry): string {
  const text = e.count > 1 && e.lines.length > 0 ? e.lines[e.lines.length - 1]! : e.text;
  return text.replace(/\s+/g, ' ').replace(/\.$/, '').trim();
}

// ---------------------------------------------------------------------------------------------------------------------- the tray

/** What several unread notifications of one kind about one item say together ("3 new comments"); otherwise the lead's own line. */
const PLURAL: Readonly<Partial<Record<NotifyType, string>>> = { new_comment: 'new comments', new_commits: 'new commits', ci_passed: 'CI passes', status_changed: 'moves' };
export function summaryOf(list: readonly NotifyEntry[], lead: NotifyEntry): string {
  const plural = PLURAL[lead.type];
  return list.length > 1 && plural && list.every((e) => e.type === lead.type) ? `${list.length} ${plural}` : whatOf(lead);
}

export interface TrayAction {
  label: string;
  /** `quick`: the entry's own background action (Review, Re-check, Resume), through the service. `focus`: land on the item, where the real control is. */
  kind: 'quick' | 'focus';
  /** The service's button id, for a `quick` action. */
  button?: string;
}

/** The short label the tray uses for an existing quick action (the full labels stay in the focus pane). */
const SHORT: Readonly<Record<string, string>> = { 'dispatch-review': 'Review', recheck: 'Re-check', run: 'Resume', 'refine-po': 'Refine', refine: 'Refine' };

/**
 * At most one action per line. A quick action the entry carries wins (Review, Re-check, Resume). Otherwise a line that is about to ask something of the
 * person lands on the item, where the control lives: CI failed to Re-check, a gate to Validate, a mention to Reply, an approval to Merge (merging stays the
 * person's click in the focus pane, never here). Comments, autonomous actions and other updates carry none.
 */
export function trayActionOf(e: NotifyEntry): TrayAction | undefined {
  const a = e.actions[0];
  if (a && SHORT[a.id] && e.type !== 'completion') return { label: SHORT[a.id]!, kind: 'quick', button: a.id };
  if (e.autonomous) return undefined;
  const lead: NotifyType = e.type;
  if (lead === 'ci_failed') return { label: 'Re-check', kind: 'focus' };
  if (lead === 'completion' || lead === 'run_stopped') return { label: 'Validate', kind: 'focus' };
  if (lead === 'mentioned') return { label: 'Reply', kind: 'focus' };
  if (lead === 'approved') return { label: 'Merge', kind: 'focus' };
  return undefined;
}

export interface TrayLine {
  /** The queue item to land on, when the entry's item is in the queue. */
  itemId?: string;
  /** The entry the line speaks for (its newest Needs you one, else its newest). */
  entryId: string;
  /** Every unread entry of the item: all of them are read by a click. */
  entryIds: string[];
  key: string;
  what: string;
  dot: Tone;
  age: string;
  action?: TrayAction;
  /** PO mode (frame `v23-w-notify`): the line is a project badge, the key, what happened, the ticket's pill, the age, and the ticket's title under it. */
  po?: { badge: string; pill: string; title: string };
}

export interface TrayModel {
  /** How many items have something unread. */
  items: number;
  lines: TrayLine[];
}

const URGENCY: Readonly<Record<ToneGroup, number>> = { needs_you: 0, updates: 1 };

/** The unread notifications, one line per item, newest item first. `items` are the queue's items as the queue draws them (collapsed tickets included). */
export function trayOf(entries: readonly NotifyEntry[], items: readonly QueueItem[], now: number, form: 'dev' | 'po' = 'dev'): TrayModel {
  const unread = entries.filter((e) => !e.read);
  const byItem = new Map<string, { itemId?: string; list: NotifyEntry[] }>();
  for (const e of unread) {
    const it = itemFor(e, items);
    const id = it ? `item:${it.id}` : `entry:${keyOfRef(refOf(e)) ?? e.id}`;
    const slot = byItem.get(id) ?? { ...(it ? { itemId: it.id } : {}), list: [] };
    slot.list.push(e);
    byItem.set(id, slot);
  }
  const lines: (TrayLine & { at: number })[] = [];
  for (const { itemId, list } of byItem.values()) {
    const sorted = [...list].sort((a, b) => URGENCY[toneGroupOf(a)] - URGENCY[toneGroupOf(b)] || b.lastAt - a.lastAt);
    const lead = sorted[0]!;
    const action = trayActionOf(lead);
    const at = Math.max(...list.map((e) => e.lastAt));
    const row = form === 'po' && itemId ? items.find((i) => i.id === itemId) : undefined;
    lines.push({
      ...(itemId ? { itemId } : {}),
      entryId: lead.id,
      entryIds: list.map((e) => e.id),
      key: labelOf(lead),
      what: summaryOf(list, lead),
      dot: dotOf(lead),
      age: ageShort(at, now),
      ...(row && !row.title ? {} : row ? { po: { badge: badgeOf(row.meta), pill: row.state, title: row.title } } : {}),
      ...(action && !row ? { action } : {}),
      at,
    });
  }
  lines.sort((a, b) => b.at - a.at);
  return { items: lines.length, lines: lines.map(({ at: _at, ...l }) => l) };
}

// ---------------------------------------------------------------------------------------------------------------------- the whole view

export interface NotifyRow {
  id: string;
  itemId?: string;
  key: string;
  what: string;
  /** `acme/api · Trim the access log` */
  sub: string;
  dot: Tone;
  group: ToneGroup;
  unread: boolean;
  /** How many events were merged into the row (a pill when 2 or more). */
  count: number;
  when: string;
  selected: boolean;
}

export interface WholeModel {
  chips: { filter: NotifyFilter; label: string; count: number; on: boolean }[];
  days: { label: string; rows: NotifyRow[] }[];
  /** Entries in the history at all (the empty state), and rows shown after the filter and the search. */
  total: number;
  shown: number;
  query: string;
  filter: NotifyFilter;
}

export const FILTER_LABEL: Readonly<Record<NotifyFilter, string>> = { all: 'All', needs_you: 'Needs you', updates: 'Updates' };

export function matchesQuery(e: NotifyEntry, q: string): boolean {
  const t = q.trim().toLowerCase();
  if (!t) return true;
  return [labelOf(e), e.item, e.title, e.text, ...e.lines, TYPE_LABEL[e.type] ?? ''].some((s) => s.toLowerCase().includes(t));
}

export function wholeOf(entries: readonly NotifyEntry[], items: readonly QueueItem[], ui: { filter: NotifyFilter; query: string; selected?: string }, now: number): WholeModel {
  const counts: Record<NotifyFilter, number> = { all: entries.length, needs_you: 0, updates: 0 };
  for (const e of entries) counts[toneGroupOf(e)]++;
  const pick = entries.filter((e) => (ui.filter === 'all' || toneGroupOf(e) === ui.filter) && matchesQuery(e, ui.query));
  const days = groupByDay(pick, now).map((g: DayGroup) => ({
    label: g.label,
    rows: g.entries.map<NotifyRow>((e) => {
      const it = itemFor(e, items);
      // A ticket's notification carries no repository: the queue row it belongs to does (the first part of its meta: `acme/api · you`).
      const repo = repoShort(e) || (it?.meta.split(' · ')[0] ?? '');
      const sub = [repo, e.autonomous ? 'autonomous' : '', e.title].filter(Boolean).join(' · ');
      return {
        id: e.id,
        ...(it ? { itemId: it.id } : {}),
        key: labelOf(e),
        what: whatOf(e),
        sub,
        dot: dotOf(e),
        group: toneGroupOf(e),
        unread: !e.read,
        count: e.count,
        when: whenOf(e.lastAt, now),
        selected: e.id === ui.selected,
      };
    }),
  }));
  return {
    chips: NOTIFY_FILTERS.map((f) => ({ filter: f, label: FILTER_LABEL[f], count: counts[f], on: f === ui.filter })),
    days,
    total: entries.length,
    shown: pick.length,
    query: ui.query,
    filter: ui.filter,
  };
}

// ---------------------------------------------------------------------------------------------------------------------- since you were away

export interface DigestLine {
  group: ToneGroup;
  dot: Tone;
  /** `3 need you` */
  head: string;
  /** `CI failed, a commit, a review` */
  detail: string;
}

export interface Digest {
  /** `2h 14m` */
  away: string;
  lines: DigestLine[];
}

const NOUN: Readonly<Partial<Record<NotifyType, [string, string]>>> = {
  review_requested: ['review', 'reviews'],
  changes_requested: ['change request', 'change requests'],
  approved: ['approval', 'approvals'],
  comment_addressed: ['comment addressed', 'comments addressed'],
  new_comment: ['comment', 'comments'],
  mentioned: ['mention', 'mentions'],
  new_commits: ['commit', 'commits'],
  merged: ['merge', 'merges'],
  closed: ['close', 'closes'],
  assigned: ['assignment', 'assignments'],
  status_changed: ['move', 'moves'],
  ticket_added: ['new ticket', 'new tickets'],
  completion: ['phase', 'phases'],
  run_stopped: ['stopped run', 'stopped runs'],
  followup: ['follow-up', 'follow-ups'],
  autonomous: ['action', 'actions'],
};

/** `CI failed, a commit, 3 comments`: one phrase per kind, a single one as "a ...", most numerous first. */
export function describeKinds(entries: readonly NotifyEntry[]): string {
  const tally = new Map<string, number>();
  for (const e of entries) {
    const kinds = e.types?.length ? e.types : [e.type];
    const lead = e.type === 'autonomous' || e.autonomous ? 'autonomous' : kinds[0]!;
    const k = lead;
    tally.set(k, (tally.get(k) ?? 0) + (lead === 'ci_failed' || lead === 'ci_passed' ? 1 : Math.max(1, e.count)));
  }
  return [...tally]
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => {
      if (k === 'ci_failed' || k === 'ci_passed') return n === 1 ? (k === 'ci_failed' ? 'CI failed' : 'CI passed') : `${k === 'ci_failed' ? 'CI failed' : 'CI passed'} ×${n}`;
      const noun = NOUN[k as NotifyType] ?? [k.replace(/_/g, ' '), `${k.replace(/_/g, ' ')}s`];
      return n === 1 ? `${/^[aeiou]/i.test(noun[0]) ? 'an' : 'a'} ${noun[0]}` : `${n} ${noun[1]}`;
    })
    .join(', ');
}

/** `2h 14m`, `45m`, `3d 2h`. */
export function awayText(ms: number): string {
  const min = Math.max(1, Math.floor(ms / 60_000));
  if (min < 60) return `${min}m`;
  const h = Math.floor(min / 60);
  if (h < 24) return min % 60 === 0 ? `${h}h` : `${h}h ${min % 60}m`;
  return h % 24 === 0 ? `${Math.floor(h / 24)}d` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

const HEAD: Readonly<Record<ToneGroup, (n: number) => string>> = {
  needs_you: (n) => `${n} need${n === 1 ? 's' : ''} you`,
  updates: (n) => `${n} update${n === 1 ? '' : 's'}`,
};
const DIGEST_DOT: Readonly<Record<ToneGroup, Tone>> = { needs_you: 'yellow', updates: 'blue' };

/** What happened since `since` (the cockpit was last in front of the person), or undefined when nothing did. */
export function digestOf(entries: readonly NotifyEntry[], since: number | undefined, now: number): Digest | undefined {
  if (since === undefined) return undefined;
  const fresh = entries.filter((e) => e.lastAt > since);
  if (fresh.length === 0) return undefined;
  const lines: DigestLine[] = [];
  for (const g of TONE_GROUPS) {
    const mine = fresh.filter((e) => toneGroupOf(e) === g);
    if (mine.length === 0) continue;
    lines.push({ group: g, dot: DIGEST_DOT[g], head: HEAD[g](mine.length), detail: describeKinds(mine) });
  }
  return { away: awayText(now - since), lines };
}
