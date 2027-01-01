// The cockpit's view model: what the queue pane lists, how the filter tabs and the command box narrow it, what the
// top bar says, and the one freshness line. Pure of the editor (`vscode`-free) so the rules are testable and the renderer is dumb.

import { filterItems, type FilterItem } from '../viewers/filter.js';
import { freshness, type FreshnessView, type RefreshState } from '../viewers/refresh.js';
import type { Group, Queue, QueueItem, StateId, Tone } from '../queue/states.js';

export type QueueFilter = 'all' | 'tickets' | 'prs' | 'backlog';

export const FILTERS: readonly { id: QueueFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'tickets', label: 'Tickets' },
  { id: 'prs', label: 'PRs' },
  { id: 'backlog', label: 'Backlog' },
];

export const GROUP_LABEL: Readonly<Record<Group, string>> = { itsm: 'ITSM', 'needs-you': 'Needs you', running: 'Running', watching: 'Watching', ready: 'Ready', backlog: 'Backlog' };
export const GROUP_ORDER: readonly Group[] = ['itsm', 'needs-you', 'running', 'watching', 'ready', 'backlog'];

/** Tickets: a ticket, its run, an ad-hoc chat that is not a PR, a Jira question. PRs: a pull request and an agent dispatched on one. Backlog: the grey group. */
export function matchesFilter(item: QueueItem, f: QueueFilter): boolean {
  // An ITSM item is a ticket to the tabs, wherever its counterpart's PRs are drawn: All and Tickets show it, PRs and Backlog do not.
  if (item.group === 'itsm') return f === 'all' || f === 'tickets';
  switch (f) {
    case 'all':
      return true;
    case 'tickets':
      return item.kind === 'ticket' || item.kind === 'branch' || item.kind === 'run' || item.kind === 'adhoc' || item.kind === 'decision' || (item.kind === 'agent' && item.ref.key !== undefined);
    case 'prs':
      return item.kind === 'pr' || item.kind === 'prgroup' || (item.kind === 'agent' && item.ref.number !== undefined);
    case 'backlog':
      // Ready is the backlog's ready part: the Backlog tab shows both.
      return item.group === 'backlog' || item.group === 'ready';
  }
}

export interface QueueView {
  filter: QueueFilter;
  /** The command box text. A leading `>` is a command, not a filter. */
  query: string;
  showIgnored: boolean;
  /** Caveat 5: each PR row's ticket key (by item id), from its title or branch. PRs of one key, two or more, become one group row. */
  prKeys?: Readonly<Record<string, string>>;
}

const GROUP_RANK: Readonly<Record<Group, number>> = { itsm: -1, 'needs-you': 0, running: 1, watching: 2, ready: 3, backlog: 4 };
/** where a collapsed ticket goes, as a whole: Running while any part of it is being worked on, then Needs you, then Watching. */
const PLACE_RANK: Readonly<Record<Group, number>> = { itsm: -1, running: 0, 'needs-you': 1, watching: 2, ready: 3, backlog: 4 };
const TONE_RANK: Readonly<Record<string, number>> = { red: 0, yellow: 1, blue: 2, green: 3, grey: 4 };
export const PR_GROUP_PREFIX = 'group:';

/**
 * the order a group's tags are drawn in, most pressing first (Needs review before Re-review before Reviewed). A state not listed
 * sorts by its group, after the listed ones of that group.
 */
export const STATE_PRIORITY: readonly StateId[] = [
  'blocked',
  'ci-failed',
  'pipelines-stuck',
  'changes-requested',
  'needs-gate',
  'chat-asks',
  'chat-idle',
  'needs-decision',
  'needs-hitl',
  'agent-ready',
  'needs-review',
  're-review',
  'comments-to-address',
  'needs-refinement',
  'dispatched',
  'ongoing',
  'adhoc',
  'pipelines-running',
  'draft-running',
  'waiting-on-ci',
  'waiting-on-reviews',
  'ready-to-merge',
  'reviewed',
  'in-progress-other',
  'draft',
  'backlog',
];
const statePos = (id: StateId): number => {
  const i = STATE_PRIORITY.indexOf(id);
  return i < 0 ? STATE_PRIORITY.length : i;
};

/** A tag of a ticket's PR group: one per state its PRs are in, with how many are in it. */
export interface GroupTag {
  stateId: StateId;
  label: string;
  tone: Tone;
  token: string;
  count: number;
}

const REVIEWABLE: ReadonlySet<StateId> = new Set(['needs-review', 're-review']);

/**
 */
export function groupByTicket(items: readonly QueueItem[], prKeys: Readonly<Record<string, string>> = {}): QueueItem[] {
  const isPrLike = (i: QueueItem): boolean => i.kind === 'pr' || (i.kind === 'agent' && i.ref.number !== undefined);
  const byKey = new Map<string, QueueItem[]>();
  for (const i of items) {
    const k = isPrLike(i) ? prKeys[i.id] : undefined;
    if (k) byKey.set(k, [...(byKey.get(k) ?? []), i]);
  }
  const branchesOf = new Map<string, QueueItem[]>();
  for (const i of items) if (i.kind === 'branch' && i.ref.key) branchesOf.set(i.ref.key.toUpperCase(), [...(branchesOf.get(i.ref.key.toUpperCase()) ?? []), i]);
  for (const k of branchesOf.keys()) if (!byKey.has(k)) byKey.set(k, []);
  // The ticket itself, when its PRs or branches are listed: the work still on branches without a PR is part of the same record.
  const ticketOf = new Map<string, QueueItem>();
  for (const i of items) if (i.kind === 'ticket' && i.ref.key && byKey.has(i.ref.key.toUpperCase())) ticketOf.set(i.ref.key.toUpperCase(), i);
  // The ticket's run rows join its group as children too
  const runsOf = new Map<string, QueueItem[]>();
  for (const i of items) if (i.kind === 'run' && i.ref.key && byKey.has(i.ref.key.toUpperCase())) runsOf.set(i.ref.key.toUpperCase(), [...(runsOf.get(i.ref.key.toUpperCase()) ?? []), i]);
  const reviewAgent = (key: string): QueueItem | undefined =>
    items.find((i) => i.kind === 'agent' && i.ref.number === undefined && i.ref.key?.toUpperCase() === key.toUpperCase() && i.agent === 'review');
  const groups = new Map<string, QueueItem>();
  const absorbed = new Set<string>();
  // The PRs as they stand: one the ticket's review agent is working on (or has finished) shows that, not "Needs review".
  const asReviewed = (p: QueueItem, agent: QueueItem | undefined): QueueItem =>
    agent && (agent.stateId === 'dispatched' || agent.stateId === 'agent-ready') && REVIEWABLE.has(p.stateId) ? { ...p, state: agent.state, stateId: agent.stateId, group: agent.group, tone: agent.tone, token: agent.token, reason: `${agent.reason} (${p.reason})` } : p;
  /** A ticket's ONE pull request under its review: the PR row shows the review, and the review is not a second row. */
  const lone = new Map<string, QueueItem>();
  for (const [key, prsOnly] of byKey) {
    const ticket = ticketOf.get(key.toUpperCase());
    const brs = branchesOf.get(key.toUpperCase()) ?? [];
    const runs = runsOf.get(key.toUpperCase()) ?? [];
    const prs = [...(ticket ? [ticket] : []), ...prsOnly, ...runs, ...brs];
    const agent = reviewAgent(key);
    if (prs.length === 1 && prsOnly.length === 1 && agent) {
      const shown = asReviewed(prsOnly[0]!, agent);
      if (shown !== prsOnly[0]) {
        lone.set(shown.id, shown);
        absorbed.add(agent.id);
      }
    }
    if (prs.length < 2 || (prsOnly.length === 0 && !ticket)) continue;
    const kids = prs
      .map((p) => asReviewed(p, agent))
      .sort((a, b) => PLACE_RANK[a.group] - PLACE_RANK[b.group] || statePos(a.stateId) - statePos(b.stateId) || (TONE_RANK[a.tone] ?? 9) - (TONE_RANK[b.tone] ?? 9));
    const lead = kids[0]!;
    const tags: GroupTag[] = [];
    for (const k of [...kids].sort((a, b) => statePos(a.stateId) - statePos(b.stateId) || GROUP_RANK[a.group] - GROUP_RANK[b.group] || (TONE_RANK[a.tone] ?? 9) - (TONE_RANK[b.tone] ?? 9))) {
      const label = k.kind === 'branch' ? 'Branch without a PR' : k.state;
      const t = tags.find((x) => x.stateId === k.stateId && x.label === label);
      if (t) {
        t.count++;
        if ((TONE_RANK[k.tone] ?? 9) < (TONE_RANK[t.tone] ?? 9)) Object.assign(t, { tone: k.tone, token: k.token });
      } else tags.push({ stateId: k.stateId, label, tone: k.tone, token: k.token, count: 1 });
    }
    const dotMap = new Map<Tone, { tone: Tone; token: string; count: number }>();
    for (const k of kids) {
      const d = dotMap.get(k.tone);
      if (d) d.count++;
      else dotMap.set(k.tone, { tone: k.tone, token: k.token, count: 1 });
    }
    const dots = [...dotMap.values()].sort((a, b) => (TONE_RANK[a.tone] ?? 9) - (TONE_RANK[b.tone] ?? 9));
    const tailOf = (r: string): string => r.toLowerCase().split('/').slice(-2).join('/');
    const repos = new Set([...prsOnly.map((k) => tailOf(k.ref.repo ?? '')), ...brs.map((k) => tailOf(k.ref.repo ?? '')), ...(ticket?.branchRepos ?? []).map(tailOf)].filter(Boolean));
    const base = ticket?.title ?? lead.title;
    const title = base.replace(new RegExp(`^\\s*\\[?${key}\\]?\\s*[-:–]?\\s*`, 'i'), '') || base;
    const nPr = prsOnly.length;
    const nBr = brs.length || (ticket?.branchRepos?.length ?? 0);
    if (agent) absorbed.add(agent.id);
    groups.set(key, {
      ...lead,
      id: `${PR_GROUP_PREFIX}${key}`,
      kind: 'prgroup',
      key,
      title,
      meta: nPr === 0 ? `${nBr} branch${nBr === 1 ? '' : 'es'}, no pull request yet · ${repos.size} repo${repos.size === 1 ? '' : 's'}` : `${nPr} pull request${nPr === 1 ? '' : 's'}${nBr ? ` · ${nBr} branch${nBr === 1 ? '' : 'es'} without one` : ''} · ${repos.size} repo${repos.size === 1 ? '' : 's'}`,
      reason: tags.map((t) => `${t.count} ${t.label.toLowerCase()}`).join(', '),
      ignored: kids.every((k) => k.ignored),
      ref: { key },
      children: kids.filter((k) => k.kind !== 'ticket'),
      ...(ticket ? { ticketRow: ticket } : {}),
      ...(agent ? { reviewId: agent.id } : {}),
      tags,
      dots,
    });
  }
  const out: QueueItem[] = [];
  const placed = new Set<string>();
  for (const i of items) {
    if (absorbed.has(i.id) && i.kind === 'agent' && i.ref.number === undefined) continue;
    const k = isPrLike(i) ? prKeys[i.id] : (i.kind === 'ticket' || i.kind === 'branch' || i.kind === 'run') && i.ref.key && groups.has(i.ref.key.toUpperCase()) ? i.ref.key.toUpperCase() : undefined;
    const g = k ? groups.get(k) : undefined;
    if (!g) {
      out.push(lone.get(i.id) ?? i);
      continue;
    }
    if (placed.has(g.id)) continue;
    placed.add(g.id);
    out.push(g);
  }
  return out;
}

export interface QueueSection {
  group: Group;
  label: string;
  /** Needs you counts the unread weight: the number on the heading. */
  count: number;
  items: QueueItem[];
}

function filterItemOf(i: QueueItem): FilterItem {
  return {
    id: i.id,
    ...(i.ref.key ? { key: i.ref.key } : {}),
    title: `${i.title}${i.chat ? ` ${i.chat}` : ''}`,
    status: i.state,
    ...(i.person ? { person: i.person } : {}),
    ...(i.ref.repo ? { repo: i.ref.repo } : {}),
    ...(i.ref.number !== undefined ? { number: i.ref.number } : {}),
    // An ITSM row's class answers `type:` ("type:incident", `type:"Application Remediation Task"`).
    ...(i.itsm?.className ? { type: i.itsm.className } : {}),
    // A ticket row's issue type, labels, components and team, as PO mode's search has them (a collapsed ticket answers for its own row)
    ...((i.issueType ?? i.ticketRow?.issueType) ? { type: (i.issueType ?? i.ticketRow?.issueType)! } : {}),
    ...((i.labels ?? i.ticketRow?.labels) ? { labels: (i.labels ?? i.ticketRow?.labels)! } : {}),
    ...((i.components ?? i.ticketRow?.components) ? { components: (i.components ?? i.ticketRow?.components)! } : {}),
    ...((i.team ?? i.ticketRow?.team) ? { team: [...new Set([(i.team ?? i.ticketRow?.team)!.name, (i.team ?? i.ticketRow?.team)!.id])] } : {}),
  };
}

export interface VisibleQueue {
  sections: QueueSection[];
  /** Rows hidden by an ignore pattern, for the "Show N ignored" toggle. */
  ignored: number;
  /** An error of the command box's filter syntax, when it has one. */
  queryError?: string;
  /** "N of M" while a query is on. */
  count?: string;
  total: number;
}

/** The sections the queue pane draws: the filter tab, then the command box's query, then the ignore toggle. Nothing is reordered inside a group. */
export function visibleQueue(queue: Queue, v: QueueView): VisibleQueue {
  const byTab = queue.items.filter((i) => matchesFilter(i, v.filter));
  const ignored = byTab.filter((i) => i.ignored).length;
  let rows = v.showIgnored ? byTab : byTab.filter((i) => !i.ignored);
  let queryError: string | undefined;
  let count: string | undefined;
  const q = v.query.trim();
  if (q && !q.startsWith('>')) {
    const result = filterItems(rows.map(filterItemOf), q, {});
    if (result.error) queryError = result.error;
    else {
      const keep = new Set(result.shown);
      const before = rows.length;
      rows = rows.filter((i) => keep.has(i.id));
      count = `${rows.length} of ${before}`;
    }
  }
  // Caveat 5: grouped after the tab and the query, so a query that keeps one PR of a ticket shows that PR, not a group of one.
  const grouped = groupByTicket(rows, v.prKeys);
  // The ITSM section is there only when it has items (every other section always is, as before).
  const sections: QueueSection[] = GROUP_ORDER.filter((g) => (g !== 'itsm' && g !== 'ready') || grouped.some((i) => i.group === g)).map((g) => {
    const items = grouped.filter((i) => i.group === g);
    // a ticket's PR group is ONE item of the section it stands in (one ticket), like every other row.
    return { group: g, label: GROUP_LABEL[g], count: items.filter((i) => !i.ignored).length, items };
  });
  return { sections, ignored, ...(queryError ? { queryError } : {}), ...(count ? { count } : {}), total: rows.length };
}

/** One line for the two sources (pull requests and tickets): the OLDEST update, busy while either runs, failed when either failed. */
export function mergeRefresh(a: RefreshState | undefined, b: RefreshState | undefined, c?: RefreshState): RefreshState {
  const list = [a, b, c].filter((x): x is RefreshState => x !== undefined);
  if (list.length === 0) return { busy: false };
  const times = list.map((s) => s.lastUpdated).filter((t): t is number => t !== undefined);
  const waits = list.map((s) => s.waitUntil).filter((t): t is number => t !== undefined);
  const failed = list.find((s) => s.failed)?.failed;
  return {
    busy: list.some((s) => s.busy),
    ...(times.length === list.length ? { lastUpdated: Math.min(...times) } : {}),
    ...(list.some((s) => s.fromCache) ? { fromCache: true } : {}),
    ...(failed ? { failed } : {}),
    ...(waits.length ? { waitUntil: Math.max(...waits) } : {}),
  };
}

export function freshnessOf(a: RefreshState | undefined, b: RefreshState | undefined, now: number, c?: RefreshState): FreshnessView {
  return freshness(mergeRefresh(a, b, c), now);
}

// ----------------------------------------------------------------------------------------------------------------- the top bar

export type SidecarLamp = 'up' | 'down' | 'unknown';

export interface TopBar {
  mode?: 'dev' | 'po';
  sidecar: SidecarLamp;
  /** The kill switch is on. */
  stopped?: boolean;
  /** why, when J.O.B.S stopped itself (a credit cap); absent after the person's own Stop all. */
  stoppedBy?: string;
  running?: number;
  autonomous: boolean;
  /** The Configuration sheet is open (the top bar shows the crumb back to the queue, the cog is selected). */
  config?: boolean;
  /** How many of the switches autonomy has on (see `autonomyCount`); absent = the old on/off. */
  autonomousCount?: number;
  /** How many switches there are in the mode shown (7 in Dev mode, 6 in PO mode). */
  autonomousTotal?: number;
  /** "12 of 200 credits today". */
  credits?: string;
  /** The same readout as numbers (the credits chip draws "38 / 140" and a small meter). */
  creditsNum?: { used: number; cap?: number };
  /** "41k of 100k tokens (41%)" and whether it is near the cap; `used`/`cap` (tokens) draw "41K / 100K". */
  context?: { text: string; near: boolean; used?: number; cap?: number };
  unread: number;
  /** The tray (the popover under the bell) is open: the bell chip is highlighted. */
  tray?: boolean;
  /** The one banner at the top: Sonnet is the best Claude model the Copilot plan lists (models/claudeTier.ts). Absent once dismissed. */
  modelBanner?: string;
  version: string;
  /** Flow mode (flow/host.ts): whether it is the mode shown, and whether it can be (all the switches; `missing` names those that are off). */
  flow?: { on: boolean; open: boolean; missing: readonly string[] };
}

/**
 * Caveat 3: does a click on a queue row also open the item's chat (and create it, with its job, when it has none)? Only when the person
 * chose it (`jobs.autonomous.skip.openOnClick`) and the kill switch is off; otherwise a click only shows the item and a button starts the work.
 */
export function opensOnClick(setting: unknown, stopped: boolean | undefined): boolean {
  return setting === true && stopped !== true;
}

/** The switches autonomy has, as the last part of `jobs.autonomous.skip.<name>`. The chip and the
 *  Settings summary count them all: the five pipeline questions plus `reviews` (J.O.B.S posts its own verdicts), `decisions` (the agent decides development choices) and `openOnClick` (a click also
 *  opens the chat). The AUTONOMOUS flag (`autonomy/state.ts isAutonomous`, the status bar, the per-action master) means ALL of them too. */
export const AUTONOMY_SKIPS = ['planning', 'validation', 'docs', 'commitPush', 'pr', 'reviews', 'decisions', 'openOnClick'] as const;

/** n of 8: the skip settings that are on, read through `get(name)` (so the model stays free of the editor). The old master switch, with no
 *  skip set, means the five pipeline questions it covered before the other two existed, which shows as 5 of 8. A kill switch (suspended) is the caller's: it passes `() => false`. */
export function autonomyCount(get: (skip: (typeof AUTONOMY_SKIPS)[number]) => boolean | undefined, legacyOn = false): number {
  const n = AUTONOMY_SKIPS.filter((k) => get(k) === true).length;
  return n === 0 && legacyOn ? 5 : n;
}

export function autonomousChip(n: number, total: number = AUTONOMY_SKIPS.length): { text: string; on: boolean } {
  return n <= 0 ? { text: 'Autonomous off', on: false } : n >= total ? { text: 'Autonomous on', on: true } : { text: `Autonomous ${n} of ${total}`, on: false };
}

export const MODE_LABEL: Readonly<Record<'dev' | 'po', string>> = { dev: 'Dev', po: 'PO' };

export function sidecarLabel(s: SidecarLamp): string {
  return s === 'up' ? 'Sidecar up' : s === 'down' ? 'Sidecar down' : 'Sidecar unknown';
}

// ------------------------------------------------------------------------------------------------------------------ narrow form

/** Below this width the screen is the one-column "Focus Stack" (design B): the queue, and the Focus opens over it with a Back button. */
export const NARROW_PX = 760;
