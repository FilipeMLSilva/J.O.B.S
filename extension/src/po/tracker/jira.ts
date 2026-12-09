// S0 M3: the tracker's Jira source, as pure functions over a port a test fakes.
//   scopeJql          which tickets are the PO's: in `jobs.po.projects`, and reported by the PO, mentioning the PO, or created through J.O.B.S
//   normalizeIssue    Jira's raw issue (+ its changelog) -> TrackerIssue
//   classifyIssue     one TrackerIssue -> at most one Needs you row (the most urgent reason leads, the others ride along as `also`)
//   fetchJiraItems    the port call + the classification
// `vscode`-free.

import { DAY_MS, DONE_RE, priorityRank } from '../../queue/states.js';
import type { JiraPort, JiraRawIssue } from '../../jira/types.js';
import type { PoChange, PoLifecycleConfig } from '../actions/types.js';
import { backwardMoves, flagsIn, lastActionByMe, moveLine, nearestReason } from './movedBack.js';
import { pillOfKind, type TrackerPill } from './pill.js';
import { NEEDS_YOU_KINDS, type NeedsYouKind, type TrackerComment, type TrackerIssue, type TrackerItem, type TrackerLink, type TrackerTone } from './types.js';

export { DEFAULT_STALE_DAYS } from '../actions/lifecycleConfig.js';
import { DEFAULT_STALE_DAYS } from '../actions/lifecycleConfig.js';
/** A change by someone else needs the PO's eye for this long; an older one is history, not an event. */
export const CHANGE_WINDOW_DAYS = 14;

/** Fields the source reads. */
export const TRACKER_FIELDS = ['summary', 'status', 'priority', 'labels', 'issuelinks', 'comment', 'reporter', 'assignee', 'created', 'updated', 'flagged', 'project', 'issuetype'] as const;

export interface TrackerContext {
  now: number;
  /** The PO's Jira login name and display name. */
  me: { name: string; displayName: string };
  lifecycle: PoLifecycleConfig;
  staleDays: number;
  /** Jira's priorities, highest first (names), for the sort. */
  priorities?: readonly string[];
  /** A change the person kept or reverted no longer needs them. */
  changeKept: (key: string, changeId: string) => boolean;
  /** When the person acknowledged the item (thumbs up / down): the comments and questions before it no longer need them. */
  acknowledgedAt?: (key: string) => number | undefined;
  /** Leave it (`PoStatePort.leftOf`): the reasons it had then stay quiet; only something newer brings it back. */
  leftOf?: (key: string) => { at: number; kinds: readonly string[] } | undefined;
}

/** Reasons that are a state of the ticket (not something that happened): left once, they stay quiet while the ticket stays in that state. */
/** The first line of the technical refinement Dev mode's Refine posts (backlog/techRefine.ts techRefinementComment). */
export const TECH_REFINEMENT_RE = /^\s*Technical refinement by the developers\b/;

export const STATE_KINDS: ReadonlySet<string> = new Set(['pending', 'blocked', 'flag', 'stale', 'incomplete', 'needs-refinement']);

/** Leave it hides this reason: a state the person left as it is, or an event from before they left it. */
export function leftHides(r: { kind: string; since: number }, left: { at: number; kinds: readonly string[] } | undefined): boolean {
  if (!left) return false;
  if (STATE_KINDS.has(r.kind)) return left.kinds.includes(r.kind) || left.kinds.includes('*');
  return r.since <= left.at;
}

const q = (s: string): string => `"${s.replace(/["\\]/g, '')}"`;

/**
 * A mention (`[~name]`) as a JQL text-search phrase. Jira hands the phrase to its Lucene text search, where `[` `]` start a RANGE query and `~` is fuzzy:
 * unescaped, Jira refuses the whole search (HTTP 400 "probably your range query is incorrect") and the tracker never refreshes. Each such character is
 * escaped with `\\` (JQL's string escape, then Lucene's), so the mention is searched as plain text.
 */
export const mentionPhrase = (name: string): string => `"${`[~${name.replace(/["\\]/g, '')}]`.replace(/[+\-&|!(){}[\]^~*?:/]/g, (c) => `\\\\${c}`)}"`;

/** The JQL of the PO's tickets. Empty `projects` means nothing is tracked (the caller shows "pick your projects"). */
export function scopeJql(projects: readonly string[], me: { name: string }, createdKeys: readonly string[] = []): string | undefined {
  const keys = projects.map((p) => p.trim().toUpperCase()).filter((p) => /^[A-Z][A-Z0-9_]{1,19}$/.test(p));
  if (keys.length === 0) return undefined;
  const mine = ['reporter = currentUser()', `comment ~ ${mentionPhrase(me.name)}`, `description ~ ${mentionPhrase(me.name)}`];
  const made = createdKeys.map((k) => k.trim().toUpperCase()).filter((k) => /^[A-Z][A-Z0-9_]*-\d{1,9}$/.test(k));
  if (made.length > 0) mine.push(`key in (${made.join(', ')})`);
  return `project in (${keys.join(', ')}) AND (${mine.join(' OR ')}) ORDER BY updated DESC`;
}

// ---- normalising -----------------------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const time = (v: unknown): number => {
  const t = Date.parse(str(v));
  return Number.isFinite(t) ? t : 0;
};
const personName = (u: unknown): string => str(obj(u).displayName) || str(obj(u).name);
const isMe = (u: unknown, me: TrackerContext['me']): boolean => {
  const o = obj(u);
  return (!!str(o.name) && str(o.name).toLowerCase() === me.name.toLowerCase()) || (!!str(o.displayName) && str(o.displayName) === me.displayName);
};

/** A flag (Jira's "Impediment") shows up as a boolean field or a custom field holding the word Impediment. */
function isFlagged(fields: Json): boolean {
  if (fields.flagged === true) return true;
  return Object.entries(fields).some(([k, v]) => /^customfield_/.test(k) && arr(v).some((x) => /impediment/i.test(str(obj(x).value) || str(x))));
}

/** The changes others made, from `expand=changelog` (`JiraPort.history`): description, summary, labels, priority and status; the person's own are left out. */
export function changesByOthers(history: unknown, key: string, me: TrackerContext['me'], sinceMs = 0): PoChange[] {
  const out: PoChange[] = [];
  for (const h of arr(obj(obj(history).changelog).histories)) {
    const hist = obj(h);
    if (isMe(hist.author, me)) continue;
    const at = time(hist.created);
    if (at < sinceMs) continue;
    for (const [i, it] of arr(hist.items).entries()) {
      const item = obj(it);
      const field = str(item.field).toLowerCase();
      if (!['description', 'summary', 'labels', 'priority', 'status', 'component', 'components'].includes(field)) continue;
      out.push({ id: `${str(hist.id) || at}-${i}`, key, field: field === 'component' ? 'components' : field, by: personName(hist.author), before: str(item.fromString), after: str(item.toString), at });
    }
  }
  return out;
}

export function normalizeIssue(raw: JiraRawIssue, ctx: Pick<TrackerContext, 'me' | 'priorities'> & { now?: number; lifecycle?: PoLifecycleConfig }, history?: unknown): TrackerIssue {
  const key = str(raw.key);
  const f = obj(raw.fields);
  const priority = str(obj(f.priority).name) || undefined;
  const pos = priority && ctx.priorities ? ctx.priorities.findIndex((p) => p.toLowerCase() === priority.toLowerCase()) : -1;
  const comments: TrackerComment[] = arr(obj(f.comment).comments).map((c) => {
    const o = obj(c);
    const body = str(o.body);
    return { id: str(o.id), author: personName(o.author), byMe: isMe(o.author, ctx.me), at: time(o.created), mentionsMe: body.includes(`[~${ctx.me.name}]`), body };
  });
  const links: TrackerLink[] = arr(f.issuelinks).flatMap((l): TrackerLink[] => {
    const o = obj(l);
    const type = obj(o.type);
    const inward = obj(o.inwardIssue);
    const outward = obj(o.outwardIssue);
    const isBlocks = /block/i.test(str(type.name));
    if (!isBlocks) return [];
    const other = inward.key ? inward : outward;
    if (!other.key) return [];
    const st = obj(obj(other.fields).status);
    return [{ relation: inward.key ? 'blocked-by' : 'blocks', key: str(other.key), status: str(st.name), statusCategory: str(obj(st.statusCategory).key) || undefined } as TrackerLink];
  });
  const status = str(obj(f.status).name) || str(f.status);
  const issue: TrackerIssue = {
    key,
    project: str(obj(f.project).key) || key.replace(/-\d+$/, ''),
    summary: str(f.summary),
    status,
    ...(str(obj(obj(f.status).statusCategory).key) ? { statusCategory: str(obj(obj(f.status).statusCategory).key) } : {}),
    ...(priority ? { priority } : {}),
    ...(str(obj(f.issuetype).name) ? { issueType: str(obj(f.issuetype).name) } : {}),
    priorityRank: priorityRank(priority, pos >= 0 ? pos : undefined, ctx.priorities?.length),
    labels: arr(f.labels).map(str).filter(Boolean),
    flagged: isFlagged(f),
    reporter: personName(f.reporter),
    reporterIsMe: isMe(f.reporter, ctx.me),
    ...(personName(f.assignee) ? { assigned: true } : {}),
    comments,
    links,
    changes: history ? changesByOthers(history, key, ctx.me, ctx.now ? ctx.now - CHANGE_WINDOW_DAYS * DAY_MS : 0) : [],
    createdAt: time(f.created),
    updatedAt: time(f.updated),
  };
  if (history && ctx.lifecycle) {
    // S4: the backward moves of the last two weeks, each with the reason nearest to it (a comment, a flag, or a linked blocker)
    const moves = backwardMoves(history, key, { me: ctx.me, lifecycle: ctx.lifecycle, sinceMs: ctx.now ? ctx.now - CHANGE_WINDOW_DAYS * DAY_MS : 0 });
    if (moves.length > 0) {
      const flags = flagsIn(history);
      const blocker = blockedReason(issue);
      issue.moves = moves.map((m) => {
        const reason = nearestReason(m, { comments, flags, ...(blocker ? { blocker } : {}) });
        return reason ? { ...m, reason } : m;
      });
      issue.lastMineAt = lastActionByMe(history, comments, ctx.me);
    }
  }
  return issue;
}

// ---- classifying -----------------------------------------------------------------------------------------------------------

const isDone = (i: TrackerIssue): boolean => i.statusCategory === 'done' || DONE_RE.test(i.status.trim());

/** Waiting in a refinement stage: the lifecycle's Refine-by-Devs or PO-check marker, and not yet Backlog ready. */
export function inRefinement(i: TrackerIssue, lc: PoLifecycleConfig): boolean {
  if (isDone(i)) return false;
  const marks = lc.mode === 'statuses' ? [i.status] : i.labels;
  const has = (w: string) => marks.some((m) => m.toLowerCase() === w.toLowerCase());
  return !has(lc.backlogReady) && (has(lc.refineByDevs) || has(lc.poCheck));
}

/** Why the ticket is blocked, in a plain line; undefined when it is not. */
export function blockedReason(i: TrackerIssue): string | undefined {
  const by = i.links.find((l) => l.relation === 'blocked-by' && l.statusCategory !== 'done' && !DONE_RE.test(l.status.trim()));
  if (by) return `Blocked by ${by.key}${by.status ? ` (${by.status})` : ''}`;
  if (i.labels.some((l) => /^blocked$/i.test(l))) return 'Marked as blocked';
  if (i.flagged) return 'Flagged as an impediment';
  return undefined;
}

/** Pill and tone of a Needs you kind (the closed set of 13, pill.ts). */
export const pillOf = (k: NeedsYouKind): { pill: TrackerPill; tone: TrackerTone } => pillOfKind(k);

/**
 * The reasons a ticket needs the PO now, most urgent first. A reason clears the moment its condition ends: the ticket is touched (stale),
 * unblocked (blocked), the change is kept or reverted (changed), the PO replies (comment, question), it leaves Pending.
 */
export function reasonsFor(i: TrackerIssue, ctx: TrackerContext): { kind: NeedsYouKind; detail: string; since: number }[] {
  if (isDone(i)) return [];
  const out: { kind: NeedsYouKind; detail: string; since: number }[] = [];
  if (/^pending$/i.test(i.status.trim())) out.push({ kind: 'pending', detail: 'Moved to Pending', since: i.updatedAt });
  const why = blockedReason(i);
  if (why) out.push({ kind: 'blocked', detail: why, since: i.updatedAt });
  const back = latestMoveBack(i, ctx);
  if (back) out.push({ kind: 'moved-back', detail: moveLine(back), since: back.at });
  const lastMine = Math.max(0, ...i.comments.filter((c) => c.byMe).map((c) => c.at));
  const unanswered = i.comments.filter((c) => !c.byMe && c.at > Math.max(lastMine, ctx.acknowledgedAt?.(i.key) ?? 0));
  const question = unanswered.find((c) => c.mentionsMe || /\?\s*$/.test(c.body.trim()));
  if (question) out.push({ kind: 'developer-question', detail: `${question.author} asked a question`, since: question.at });
  const unkept = i.changes.filter((c) => !ctx.changeKept(i.key, c.id) && c.at > (ctx.leftOf?.(i.key)?.at ?? 0));
  const changes = unkept.filter((c) => c.field !== 'priority');
  const priorityChanges = unkept.filter((c) => c.field === 'priority');
  if (priorityChanges.length > 0) out.push({ kind: 'priority-changed', detail: `${priorityChanges[0]!.by} changed the priority to ${priorityChanges[0]!.after || 'none'}`, since: Math.min(...priorityChanges.map((c) => c.at)) });
  if (changes.length > 0) {
    const first = changes[0]!;
    out.push({ kind: 'changed', detail: `${first.by} changed the ${first.field}${changes.length > 1 ? ` (and ${changes.length - 1} more)` : ''}`, since: Math.min(...changes.map((c) => c.at)) });
  }
  // The developers' technical refinement, posted by J.O.B.S, is the PO's
  // to read; it stands until the PO marks it Ready (or answers it), or a developer picks the ticket up (assigned, or started).
  const refinedBy = unanswered.filter((c) => TECH_REFINEMENT_RE.test(c.body)).pop();
  const pickedUp = i.assigned === true || (i.statusCategory !== undefined && i.statusCategory !== 'new');
  if (refinedBy && !pickedUp && !inRefinement(i, ctx.lifecycle)) out.push({ kind: 'refined', detail: `Refined by ${refinedBy.author || 'the developers'}: read it, then Mark as Ready`, since: refinedBy.at });
  const others = unanswered.filter((c) => c !== question && !(refinedBy && TECH_REFINEMENT_RE.test(c.body)));
  if (others.length > 0) out.push({ kind: 'comment', detail: `${others.length} new comment${others.length === 1 ? '' : 's'}`, since: Math.min(...others.map((c) => c.at)) });
  if (i.flagged && !why) out.push({ kind: 'flag', detail: 'Flagged', since: i.updatedAt });
  if (inRefinement(i, ctx.lifecycle) && i.updatedAt > 0) {
    const days = Math.floor((ctx.now - i.updatedAt) / DAY_MS);
    if (days > ctx.staleDays) out.push({ kind: 'stale', detail: `${days} days untouched`, since: i.updatedAt });
  }
  return out;
}

/** The latest backward move that still needs the PO: not resolved (kept), not answered by the PO's own later comment or change, not acknowledged. Older moves are history. */
export function latestMoveBack(i: TrackerIssue, ctx: Pick<TrackerContext, 'changeKept' | 'acknowledgedAt'>): NonNullable<TrackerIssue['moves']>[number] | undefined {
  const m = i.moves?.[i.moves.length - 1];
  if (!m) return undefined;
  if (ctx.changeKept(i.key, m.id) || m.at <= (i.lastMineAt ?? 0) || m.at <= (ctx.acknowledgedAt?.(i.key) ?? 0)) return undefined;
  return m;
}

/** One row per ticket: its most urgent reason leads and the rest ride along as `also`. */
export function classifyIssue(i: TrackerIssue, ctx: TrackerContext): TrackerItem | undefined {
  const left = ctx.leftOf?.(i.key);
  const reasons = reasonsFor(i, ctx).filter((r) => !leftHides(r, left));
  const lead = reasons[0];
  if (!lead) return undefined;
  const back = reasons.some((r) => r.kind === 'moved-back') ? latestMoveBack(i, ctx) : undefined;
  const blocked = blockedReason(i);
  const blockerKey = i.links.find((l) => l.relation === 'blocked-by' && l.statusCategory !== 'done' && !DONE_RE.test(l.status.trim()))?.key;
  // the closed pill set holds: a moved-back story is Unblock when a blocker is linked or it is flagged, else Decide
  const { pill, tone } = lead.kind === 'moved-back' && blocked ? { pill: 'Unblock' as TrackerPill, tone: 'red' as TrackerTone } : pillOf(lead.kind);
  return {
    id: `needs-you:${i.key}`,
    group: 'needs-you',
    kind: lead.kind,
    key: i.key,
    project: i.project,
    title: i.summary,
    pill,
    tone,
    detail: lead.detail,
    priority: i.priorityRank,
    since: lead.since,
    updatedAt: i.updatedAt,
    ...(reasons.length > 1 ? { also: reasons.slice(1).map((r) => r.kind) } : {}),
    ...(back ? { movedBack: { ...back, ...(blocked ? { blocked: true } : {}), ...(blockerKey ? { blockerKey } : {}) } } : {}),
  };
}

// ---- the port ------------------------------------------------------------------------------------------------------------------

/** What the source needs from Jira: a subset of `JiraPort`, so a test passes `FakeJira`. */
export type TrackerJiraPort = Pick<JiraPort, 'searchAll'> & Partial<Pick<JiraPort, 'history' | 'priorities'>>;

export interface JiraFetchInput {
  jira: TrackerJiraPort;
  projects: readonly string[];
  /** Tickets created through J.O.B.S (the creation book), always in scope. */
  createdKeys?: readonly string[];
  ctx: TrackerContext;
  /** How many tickets to read at most (default 100). */
  max?: number;
}

/** Reads the PO's tickets (and each one's changelog, when the port has it) and returns their Needs you rows. */
export async function fetchJiraItems(input: JiraFetchInput): Promise<{ items: TrackerItem[]; issues: TrackerIssue[] }> {
  const jql = scopeJql(input.projects, input.ctx.me, input.createdKeys);
  if (!jql) return { items: [], issues: [] };
  const raws = await input.jira.searchAll({ jql, fields: TRACKER_FIELDS }, input.max ?? 100);
  const issues: TrackerIssue[] = [];
  for (const raw of raws) {
    const first = normalizeIssue(raw, input.ctx);
    let history: unknown;
    if (input.jira.history && first.updatedAt > 0) {
      try {
        history = await input.jira.history(first.key);
      } catch {
        history = undefined; // no changelog this time: the ticket still shows by its other reasons
      }
    }
    issues.push(history ? normalizeIssue(raw, input.ctx, history) : first);
  }
  const items = issues.map((i) => classifyIssue(i, input.ctx)).filter((x): x is TrackerItem => !!x);
  return { items, issues };
}

export { NEEDS_YOU_KINDS };
