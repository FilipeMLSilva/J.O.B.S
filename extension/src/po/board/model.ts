// The Board's model (the PO lifecycle as five columns). Pure and `vscode`-free: a test passes fakes.
//
//   Drafts            local drafts the person is still writing (the S2/S3 store); "Gaps n of m", or "Agent drafting" while an agent writes one
//   PO check          local drafts that are complete ("Draft ready"): Check opens the Create flow, Create in Jira moves it to Refining
//   Refining          tickets in the project's backlog (not in a sprint, not started) with neither lifecycle label
//   Refined             no Refine by Devs tag, not Ready yet (the PO reads the developers' refinement); no PO check stage unless its label is set
//   Backlog ready     the `backlog-ready` label (a status, in statuses mode)
//

import type { JiraPort, JiraRawIssue } from '../../jira/types.js';
import type { BatchDraft, PoLifecycleConfig } from '../actions/types.js';
import { bucketJql } from '../cockpit/counts.js';

export const BOARD_COLUMNS = ['drafts', 'poCheck', 'refining', 'readyForCheck', 'backlogReady'] as const;
export type BoardColumnId = (typeof BOARD_COLUMNS)[number];

export interface BoardColumnInfo {
  id: BoardColumnId;
  title: string;
  /** The one line under the coloured bar. */
  explains: string;
  tone: 'grey' | 'yellow' | 'blue' | 'green' | 'purple';
  /** In Jira (a ticket) or on this machine (a draft). */
  where: 'local' | 'jira';
}

export const COLUMN_INFO: Readonly<Record<BoardColumnId, BoardColumnInfo>> = {
  drafts: { id: 'drafts', title: 'Drafts', explains: 'Yours, still being written. Not in Jira yet.', tone: 'grey', where: 'local' },
  poCheck: { id: 'poCheck', title: 'Ready to create', explains: 'Drafted and complete. Create it: it goes to the developers to refine.', tone: 'yellow', where: 'local' },
  refining: { id: 'refining', title: 'Refine by Devs', explains: 'In Jira, tagged for the developers to refine technically.', tone: 'blue', where: 'jira' },
  readyForCheck: { id: 'readyForCheck', title: 'Refined', explains: 'The developers refined it. Read it, then Mark as Ready.', tone: 'purple', where: 'jira' },
  backlogReady: { id: 'backlogReady', title: 'Ready', explains: "Ready for development: the board's Ready column.", tone: 'green', where: 'jira' },
};

/** The paragraph under the columns (frame `v23-w-board`): what the lifecycle is, what the tag means, what a ticket without it counts as. */
export const BOARD_LIFECYCLE = 'The PO lifecycle, creation to ready: you write the story in full and create it, and it goes to the developers (the Refine by Devs tag; Dev mode lists it as needing refinement). Their technical refinement takes the tag off and tells you: read it, then Mark as Ready, which moves it to the board\'s Ready column. A developer may also pick it up straight away.';
export const BOARD_FOOTER = 'Drafts are the PO\'s own and not in Jira yet. Refine by Devs, Refined and Ready are tickets in Jira, in the backlog.';

export interface BoardCard {
  /** Ticket key, or the draft number ("Ticket #7"). */
  key: string;
  title: string;
  project: string;
  column: BoardColumnId;
  /** A draft on this machine (nothing to read from Jira). */
  local?: boolean;
  assignee?: string;
  epic?: { key: string; summary?: string };
  labels: string[];
  components: string[];
  /** Refining: carries the Refine by Devs tag. */
  tagged?: boolean;
  /** Drafts: how many points are still open ("Gaps 2"); or an agent is writing it. */
  gaps?: number;
  /** The most gaps the draft has had open at once, when kept: the pill says "Gaps 1 of 2". */
  gapsTotal?: number;
  agentDrafting?: boolean;
  /** PO check: "Draft ready" (or a refused create). */
  draftReady?: boolean;
  refused?: string;
  status?: string;
  /** A story that moved backwards, from the stage it came from ("Moved back from Backlog ready"). */
  movedBackFrom?: string;
  updatedAt?: number;
}

// ---- the queries (shared with the Overview) ----------------------------------------------------------------------------------

/** The Backlog-ready query. The Overview's Ready tile counts it, the Board's column lists it: ONE function. */
export const readyJql = (project: string, lc: PoLifecycleConfig): string | undefined => bucketJql(project, 'ready', lc);

/** Tickets that are still in the backlog and not Ready: Refine by Devs and Refined. Not in a sprint (the PO's backlog, not the team's board). */
export function openJql(project: string, lc: PoLifecycleConfig): string | undefined {
  const base = bucketJql(project, 'backlog', lc);
  return base ? `${base} AND sprint is EMPTY ORDER BY updated DESC` : undefined;
}

export const BOARD_FIELDS = ['summary', 'status', 'labels', 'components', 'assignee', 'parent', 'issuetype', 'updated'] as const;
const BOARD_MAX = 200;

// ---- the Jira side -------------------------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

export interface BoardIssue {
  key: string;
  title: string;
  project: string;
  status: string;
  statusCategory?: string;
  labels: string[];
  components: string[];
  assignee?: string;
  epicKey?: string;
  epicSummary?: string;
  issueType?: string;
  updatedAt: number;
}

/** A raw Jira issue -> what the board needs. The epic comes from `parent` (an epic as parent) or from the Epic Link custom field when its id is known. */
export function normaliseBoardIssue(raw: JiraRawIssue, epicFieldId?: string): BoardIssue {
  const f = obj(raw.fields);
  const key = str(raw.key);
  const parent = obj(f.parent);
  const parentIsEpic = /epic/i.test(str(obj(obj(parent.fields).issuetype).name)) || (!!str(parent.key) && !str(obj(obj(parent.fields).issuetype).name));
  const link = epicFieldId ? str(f[epicFieldId]) : '';
  const epicKey = link || (parentIsEpic ? str(parent.key) : '');
  const assignee = str(obj(f.assignee).displayName) || str(obj(f.assignee).name);
  const t = Date.parse(str(f.updated));
  return {
    key,
    title: str(f.summary),
    project: str(obj(f.project).key) || key.replace(/-\d+$/, ''),
    status: str(obj(f.status).name),
    ...(str(obj(obj(f.status).statusCategory).key) ? { statusCategory: str(obj(obj(f.status).statusCategory).key) } : {}),
    labels: arr(f.labels).map(str).filter(Boolean),
    components: arr(f.components).map((c) => str(obj(c).name)).filter(Boolean),
    ...(assignee ? { assignee } : {}),
    ...(epicKey ? { epicKey } : {}),
    ...(epicKey && epicKey === str(parent.key) && str(obj(parent.fields).summary) ? { epicSummary: str(obj(parent.fields).summary) } : {}),
    ...(str(obj(f.issuetype).name) ? { issueType: str(obj(f.issuetype).name) } : {}),
    updatedAt: Number.isFinite(t) ? t : 0,
  };
}

/** Which lifecycle column a ticket in the backlog belongs to, by the labels (or by the status, in statuses mode). Backlog ready outranks PO check outranks Refining. */
/** Refine by Devs while tagged; Ready in the board's Ready column (or marked Backlog ready); anything else in the backlog is Refined. */
export function columnOfIssue(i: Pick<BoardIssue, 'labels' | 'status'>, lc: PoLifecycleConfig): 'refining' | 'readyForCheck' | 'backlogReady' {
  const has = (name: string): boolean => !!name && (lc.mode === 'statuses' ? i.status.toLowerCase() === name.toLowerCase() : i.labels.some((l) => l.toLowerCase() === name.toLowerCase()));
  if (has(lc.refineByDevs)) return 'refining';
  if (has(lc.backlogReady) || (lc.readyStatuses ?? []).includes(i.status.trim().toLowerCase())) return 'backlogReady';
  return 'readyForCheck';
}

/** The Refine by Devs tag: the one fact Dev mode's "Needs refinement" follows too. */
export function isRefineTagged(i: Pick<BoardIssue, 'labels' | 'status'>, lc: PoLifecycleConfig): boolean {
  return lc.mode === 'statuses' ? i.status.toLowerCase() === lc.refineByDevs.toLowerCase() : i.labels.some((l) => l.toLowerCase() === lc.refineByDevs.toLowerCase());
}

export interface BoardRead {
  project: string;
  issues: BoardIssue[];
  /** Jira's own totals, which the column counts show (the list is cut at 200). */
  totals: { open: number; ready: number };
  /** Said in words when part of the read failed. */
  problem?: string;
  at: number;
  /** A list was cut at the limit. */
  truncated?: boolean;
}

export type BoardJira = Pick<JiraPort, 'search'> & Partial<Pick<JiraPort, 'fields'>>;

/** One project, read ONCE per call (two searches and the epics' names). Never writes. A failure comes back as `problem`, not as a throw. */
export async function readBoard(d: { jira: BoardJira; project: string; lifecycle: PoLifecycleConfig; now: () => number }): Promise<BoardRead> {
  const out: BoardRead = { project: d.project, issues: [], totals: { open: 0, ready: 0 }, at: d.now() };
  const ready = readyJql(d.project, d.lifecycle);
  const open = openJql(d.project, d.lifecycle);
  if (!ready || !open) return { ...out, problem: `${d.project} is not a valid project key.` };
  let epicField: string | undefined;
  try {
    epicField = (await d.jira.fields?.())?.find((f) => f.name === 'Epic Link')?.id;
  } catch {
    epicField = undefined;
  }
  const fields = epicField ? [...BOARD_FIELDS, epicField] : [...BOARD_FIELDS];
  const page = async (jql: string) => {
    const r = await d.jira.search({ jql, fields, maxResults: BOARD_MAX });
    if (r.total > r.issues.length) out.truncated = true;
    return r;
  };
  try {
    const [o, r] = await Promise.all([page(open), page(ready)]);
    out.totals = { open: o.total, ready: r.total };
    const seen = new Set<string>();
    for (const raw of [...o.issues, ...r.issues]) {
      const i = normaliseBoardIssue(raw, epicField);
      if (!i.key || seen.has(i.key)) continue;
      seen.add(i.key);
      out.issues.push(i);
    }
    // the epics' names, one more small read
    const need = [...new Set(out.issues.filter((i) => i.epicKey && !i.epicSummary).map((i) => i.epicKey!))].filter((k) => /^[A-Z][A-Z0-9_]*-\d{1,9}$/.test(k));
    if (need.length > 0) {
      const names = new Map<string, string>();
      try {
        const e = await d.jira.search({ jql: `key in (${need.join(', ')})`, fields: ['summary'], maxResults: need.length });
        for (const raw of e.issues) names.set(str(raw.key), str(obj(raw.fields).summary));
      } catch {
        // the lane is then titled by the key alone
      }
      for (const i of out.issues) if (i.epicKey && !i.epicSummary && names.get(i.epicKey)) i.epicSummary = names.get(i.epicKey);
    }
  } catch (err) {
    out.problem = `Jira could not be read for ${d.project}: ${err instanceof Error ? err.message : String(err)}`;
  }
  return out;
}

// ---- the cards -------------------------------------------------------------------------------------------------------------------

export interface BoardInput {
  project: string;
  read?: BoardRead;
  /** Every local draft (Ticket #n of a batch too); other projects' are left out. */
  drafts: readonly BatchDraft[];
  lifecycle: PoLifecycleConfig;
  /** Draft numbers an agent is writing right now. */
  agentDrafting?: ReadonlySet<string>;
  /** Tickets that moved backwards (the tracker's `moved-back` items): key -> the stage it came from. */
  movedBack?: ReadonlyMap<string, string>;
}

/** The local drafts of one project as cards: complete ones wait in PO check, the rest are Drafts. Created, dropped and merged ones are not cards. */
export function draftCards(drafts: readonly BatchDraft[], project: string, agent: ReadonlySet<string> = new Set(), lc?: PoLifecycleConfig): BoardCard[] {
  // a draft's own list carries the lifecycle label it WILL get (backlog-ready, refine-by-devs): the card shows the tags the person chose, not the stage
  const stage = lc ? [lc.poCheck, lc.backlogReady, lc.refineByDevs].map((x) => x.toLowerCase()) : [];
  return drafts
    .filter((d) => d.project === project && d.status !== 'created' && d.status !== 'dropped' && d.status !== 'merged')
    .map((d): BoardCard => {
      const complete = (d.status === 'ready' || d.status === 'refused') && !agent.has(d.id);
      const open = d.gaps?.length ?? 0;
      return {
        key: d.id,
        title: d.summary || d.id,
        project,
        column: complete ? 'poCheck' : 'drafts',
        local: true,
        labels: (d.labels ?? []).filter((l) => !stage.includes(l.toLowerCase())),
        components: [...(d.components ?? [])],
        ...(d.epic ? { epic: { key: d.epic } } : {}),
        ...(complete ? { draftReady: true } : {}),
        ...(d.status === 'refused' && d.refusedReason ? { refused: d.refusedReason } : {}),
        ...(!complete && open > 0 ? { gaps: open, ...(Math.max(d.gapsTotal ?? 0, open) >= 2 ? { gapsTotal: Math.max(d.gapsTotal ?? 0, open) } : {}) } : {}),
        ...(agent.has(d.id) ? { agentDrafting: true } : {}),
        updatedAt: d.updatedAt,
      };
    });
}

export function ticketCards(read: BoardRead | undefined, lc: PoLifecycleConfig, movedBack: ReadonlyMap<string, string> = new Map()): BoardCard[] {
  return (read?.issues ?? []).map((i): BoardCard => {
    const column = columnOfIssue(i, lc);
    return {
      key: i.key,
      title: i.title,
      project: i.project,
      column,
      // the stage labels are the column; Refine by Devs is the pill on a Refining card (a chip as well would say it twice)
      labels: i.labels.filter((l) => ![lc.poCheck, lc.backlogReady, ...(column === 'refining' ? [lc.refineByDevs] : [])].some((x) => x.toLowerCase() === l.toLowerCase())),
      components: i.components,
      ...(i.assignee ? { assignee: i.assignee } : {}),
      ...(i.epicKey ? { epic: { key: i.epicKey, ...(i.epicSummary ? { summary: i.epicSummary } : {}) } } : {}),
      ...(column === 'refining' && isRefineTagged(i, lc) ? { tagged: true } : {}),
      status: i.status,
      ...(movedBack.get(i.key) ? { movedBackFrom: movedBack.get(i.key)! } : {}),
      updatedAt: i.updatedAt,
    };
  });
}

export interface BoardModel {
  project: string;
  cards: BoardCard[];
  /** The count each column shows: Jira's total for the Jira columns (the Backlog-ready total IS the Overview's Ready count), the number of cards for the local ones. */
  counts: Record<BoardColumnId, number>;
  problem?: string;
  at?: number;
  truncated?: boolean;
}

export function buildBoard(i: BoardInput): BoardModel {
  const cards = [...draftCards(i.drafts, i.project, i.agentDrafting, i.lifecycle), ...ticketCards(i.read, i.lifecycle, i.movedBack)];
  const n = (c: BoardColumnId): number => cards.filter((x) => x.column === c).length;
  // Jira's totals count the Backlog-ready column exactly as the Overview does; the two other Jira columns share ONE query, so their counts are what was read.
  const counts: Record<BoardColumnId, number> = { drafts: n('drafts'), poCheck: n('poCheck'), refining: n('refining'), readyForCheck: n('readyForCheck'), backlogReady: i.read ? i.read.totals.ready : n('backlogReady') };
  return { project: i.project, cards, counts, ...(i.read?.problem ? { problem: i.read.problem } : {}), ...(i.read ? { at: i.read.at } : {}), ...(i.read?.truncated ? { truncated: true } : {}) };
}

// ---- swimlanes and filters ---------------------------------------------------------------------------------------------------

export type LaneBy = 'epic' | 'assignee' | 'none';

export interface BoardFilter {
  text?: string;
  labels?: readonly string[];
  components?: readonly string[];
  /** undefined = anyone; 'none' = unassigned. */
  assignee?: string;
}

export interface BoardLane {
  id: string;
  title: string;
  /** "6 tickets". */
  sub: string;
  columns: Record<BoardColumnId, BoardCard[]>;
  total: number;
}

const emptyColumns = (): Record<BoardColumnId, BoardCard[]> => ({ drafts: [], poCheck: [], refining: [], readyForCheck: [], backlogReady: [] });

export function matchesFilter(c: BoardCard, f: BoardFilter): boolean {
  const t = (f.text ?? '').trim().toLowerCase();
  if (t && !`${c.key} ${c.title} ${c.assignee ?? ''}`.toLowerCase().includes(t)) return false;
  if (f.labels?.length && !f.labels.every((l) => c.labels.some((x) => x.toLowerCase() === l.toLowerCase()))) return false;
  if (f.components?.length && !f.components.every((l) => c.components.some((x) => x.toLowerCase() === l.toLowerCase()))) return false;
  if (f.assignee) {
    if (f.assignee === 'none') {
      if (c.assignee) return false;
    } else if ((c.assignee ?? '').toLowerCase() !== f.assignee.toLowerCase()) return false;
  }
  return true;
}

/** The people a filter can pick: those who hold a card, sorted. */
export const assigneesOf = (cards: readonly BoardCard[]): string[] => [...new Set(cards.map((c) => c.assignee).filter((a): a is string => !!a))].sort((a, b) => a.localeCompare(b));

/** The lanes: by Epic ("SHOP-9 · Guest checkout" and "No epic"), by Assignee ("Unassigned") or one lane. Empty lanes are not drawn; the cards keep their order within a column (most recently touched first). */
export function layoutBoard(cards: readonly BoardCard[], by: LaneBy, f: BoardFilter = {}): BoardLane[] {
  const shown = cards.filter((c) => matchesFilter(c, f)).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.key.localeCompare(b.key, undefined, { numeric: true }));
  const lanes = new Map<string, BoardLane>();
  const put = (id: string, title: string, c: BoardCard): void => {
    let l = lanes.get(id);
    if (!l) lanes.set(id, (l = { id, title, sub: '', columns: emptyColumns(), total: 0 }));
    else if (title.length > l.title.length) l.title = title; // a local draft knows only the epic's key; a ticket under it knows its name too
    l.columns[c.column].push(c);
    l.total += 1;
  };
  for (const c of shown) {
    if (by === 'none') put('all', 'All tickets', c);
    else if (by === 'epic') put(c.epic ? `epic:${c.epic.key}` : 'epic:none', c.epic ? `${c.epic.key}${c.epic.summary ? ` · ${c.epic.summary}` : ''}` : 'No epic', c);
    else put(c.assignee ? `who:${c.assignee}` : 'who:none', c.assignee ?? 'Unassigned', c);
  }
  const list = [...lanes.values()];
  for (const l of list) l.sub = `${l.total} ticket${l.total === 1 ? '' : 's'}`;
  // the "none" lane last; the others by how many tickets they hold (the busiest first, as in the frame), then by title, so a redraw never shuffles them
  return list.sort((a, b) => (/:none$/.test(a.id) ? 1 : 0) - (/:none$/.test(b.id) ? 1 : 0) || b.total - a.total || a.title.localeCompare(b.title, undefined, { numeric: true }));
}
