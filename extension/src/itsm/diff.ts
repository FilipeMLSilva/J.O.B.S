//

import type { SnowJournalEntry } from '../servicenow/types.js';
import { bindingSla } from './model.js';
import { snowTime } from './read.js';
import type { ItsmRecord, ItsmSnapshot } from './types.js';

export type ItsmChangeKind = 'comment' | 'work-note' | 'assigned' | 'state' | 'sla' | 'new' | 'left' | 'triage' | 'jira' | 'progress' | 'report';

export interface ItsmChange {
  kind: ItsmChangeKind;
  number: string;
  sysId: string;
  title: string;
  /** One plain sentence: the notification text and the Activity line. */
  text: string;
  /** `needs_you` only when it is the person's turn (the SLA turned red, it was assigned to them). */
  tone: 'needs_you' | 'info';
  at: number;
}

const snippet = (s: string, n = 90): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

const slaWord = (r: ItsmRecord, now: number): { tone: string; text: string } => {
  const v = bindingSla(r.sla, now);
  return v ? { tone: v.paused ? 'paused' : v.tone, text: `${v.paused ? 'paused' : v.tone}${v.paused ? '' : ` (${Math.round(v.percentage)}%${v.label ? `, ${v.label}` : ''})`}` } : { tone: 'none', text: 'none' };
};

/** Assignment, state and SLA changes of one ticket (no journal: that is read only for the tickets that changed, `journalChanges`). */
export function recordChanges(prev: ItsmRecord, next: ItsmRecord, now: number): ItsmChange[] {
  const out: ItsmChange[] = [];
  const base = { number: next.number, sysId: next.sysId, title: next.shortDescription, at: now };
  if ((prev.assignee?.sysId ?? '') !== (next.assignee?.sysId ?? '')) {
    out.push({
      ...base,
      kind: 'assigned',
      tone: next.assignedToMe ? 'needs_you' : 'info',
      text: next.assignee ? `${next.number} is now assigned to ${next.assignedToMe ? 'you' : next.assignee.name}${prev.assignee ? ` (was ${prev.assignee.name})` : ''}` : `${next.number} is no longer assigned (was ${prev.assignee?.name ?? 'nobody'})`,
    });
  } else if ((prev.group?.sysId ?? '') !== (next.group?.sysId ?? '')) {
    out.push({ ...base, kind: 'assigned', tone: 'info', text: `${next.number} moved to the group ${next.group?.name ?? 'none'}${prev.group ? ` (was ${prev.group.name})` : ''}` });
  }
  if (prev.state.value !== next.state.value) out.push({ ...base, kind: 'state', tone: 'info', text: `${next.number} moved from ${prev.state.label || prev.state.value} to ${next.state.label || next.state.value}` });
  const a = slaWord(prev, now);
  const b = slaWord(next, now);
  if (a.tone !== b.tone) out.push({ ...base, kind: 'sla', tone: b.tone === 'red' ? 'needs_you' : 'info', text: `${next.number}: its SLA is now ${b.text}` });
  return out;
}

/** True when the ticket was touched since the last poll (the journal is worth reading). */
export const touched = (prev: ItsmRecord, next: ItsmRecord): boolean => prev.updatedAt !== next.updatedAt || prev.modCount !== next.modCount;

/** The journal entries newer than the last poll's stamp of the ticket, by anyone but me, as changes. `entries` are newest first. */
export function journalChanges(prev: ItsmRecord, next: ItsmRecord, entries: readonly SnowJournalEntry[], me: { userName: string; name: string }, now: number): ItsmChange[] {
  const mine = new Set([me.userName.toLowerCase(), me.name.toLowerCase()]);
  // instants, never strings. `updatedAt` is stored UTC; the client hands every entry's stamp as UTC too (its fallback converts the
  // person's zone), and both are read as UTC instants here. A stamp that cannot be read counts as new (it is told once rather than lost).
  const since = snowTime(prev.updatedAt);
  return entries
    .filter((e) => (since === undefined || (snowTime(e.at) ?? Infinity) > since) && !mine.has(e.by.toLowerCase()))
    .reverse()
    .map((e) => ({
      kind: e.field === 'work_notes' ? ('work-note' as const) : ('comment' as const),
      number: next.number,
      sysId: next.sysId,
      title: next.shortDescription,
      text: `${e.by || 'Someone'} ${e.field === 'work_notes' ? 'added a work note on' : 'commented on'} ${next.number}: ${snippet(e.text)}`,
      tone: 'info' as const,
      at: now,
    }));
}

/** Tickets that appeared or left between two snapshots. */
export function membershipChanges(prev: ItsmSnapshot, next: ItsmSnapshot, now: number): { arrived: ItsmChange[]; left: ItsmChange[] } {
  const was = new Map(prev.records.map((r) => [r.sysId, r]));
  const is = new Map(next.records.map((r) => [r.sysId, r]));
  const arrived = next.records.filter((r) => !was.has(r.sysId)).map((r): ItsmChange => ({ kind: 'new', number: r.number, sysId: r.sysId, title: r.shortDescription, tone: r.assignedToMe ? 'needs_you' : 'info', at: now, text: `${r.number} is new in your ITSM: ${snippet(r.shortDescription, 70)}` }));
  const left = prev.records.filter((r) => !is.has(r.sysId)).map((r): ItsmChange => ({ kind: 'left', number: r.number, sysId: r.sysId, title: r.shortDescription, tone: 'info', at: now, text: `${r.number} left your ITSM (closed, or no longer yours)` }));
  return { arrived, left };
}
