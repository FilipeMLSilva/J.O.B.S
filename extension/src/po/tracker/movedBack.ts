//

import { DONE_RE } from '../../queue/states.js';
import type { PoLifecycleConfig } from '../actions/types.js';
import type { TrackerComment } from './types.js';

export type MoveKind = 'status' | 'reopened' | 'sprint' | 'lifecycle';

export interface MoveReason {
  kind: 'comment' | 'flag' | 'blocker';
  text: string;
  by?: string;
  at?: number;
}

export interface BackwardMove {
  /** Stable: the changelog entry and item it came from. */
  id: string;
  key: string;
  kind: MoveKind;
  by: string;
  at: number;
  /** Where it was and where it is, in words ("In Review", "Sprint 14", "Backlog ready"). */
  from: string;
  to: string;
  /** The lifecycle stage it came from, when the move is a lifecycle one (for "Move to <stage>"). */
  fromStage?: 'refining' | 'readyForCheck' | 'backlogReady';
  reason?: MoveReason;
}

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const time = (v: unknown): number => {
  const t = Date.parse(str(v));
  return Number.isFinite(t) ? t : 0;
};
const person = (u: unknown): string => str(obj(u).displayName) || str(obj(u).name);

/** 0 to do, 1 in progress, 2 in review, 3 done; undefined for a status that is not on the way (Pending, Blocked, On hold). */
export function statusRank(name: string): number | undefined {
  const n = name.trim();
  if (!n) return undefined;
  if (/^(pending|blocked|on hold|waiting)/i.test(n)) return undefined;
  if (DONE_RE.test(n)) return 3;
  if (/review|\bqa\b|testing|verif|accept/i.test(n)) return 2;
  if (/\bin progress\b|\bin development\b|\bdeveloping\b|\bdoing\b|implement|coding|\bstarted\b/i.test(n)) return 1;
  return 0;
}

const STAGE_RANK = { refining: 0, readyForCheck: 1, backlogReady: 2 } as const;
const STAGE_WORD = { refining: 'Refine by Devs', readyForCheck: 'Refined', backlogReady: 'Ready' } as const;
type Stage = keyof typeof STAGE_RANK;

/** The same stages as the Board (po/board/model.ts columnOfIssue): tagged is Refine by Devs, the Backlog ready mark is Ready, anything else Refined. */
function stageOfLabels(labels: readonly string[], lc: PoLifecycleConfig): Stage {
  const has = (w: string): boolean => !!w && labels.some((l) => l.toLowerCase() === w.toLowerCase());
  return has(lc.refineByDevs) ? 'refining' : has(lc.backlogReady) ? 'backlogReady' : 'readyForCheck';
}

function stageOfStatus(status: string, lc: PoLifecycleConfig): Stage | undefined {
  const n = status.trim().toLowerCase();
  if (n === lc.backlogReady.toLowerCase() || (lc.readyStatuses ?? []).includes(n)) return 'backlogReady';
  if (lc.poCheck && n === lc.poCheck.toLowerCase()) return 'readyForCheck';
  if (n === lc.refineByDevs.toLowerCase()) return 'refining';
  return undefined;
}

const words = (s: string): string[] => s.split(/\s+/).map((x) => x.trim()).filter(Boolean);

export interface BackwardContext {
  me: { name: string; displayName: string };
  lifecycle: PoLifecycleConfig;
  /** Moves older than this are history, not an event. */
  sinceMs?: number;
}

const isMe = (u: unknown, me: BackwardContext['me']): boolean => {
  const o = obj(u);
  return (!!str(o.name) && str(o.name).toLowerCase() === me.name.toLowerCase()) || (!!str(o.displayName) && str(o.displayName) === me.displayName);
};

/** Every backward move in the changelog by someone else, oldest first, WITHOUT reasons (they need the comments and links: `withReasons`). */
export function backwardMoves(history: unknown, key: string, ctx: BackwardContext): BackwardMove[] {
  const out: BackwardMove[] = [];
  for (const h of arr(obj(obj(history).changelog).histories)) {
    const hist = obj(h);
    if (isMe(hist.author, ctx.me)) continue;
    const at = time(hist.created);
    if (ctx.sinceMs !== undefined && at < ctx.sinceMs) continue;
    const by = person(hist.author) || 'Someone';
    for (const [i, it] of arr(hist.items).entries()) {
      const item = obj(it);
      const field = str(item.field).toLowerCase();
      const before = str(item.fromString);
      const after = str(item.toString);
      const id = `moved-${str(hist.id) || at}-${i}`;
      const base = { id, key, by, at };
      if (field === 'status') {
        // a status that IS a lifecycle stage (statuses mode) is compared by stage; any other by where it sits on the way
        const sb = ctx.lifecycle.mode === 'statuses' ? stageOfStatus(before, ctx.lifecycle) : undefined;
        const sa = ctx.lifecycle.mode === 'statuses' ? stageOfStatus(after, ctx.lifecycle) : undefined;
        if (sb && sa) {
          if (STAGE_RANK[sa] < STAGE_RANK[sb]) out.push({ ...base, kind: 'lifecycle', from: STAGE_WORD[sb], to: STAGE_WORD[sa], fromStage: sb });
          continue;
        }
        const rb = statusRank(before);
        const ra = statusRank(after);
        if (rb === undefined || ra === undefined || ra >= rb) continue;
        out.push({ ...base, kind: rb === 3 ? 'reopened' : 'status', from: before, to: after });
      } else if (field === 'sprint') {
        if (before.trim() && !after.trim()) out.push({ ...base, kind: 'sprint', from: before, to: 'the backlog' });
      } else if (field === 'labels' && ctx.lifecycle.mode === 'labels') {
        const sb = stageOfLabels(words(before), ctx.lifecycle);
        const sa = stageOfLabels(words(after), ctx.lifecycle);
        if (STAGE_RANK[sa] < STAGE_RANK[sb]) out.push({ ...base, kind: 'lifecycle', from: STAGE_WORD[sb], to: STAGE_WORD[sa], fromStage: sb });
      }
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The PO's own latest action on the ticket (a comment, or a change by them in the changelog): a move before it has been dealt with. */
export function lastActionByMe(history: unknown, comments: readonly Pick<TrackerComment, 'byMe' | 'at'>[], me: BackwardContext['me']): number {
  let last = 0;
  for (const h of arr(obj(obj(history).changelog).histories)) if (isMe(obj(h).author, me)) last = Math.max(last, time(obj(h).created));
  for (const c of comments) if (c.byMe) last = Math.max(last, c.at);
  return last;
}

/** The nearest reason within this window of the move: a comment or a flag. A blocker link has no time, so it is the fallback. */
export const REASON_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();
const clip = (s: string, n = 240): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The reason nearest to a move: the comment or the flag closest in time (within three days), else a linked blocker, else none. */
export function nearestReason(move: Pick<BackwardMove, 'at' | 'by'>, evidence: { comments: readonly TrackerComment[]; flags: readonly { at: number; by: string }[]; blocker?: string }): MoveReason | undefined {
  const cands: (MoveReason & { d: number })[] = [];
  for (const c of evidence.comments) {
    if (c.byMe || !oneLine(c.body)) continue;
    const d = Math.abs(c.at - move.at);
    if (d <= REASON_WINDOW_MS) cands.push({ kind: 'comment', text: clip(oneLine(c.body)), by: c.author, at: c.at, d });
  }
  for (const f of evidence.flags) {
    const d = Math.abs(f.at - move.at);
    if (d <= REASON_WINDOW_MS) cands.push({ kind: 'flag', text: 'Flagged as an impediment', by: f.by, at: f.at, d });
  }
  cands.sort((a, b) => a.d - b.d);
  const best = cands[0];
  if (best) {
    const { d: _d, ...rest } = best;
    return rest;
  }
  return evidence.blocker ? { kind: 'blocker', text: evidence.blocker } : undefined;
}

/** The flags raised in the changelog (Jira's Flagged field set), for the reason search. */
export function flagsIn(history: unknown): { at: number; by: string }[] {
  const out: { at: number; by: string }[] = [];
  for (const h of arr(obj(obj(history).changelog).histories)) {
    const hist = obj(h);
    for (const it of arr(hist.items)) {
      const item = obj(it);
      if (/^flagged$/i.test(str(item.field)) && /impediment/i.test(str(item.toString))) out.push({ at: time(hist.created), by: person(hist.author) || 'Someone' });
    }
  }
  return out;
}

/** "G. Hopper moved it from In Review to In Progress", in one plain line. */
export function moveLine(m: Pick<BackwardMove, 'kind' | 'by' | 'from' | 'to'>): string {
  if (m.kind === 'reopened') return `${m.by} reopened it (${m.from} to ${m.to})`;
  if (m.kind === 'sprint') return `${m.by} pulled it out of ${m.from} back to the backlog`;
  return `${m.by} moved it from ${m.from} to ${m.to}`;
}
