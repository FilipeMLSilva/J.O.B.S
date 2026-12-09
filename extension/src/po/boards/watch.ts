// The boards PO mode always watches. Each watched board is read the way Jira draws it (its configuration, its saved filter, its
// columns) and every column is mapped to the five stages (stages.ts), so every board reads Backlog -> Ready -> In Progress -> In Review -> Done whatever its
// words. Reads go one board at a time with a pause between them: every board each minute while the window has focus, every 30 minutes while it does not, the
// board the person opened first. A 429 waits what Jira asked (at least a minute) before the next read. What moved since the last read is marked for 10 minutes.
// Pure and `vscode`-free: cockpit/wire.ts gives it the Jira client and the settings.

import { forTicket, projectMap } from '../../projects/projects.js';
import type { JiraBoardRef, JiraReadPort, JiraRawIssue } from '../../jira/types.js';
import { pickBoard } from '../../inbox/board.js';
import { flagFieldId, isFlagged } from '../../jira/flag.js';
import { teamFieldId, teamOf } from '../../jira/team.js';
import { ignoreMatcher, ticketFilterItem } from '../../viewers/filter.js';
import { RateLimitError } from '../../inbox/feedTypes.js';
import type { PoLifecycleConfig } from '../actions/types.js';
import { columnOfIssue, isRefineTagged, normaliseBoardIssue, type BoardIssue } from '../board/model.js';
import { CANON_STAGES, mapColumns, stageOfStatus, type CanonStage, type StageMap, type StatusCategory } from './stages.js';

export const WATCH_FOCUSED_MS = 60_000;
export const WATCH_UNFOCUSED_MS = 30 * 60_000;
/** A board the person is not looking at is read every 5 minutes while focused (the open one each minute). */
export const WATCH_BACKGROUND_MS = 5 * 60_000;
/** A board's columns change rarely: read again after this long (or on reset, Refresh of the settings). */
export const BOARD_CONFIG_TTL_MS = 30 * 60_000;
/** The pause between two board reads (never two at once). */
export const WATCH_GAP_MS = 2_000;
/** How long a card stays marked as changed. */
export const CHANGED_FOR_MS = 10 * 60_000;
/** Done is the last two weeks (a board's Done column holds years otherwise). */
export const DONE_DAYS = 14;
export const WATCH_MAX = 300;

export const WATCH_FIELDS = ['summary', 'status', 'labels', 'components', 'assignee', 'parent', 'issuetype', 'updated', 'priority', 'created'] as const;

export interface WatchedBoard {
  id: number;
  name: string;
  /** The project the board was found under ('' when the person named a board no configured project lists). */
  project: string;
  type: string;
}

/** Where a backlog ticket is in the PO lifecycle (the labels, or the statuses in statuses mode). */
export type LifecycleChip = 'refine' | 'poCheck' | 'ready';

export interface WatchCard extends BoardIssue {
  statusId: string;
  stage: CanonStage;
  /** The board column that holds it; none = the board's backlog section (a Scrum board's Backlog). */
  column?: string;
  chip?: LifecycleChip;
  priority?: string;
  /** Marked as changed (new on the board, or moved) since this time. */
  changedAt?: number;
  /** It moved here from that stage (the last read had it there). */
  from?: CanonStage;
  /** When it was created in Jira. */
  createdAt?: number;
  /** Created since the last read (not just new to this board): the card's blue New tag. */
  isNew?: boolean;
  /** Flagged in Jira (an impediment). */
  flagged?: boolean;
  /** Left out by `jobs.po.hiddenTypes` / `hiddenLabels` or `jobs.tickets.ignore`: drawn only after "Show n hidden". */
  hidden?: boolean;
}

export interface BoardSnapshot {
  board: WatchedBoard;
  map: StageMap;
  cards: WatchCard[];
  /** Jira's total (more than `cards` when the read stopped at WATCH_MAX). */
  total: number;
  readAt: number;
  /** Status id -> name, for the columns' drop targets. */
  statusNames: Record<string, string>;
}

export interface BoardState {
  board: WatchedBoard;
  snap?: BoardSnapshot;
  reading: boolean;
  error?: string;
  failedAt?: number;
}

export interface BoardWatchPorts {
  jira: Pick<JiraReadPort, 'boards' | 'boardConfig' | 'statuses' | 'searchAll' | 'boardBacklog' | 'fields' | 'search'>;
  projects(): string[];
  /** `jobs.po.boards`: the board ids the person chose; empty = each project's main board. */
  chosen(): number[];
  /** `jobs.po.stageMap`: per board (id or name), column name -> stage. */
  overrides(board: WatchedBoard): Record<string, string>;
  lifecycle(): PoLifecycleConfig;
  /**
   * `jobs.po.hiddenTypes` / `jobs.po.hiddenLabels`: what the boards leave out. 2.5.5 (the user: one list for both modes): `ignore`, the
   * `jobs.tickets.ignore` patterns (`!team:31415` and the rest), with `me` for `person:me`.
   */
  hidden?(): { types: readonly string[]; labels: readonly string[]; ignore?: readonly string[]; me?: string };
  focused(): boolean;
  now(): number;
  changed(): void;
  trace?(line: string): void;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

/** The board's own tickets: its saved filter (or its project), the statuses on its columns, Done kept to the last two weeks. */
export function watchJql(board: WatchedBoard, cfg: { filterId: string; statusIds: readonly string[] }): string {
  const scope = cfg.filterId ? `filter = ${cfg.filterId}` : board.project ? `project = ${board.project}` : '';
  const parts = [scope, cfg.statusIds.length ? `status in (${cfg.statusIds.join(', ')})` : '', `(statusCategory != Done OR updated >= -${DONE_DAYS}d)`].filter(Boolean);
  return `${parts.join(' AND ')} ORDER BY Rank ASC`;
}

export function chipOf(i: Pick<BoardIssue, 'labels' | 'status'>, lc: PoLifecycleConfig): LifecycleChip | undefined {
  if (isRefineTagged(i, lc)) return 'refine';
  const has = (name: string): boolean => !!name && (lc.mode === 'statuses' ? i.status.toLowerCase() === name.toLowerCase() : i.labels.some((l) => l.toLowerCase() === name.toLowerCase()));
  if (has(lc.backlogReady)) return 'ready';
  // The PO check chip only where a PO check label is set (off by default)
  return has(lc.poCheck) ? 'poCheck' : undefined;
}

/** Marks what is new on the board or moved stage since the last read; keeps a mark that is still fresh. A card that appeared AND was created since the last read (`since`, a minute's slack) is `isNew`. */
export function markChanges(prev: readonly WatchCard[] | undefined, next: WatchCard[], now: number, since?: number): WatchCard[] {
  if (!prev) return next;
  const before = new Map(prev.map((c) => [c.key, c]));
  return next.map((c) => {
    const p = before.get(c.key);
    if (!p) return { ...c, changedAt: now, ...(since !== undefined && c.createdAt !== undefined && c.createdAt >= since - 60_000 ? { isNew: true } : {}) };
    if (p.stage !== c.stage || p.column !== c.column) return { ...c, changedAt: now, from: p.stage };
    if (p.changedAt !== undefined && now - p.changedAt < CHANGED_FOR_MS) return { ...c, changedAt: p.changedAt, ...(p.from ? { from: p.from } : {}), ...(p.isNew ? { isNew: true } : {}) };
    return c;
  });
}

export class BoardWatcher {
  private list: WatchedBoard[] | undefined;
  private states = new Map<number, BoardState>();
  private resolving: Promise<WatchedBoard[]> | undefined;
  /** Bumped by reset(): a list found before it (a read in flight) is not kept. */
  private gen = 0;
  private busy = false;
  private lastReadEnd = 0;
  private holdUntil = 0;
  private categories: Map<string, { name: string; category: StatusCategory | undefined }> | undefined;
  private epicField: string | null | undefined;
  private epicNames = new Map<string, string>();
  private readonly configs = new Map<number, { at: number; cfg: Awaited<ReturnType<NonNullable<BoardWatchPorts['jira']['boardConfig']>>> }>();
  private timer: ReturnType<typeof setInterval> | undefined;
  /** The board the person opened (read first, and again each minute while focused). */
  open: number | undefined;
  error: string | undefined;

  constructor(private readonly p: BoardWatchPorts) {}

  /** Starts the always-on pump (one tick every 5 s decides whether a read is due). */
  start(): void {
    this.timer ??= setInterval(() => void this.pump(), 5_000);
    (this.timer as { unref?: () => void }).unref?.();
    void this.pump();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The settings changed (projects, boards, stage names): the list is found again and every board read again. */
  reset(): void {
    this.gen++;
    this.list = undefined;
    this.resolving = undefined;
    this.states.clear();
    this.configs.clear();
    this.p.changed();
    void this.pump();
  }

  /** Lays reads in place without Jira (the UI harness, tests). */
  seed(states: readonly BoardState[]): void {
    this.list = states.map((x) => x.board);
    for (const x of states) this.states.set(x.board.id, x);
  }

  /** Puts the boards in this order (the person dragged one), keeping their reads; ids not listed keep their place at the end. */
  reorder(ids: readonly number[]): void {
    if (!this.list) return;
    const rank = new Map(ids.map((id, i) => [id, i]));
    this.list = [...this.list].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
    this.p.changed();
  }

  boards(): BoardState[] {
    return (this.list ?? []).map((b) => this.states.get(b.id) ?? { board: b, reading: false });
  }

  /** The statuses (lower case) of every watched board's Ready columns, as last read. */
  readyStatuses(): Set<string> {
    const out = new Set<string>();
    for (const s of this.states.values()) {
      const snap = s.snap;
      if (!snap) continue;
      for (const c of snap.map.columns) if (c.stage === 'ready') for (const id of c.statusIds) out.add((snap.statusNames[id] ?? '').trim().toLowerCase());
    }
    out.delete('');
    return out;
  }

  /**
   * Where Mark as Ready takes this ticket: `already` when its card is in a Ready column (or later), else the
   * first status of its board's first Ready column. Undefined when no watched board has the ticket or a Ready column (then the Backlog ready mark stands in).
   */
  readyMove(key: string): { already: true } | { already: false; to: string } | undefined {
    for (const s of this.states.values()) {
      const snap = s.snap;
      const card = snap?.cards.find((c) => c.key.toUpperCase() === key.toUpperCase());
      if (!snap || !card) continue;
      if (card.stage !== 'backlog') return { already: true };
      const col = snap.map.columns.find((c) => c.stage === 'ready' && c.statusIds.length);
      const to = col ? snap.statusNames[col.statusIds[0]!] : undefined;
      return to ? { already: false, to } : undefined;
    }
    return undefined;
  }

  state(id: number): BoardState | undefined {
    return this.boards().find((s) => s.board.id === id);
  }

  get resolved(): boolean {
    return this.list !== undefined;
  }

  /** Every board of the configured projects (for "Watch another board"). */
  async available(): Promise<WatchedBoard[]> {
    const out: WatchedBoard[] = [];
    for (const project of this.p.projects()) {
      const refs = (await this.p.jira.boards?.(project).catch(() => [] as JiraBoardRef[])) ?? [];
      for (const r of refs) if (!out.some((b) => b.id === r.id)) out.push({ id: r.id, name: r.name, project, type: r.type });
    }
    return out;
  }

  private async resolve(): Promise<WatchedBoard[]> {
    if (this.list) return this.list;
    const gen = this.gen;
    this.resolving ??= (async () => {
      const chosen = this.p.chosen().filter((n) => Number.isInteger(n) && n > 0);
      const out: WatchedBoard[] = [];
      const found: WatchedBoard[] = [];
      for (const project of this.p.projects()) {
        let refs: JiraBoardRef[] = [];
        try {
          refs = (await this.p.jira.boards?.(project)) ?? [];
        } catch (err) {
          this.p.trace?.(`[jobs-po] boards of ${project}: ${err instanceof Error ? err.message : String(err)}`);
        }
        for (const r of refs) found.push({ id: r.id, name: r.name, project, type: r.type });
        if (!chosen.length) {
          // The board a project of `jobs.projects` names is its main board.
          const main = pickBoard(refs, projectMap()?.byProjectKey(project)?.board || undefined);
          if (main && !out.some((b) => b.id === main.id)) out.push({ id: main.id, name: main.name, project, type: main.type });
        }
      }
      for (const id of chosen) if (!out.some((b) => b.id === id)) out.push(found.find((b) => b.id === id) ?? { id, name: `Board ${id}`, project: '', type: '' });
      if (gen === this.gen) {
        this.list = out;
        this.resolving = undefined;
      }
      return out;
    })();
    return this.resolving;
  }

  /** The next board whose read is due: the open one first, then the oldest read. */
  private due(now: number): WatchedBoard | undefined {
    const every = (b: WatchedBoard): number => (!this.p.focused() ? WATCH_UNFOCUSED_MS : b.id === this.open ? WATCH_FOCUSED_MS : WATCH_BACKGROUND_MS);
    const age = (b: WatchedBoard): number => {
      const s = this.states.get(b.id);
      return s?.snap ? now - s.snap.readAt : s?.failedAt !== undefined ? now - s.failedAt : Infinity;
    };
    const ordered = [...(this.list ?? [])].sort((a, b) => (a.id === this.open ? -1 : b.id === this.open ? 1 : age(b) - age(a)));
    return ordered.find((b) => age(b) >= every(b));
  }

  /** One step of the watch: reads the due board, if any, and nothing while a read runs or Jira asked to wait. */
  async pump(): Promise<void> {
    if (this.busy) return;
    const now = this.p.now();
    if (now < this.holdUntil || now - this.lastReadEnd < WATCH_GAP_MS) return;
    if (!this.p.projects().length && !this.p.chosen().length) return;
    this.busy = true;
    try {
      await this.resolve();
      const b = this.due(this.p.now());
      if (b) await this.readBoard(b);
    } finally {
      this.busy = false;
      this.lastReadEnd = this.p.now();
    }
  }

  /** Reads one board now (Refresh, or opening it); waits for a read in flight. */
  async refresh(id?: number): Promise<void> {
    while (this.busy) await new Promise((r) => setTimeout(r, 50));
    this.busy = true;
    try {
      const list = await this.resolve();
      for (const b of id === undefined ? list : list.filter((x) => x.id === id)) await this.readBoard(b);
    } finally {
      this.busy = false;
      this.lastReadEnd = this.p.now();
    }
  }

  private async statusInfo(): Promise<Map<string, { name: string; category: StatusCategory | undefined }>> {
    if (this.categories) return this.categories;
    const m = new Map<string, { name: string; category: StatusCategory | undefined }>();
    for (const s of (await this.p.jira.statuses?.().catch(() => [])) ?? []) m.set(s.id, { name: s.name, category: s.category === 'new' || s.category === 'indeterminate' || s.category === 'done' ? s.category : undefined });
    if (m.size) this.categories = m;
    return m;
  }

  private async epicFieldId(): Promise<string | undefined> {
    if (this.epicField === undefined) this.epicField = (await this.p.jira.fields?.().catch(() => undefined))?.find((f) => f.name === 'Epic Link')?.id ?? null;
    return this.epicField ?? undefined;
  }

  /** On the board's own Jira (its project's instance), fields and statuses included. */
  private readBoard(b: WatchedBoard): Promise<void> {
    return forTicket(b.project || undefined, () => this.readBoardHere(b));
  }

  private async readBoardHere(b: WatchedBoard): Promise<void> {
    const gen = this.gen;
    const prev = this.states.get(b.id);
    this.states.set(b.id, { ...(prev ?? { board: b }), board: b, reading: true });
    this.p.changed();
    try {
      if (!this.p.jira.boardConfig) throw new Error('this Jira connection cannot read boards');
      const cached = this.configs.get(b.id);
      const cfg = cached && this.p.now() - cached.at < BOARD_CONFIG_TTL_MS ? cached.cfg : await this.p.jira.boardConfig(b.id);
      if (cfg !== cached?.cfg) this.configs.set(b.id, { at: this.p.now(), cfg });
      const info = await this.statusInfo();
      const columns = cfg.columns?.length ? cfg.columns : [{ name: 'Board', statusIds: cfg.statusIds }];
      const ov = this.p.overrides(b);
      const mapped = mapColumns(columns, { category: (id) => info.get(id)?.category, overrides: ov });
      // A Scrum board's backlog section IS its Backlog, whatever column its statuses sit in ("To Do" holds the backlog's tickets and the
      // planned ones alike): its tickets are read from the section, and only what is planned (a sprint) stands in the board's columns.
      const scrum = /scrum/i.test(b.type);
      const map: StageMap = scrum ? { ...mapped, virtualBacklog: true } : mapped;
      const epicField = await this.epicFieldId();
      const flagField = await flagFieldId(this.p.jira);
      const hide = this.p.hidden?.() ?? { types: [], labels: [] };
      const ignore = (hide.ignore ?? []).filter((x) => x.trim());
      // The Team field rides along only when a pattern can use it (`team:`); with none, the team stays unknown and a team: pattern hides nothing.
      const teamField = ignore.length ? await teamFieldId(this.p.jira).catch(() => undefined) : undefined;
      const fields = [...WATCH_FIELDS, ...(epicField ? [epicField] : []), ...(flagField ? [flagField] : []), ...(teamField ? [teamField] : [])];
      const raws: JiraRawIssue[] = await this.p.jira.searchAll({ jql: watchJql(b, cfg), fields }, WATCH_MAX);
      const inBacklog = (scrum || map.virtualBacklog) && this.p.jira.boardBacklog ? new Set(await this.p.jira.boardBacklog(b.id, WATCH_MAX).catch(() => [] as string[])) : new Set<string>();
      const lc = this.p.lifecycle();
      let cards: WatchCard[] = raws.map((raw) => {
        const i = normaliseBoardIssue(raw, epicField);
        const f = obj(raw.fields);
        const statusId = str(obj(f.status).id);
        const col = map.columns.find((c) => c.statusIds.includes(statusId));
        const backlogged = inBacklog.has(i.key);
        const stage: CanonStage = backlogged ? 'backlog' : (stageOfStatus(map, statusId) ?? 'backlog');
        const chip = stage === 'backlog' || stage === 'ready' ? chipOf(i, lc) : undefined;
        const priority = str(obj(f.priority).name);
        const flagged = isFlagged(f, flagField);
        const createdAt = Date.parse(str(f.created));
        return { ...i, statusId, stage, ...(Number.isFinite(createdAt) ? { createdAt } : {}), ...(flagged ? { flagged: true } : {}), ...(col && !backlogged ? { column: col.name } : {}), ...(chip ? { chip } : {}), ...(priority ? { priority } : {}) };
      });
      // The ticket ignore patterns hide here too (one list for both modes): the card waits behind "Show n hidden", never gone.
      if (ignore.length) {
        const m = ignoreMatcher(ignore, { me: hide.me ?? '' });
        const teams = new Map(raws.map((raw) => [str(raw.key), teamField ? (teamOf(obj(raw.fields)[teamField]) ?? null) : undefined] as const));
        cards = cards.map((c) => {
          const team = teams.get(c.key);
          const item = ticketFilterItem({ key: c.key, summary: c.title, status: c.status, assignee: c.assignee ?? null, labels: c.labels, components: c.components, ...(c.issueType ? { type: c.issueType } : {}), ...(team !== undefined ? { team } : {}) });
          return m.matches(item) ? { ...c, hidden: true } : c;
        });
      }
      // What the person asked the boards to leave out (an issue type such as Epic, a label); the epics still name their swimlanes
      const types = new Set(hide.types.map((t) => t.trim().toLowerCase()).filter(Boolean));
      const labels = new Set(hide.labels.map((t) => t.trim().toLowerCase()).filter(Boolean));
      if (types.size || labels.size) cards = cards.map((c) => (types.has((c.issueType ?? '').toLowerCase()) || c.labels.some((l) => labels.has(l.toLowerCase())) ? { ...c, hidden: true } : c));
      await this.nameEpics(cards);
      cards = cards.map((c) => (c.epicKey && !c.epicSummary && this.epicNames.has(c.epicKey) ? { ...c, epicSummary: this.epicNames.get(c.epicKey)! } : c));
      cards = markChanges(prev?.snap?.cards, cards, this.p.now(), prev?.snap?.readAt);
      const statusNames: Record<string, string> = {};
      for (const c of map.columns) for (const id of c.statusIds) statusNames[id] = info.get(id)?.name ?? id;
      if (gen !== this.gen) return;
      this.states.set(b.id, { board: b, reading: false, snap: { board: b, map, cards, total: Math.max(raws.length, cards.length), readAt: this.p.now(), statusNames } });
      this.p.trace?.(`[jobs-po] watched ${b.name}: ${cards.length} tickets (${CANON_STAGES.map((s) => `${s} ${cards.filter((c) => c.stage === s).length}`).join(', ')})`);
    } catch (err) {
      if (gen !== this.gen) return;
      if (err instanceof RateLimitError) this.holdUntil = this.p.now() + Math.max(60_000, err.retryAfterMs ?? 0);
      const message = err instanceof RateLimitError ? 'Jira asked to slow down (HTTP 429): the next read waits a minute.' : err instanceof Error ? err.message : String(err);
      this.states.set(b.id, { board: b, reading: false, ...(prev?.snap ? { snap: prev.snap } : {}), error: message, failedAt: this.p.now() });
    }
    this.p.changed();
  }

  /** The epics' names (one search for those not known yet; a failure leaves the keys). */
  private async nameEpics(cards: readonly WatchCard[]): Promise<void> {
    const missing = [...new Set(cards.filter((c) => c.epicKey && !c.epicSummary && !this.epicNames.has(c.epicKey)).map((c) => c.epicKey!))].slice(0, 100);
    for (const c of cards) if (c.epicKey && c.epicSummary) this.epicNames.set(c.epicKey, c.epicSummary);
    if (!missing.length) return;
    try {
      const page = await this.p.jira.search({ jql: `key in (${missing.join(', ')})`, fields: ['summary'], maxResults: missing.length });
      for (const raw of page.issues) this.epicNames.set(str(raw.key), str(obj(raw.fields).summary));
    } catch {
      /* the swimlane says the key */
    }
  }

  /** Lays a move over the last read at once (the drop shows where it went before Jira is read again). */
  moved(boardId: number, key: string, to: { stage: CanonStage; column?: string; status?: string; statusId?: string }): void {
    const s = this.states.get(boardId);
    if (!s?.snap) return;
    const cards = s.snap.cards.map((c) => (c.key === key ? { ...c, stage: to.stage, ...(to.column ? { column: to.column } : {}), ...(to.column === undefined ? { column: undefined } : {}), ...(to.status ? { status: to.status } : {}), ...(to.statusId ? { statusId: to.statusId } : {}), changedAt: this.p.now(), from: c.stage } : c));
    this.states.set(boardId, { ...s, snap: { ...s.snap, cards } });
    this.p.changed();
  }

  card(key: string): { board: WatchedBoard; card: WatchCard; snap: BoardSnapshot } | undefined {
    for (const s of this.states.values()) {
      const card = s.snap?.cards.find((c) => c.key === key);
      if (card) return { board: s.board, card, snap: s.snap! };
    }
    return undefined;
  }
}
