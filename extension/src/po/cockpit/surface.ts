// S1: the PO surface: the state behind the PO cockpit's two regions (the tracker column and the right column: Overview or focus panel), and what its
// clicks do. Free of `vscode`: every source and effect is a port (`PoSurfacePorts`), so the whole surface is driven by fakes in tests and by invented data
// in the E2E rig. cockpit/panel.ts owns the page, the top bar and the message loop; when the mode is PO it asks this for the two regions and hands it the
// clicks (`handle`), which is all the wiring it needs (po/cockpit/wire.ts builds the real ports).
//
// One selection: the row the person clicked is the focus panel's item (`selected` is the tracker row's id). Nothing selected = the Overview, the home.
// A resolved item (reply sent, thumb given, change approved) returns to the Overview and the tracker is read again, so it leaves Needs you.

import type { QueueItem } from '../../queue/states.js';
import { jiraPacer, type JiraPacer } from '../../jira/pacer.js';
import { looksLikeWiki } from '../../cockpit/markdown.js';
import { wikiToMarkdown } from '../../jira/wikiToMarkdown.js';
import type { ItsmStorySeed } from '../../itsm/createStory.js';
import { freshness, type FreshnessView, type RefreshState } from '../../viewers/refresh.js';
import type { PoEvent, ProjectLists } from '../actions/types.js';
import type { PoRefreshResult } from '../refresh.js';
import { hasJiraKey, optionsFor, type PoOption } from '../tracker/options.js';
import { TRACKER_GROUPS, type TrackerGroup, type TrackerItem, type TrackerView } from '../tracker/types.js';
import type { BatchDraft } from '../actions/types.js';
import { renderBatchSource } from '../batch/render.js';
import { shapeOf, type ShapeKind } from '../batch/shape.js';
import { BatchView, type BatchViewPorts } from '../batch/view.js';
import { BoardView, type BoardViewPorts } from '../board/view.js';
import { CreateView, type CreateViewPorts } from '../create/view.js';
import { DRAFT_NUMBER_RE } from '../tracker/creations.js';
import { withLocalDrafts } from '../tracker/model.js';
import type { CreationRecord } from '../tracker/types.js';
import { pillOfKind } from '../tracker/pill.js';
import type { RefineMove, RefinePhase } from '../actions/types.js';
import { runOption, type PoActsPorts } from './acts.js';
import type { ProjectsRead } from './counts.js';
import { getBudgetHub, scopeOf } from '../../budget/hub.js';
import { agoLabel, renderPoFocus, renderPoOverview, renderPoQueue, WATCH_PAGE, type ClassifyListsView } from './render.js';
import { runPlan } from './acts.js';
import type { BoardWatcher, WatchedBoard } from '../boards/watch.js';
import { moveCard, undoMove, UNDO_FOR_MS, type MoveMemo, type MovePorts, type UndoEntry } from '../boards/move.js';
import { renderWatchBoard, renderWatchHome, WATCH_GROUPS, type BoardNeed, type WatchGroup } from '../boards/render.js';
import { CANON_STAGES, type CanonStage } from '../boards/stages.js';
import { RateLimitError } from '../../inbox/feedTypes.js';
import type { DraftedAnswer } from './draftAnswer.js';
import { renderPoAutonomy, type AutonomyPageState } from './autonomyView.js';
import { pendingHub, type PendingHub } from '../pending/hub.js';
import { renderSet, renderTray, withTray } from '../pending/render.js';
import { SET_ACTIONS, type SetAction } from '../pending/setActions.js';
import { PO_TABS, type FilledFromChat, type OverviewProject, type OverviewSort, type PoDetail, type PoResearchPatch, type PoTab, type ReadinessView } from './types.js';

/** The page's acts the PO surface answers (cockpit/render.ts SCRIPT posts them; ui/harness.test.ts checks every `po-` act is in this list). */
export const PO_ACTS = ['po-watch', 'po-classify', 'po-leave-all', 'po-board', 'po-tab', 'po-option', 'po-edit', 'po-group', 'po-more', 'po-sort', 'po-filter', 'po-new', 'po-draft', 'po-draft-save', 'po-draft-flush', 'po-batch', 'po-new-batch', 'po-kids', 'po-research', 'po-autonomy', 'po-pstep', 'po-pending'] as const;
/** Acts the page script handles itself, with no host round trip (the suggestion fills the reply box; a "What's left" chip jumps to its section's field, a Classification picker opens, ticks and applies). */
export const PO_PAGE_ACTS = ['po-suggest', 'po-overview', 'po-tracker', 'po-sort-open', 'po-goto', 'po-pick'] as const;

export interface PoSurfacePorts extends PoActsPorts {
  /** `PoRefresher.refresh()`: the one tracker read. Refuses outside PO mode. */
  refresh(): Promise<PoRefreshResult<TrackerView>>;
  /** The last tracker read (`PoRefresher.view`) and when it finished (`PoRefresher.readAt`). */
  view(): TrackerView | undefined;
  readAt?(): number | undefined;
  detail(item: TrackerItem): Promise<PoDetail | undefined>;
  /** The Overview's counts (the fetch policy is in counts.ts: configured projects only). */
  counts(projects: readonly string[], force: boolean): Promise<ProjectsRead>;
  /** `jobs.po.projects`. */
  projects(): string[];
  /** Asks which Jira projects PO mode follows and saves them in `jobs.po.projects`; the keys, or none when cancelled. */
  pickProjects?(): Promise<string[]>;
  /** The refinement phases J.O.B.S noted for a ticket (`PoStatePort.refinePhases`). */
  refinement?(key: string): RefinePhase[];
  /** The moves between those phases (`PoStatePort.refineTrail`). */
  refinementTrail?(key: string): RefineMove[];
  /** The live research run of a ticket (S5 builds the engine; none yet = nothing is drawn). */
  research?(key: string): PoResearchPatch | undefined;
  /** S5 finish: the Definition of Ready of a ticket or draft (the list under the decision card). */
  readiness?(key: string): Promise<ReadinessView | undefined>;
  /** S5 finish: the researched answer for a developer's question / the reason research found for a story that moved back. */
  answer?(key: string): DraftedAnswer | undefined;
  /** S5 finish: the PO autonomy page (the six switches, Stop all, the log). */
  autonomy?: { page(): AutonomyPageState; stopAll(): Promise<string> };
  events: { subscribe(listener: (e: PoEvent) => void): () => void };
  isCollapsed(group: TrackerGroup): boolean;
  setCollapsed(group: TrackerGroup, collapsed: boolean): void;
  focused(): boolean;
  now(): number;
  /** The page should be drawn again. */
  changed(): void;
  /** S2: the Create template view's ports (the drafts, the project lists, the registry). Absent: no Create view. */
  create?: Omit<CreateViewPorts, 'changed' | 'created'>;
  /** S3: the Batch view's ports (the batches, the project lists, the registry). Absent: no Batch view. */
  batch?: Omit<BatchViewPorts, 'changed' | 'created' | 'open'>;
  /** One ticket or several, when the rule cannot tell from the pasted text (`batch/shape.ts`): the model's answer, or undefined (no model, a secret, no answer). */
  shape?(text: string): Promise<ShapeKind | undefined>;
  /** S4: the Board's ports (the project read, the drafts, the registry, the close safeguard). Absent: no Board. */
  board?: Omit<BoardViewPorts, 'changed' | 'open' | 'overview'>;
  /** The tickets that are lines of a batch, live (the tracker's batch rows follow them without a Jira read). */
  localDrafts?(): BatchDraft[];
  /** The Jira pacer whose queued tickets read Running, Queued (the window's own when absent). */
  pacer?: Pick<JiraPacer, 'queued' | 'onChange'>;
  /** Pending changes and the set in focus. Absent: the window's (po/pending/hub.ts). */
  pending?: () => PendingHub | undefined;
  /** The tracker's creation records as they are now (the drafts, live): they are laid over the last read so a draft's row follows every change without asking Jira. */
  localCreations?(): CreationRecord[];
  /** Create story from an ITSM ticket: the draft made from a ticket (one per ticket), and a new one filled from it. Absent: no Create story. */
  itsmStories?: {
    byItsm(number: string): { id: string; status: string; createdKey?: string } | undefined;
    start(project: string, seed: ItsmStorySeed): { id: string };
  };
  /**
   * Classification on a Jira ticket: the lists of its project (priorities, epics, labels, components) its in-page pickers offer; `peek` is the
   * cached read, if any (the tab is then drawn with them at once). The write is the registry's setPriority / setEpic / setLabels / setComponents.
   */
  classifyLists?: { read(project: string, force?: boolean): Promise<ProjectLists>; peek?(project: string): ProjectLists | undefined };
  /** The boards PO mode always watches, their moves, and the ITSM records raised on them. Absent: the Overview as before. */
  watch?: WatchPorts;
  /** Which of several projects a new story goes to (the list is in the order offered, the likeliest first); undefined when cancelled. */
  chooseProject?(projects: string[], title: string): Promise<string | undefined>;
}

export type ClassifyField = 'priority' | 'epic' | 'labels' | 'components';

/** An ITSM record PO mode may raise on a board (a row of Dev's queue, group `itsm`). */
export interface WatchItsm {
  id: string;
  number: string;
  title: string;
  state: string;
  group?: string;
  /** Dev's queue says it needs the person. */
  needsYou: boolean;
}

export interface WatchPorts {
  watcher: BoardWatcher;
  move: MovePorts;
  /** The ITSM records the account follows. */
  itsm?(): WatchItsm[];
  /** `jobs.po.itsm`: assignment group name -> board id or project key. */
  itsmMap?(): Record<string, string>;
  /** Asks which board to watch next (the boards of the configured projects, or an id) and saves it; the message to show. */
  addBoard?(): Promise<string | undefined>;
  /** The boards in the order the person dragged them into (kept for next time). */
  reorderBoards?(ids: number[]): Promise<void>;
  /** Stops watching a board (the × on its card); the message to show. */
  removeBoard?(id: number): Promise<string | undefined>;
  /** The board's address in Jira. */
  boardUrl?(id: number): string | undefined;
  /** Order by, kept per board across sessions. */
  order?: { get(boardId: number): string | undefined; set(boardId: number, by: string): void };
  /** A ticket's address in Jira. */
  issueUrl?(key: string): string | undefined;
  /** Opens an address in the browser. */
  openUrl?(url: string): void;
}

const EDGE_TIMEOUT_MS = 20_000;

/** The notification counts (`key:SHOP-41` -> n, cockpit/notifyView.ts `unreadCounts`) by plain ticket key, for the tracker rows. */
export function unreadByKey(counts: Readonly<Record<string, number>> | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, n] of Object.entries(counts ?? {})) if (k.startsWith('key:')) out[k.slice(4)] = n;
  return out;
}

export class PoSurface {
  selected: string | undefined;
  tab: PoTab = 'activity';
  progressStep: string | undefined;
  query = '';
  filter = '';
  sort: OverviewSort = 'needs';
  watchShown = WATCH_PAGE;
  /** Batches whose tracker row shows all its tickets. */
  private kidsAll = new Set<string>();
  private notice: string | undefined;
  /** When the person was last notified about a ticket (a bell line they opened): the Activity row says so. */
  private notified = new Map<string, number>();
  private busy: string | undefined;
  private message: string | undefined;
  private filled: FilledFromChat | undefined;
  private refreshState: RefreshState = { busy: false };
  private details = new Map<string, { detail?: PoDetail; loading: boolean; at: number }>();
  private ready = new Map<string, ReadinessView>();
  /** The PO autonomy page is open (Configuration, or the "Autonomous n of 6" chip). */
  autonomyShown = false;
  private autonomyMessage: string | undefined;
  private countsRead: ProjectsRead | undefined;
  private countsError: string | undefined;
  private countsLoading = false;
  private off: (() => void) | undefined;
  /** The Create template view (undefined when the host gave it no ports). */
  readonly create: CreateView | undefined;
  /** S3: the Batch view (undefined when the host gave it no ports). */
  readonly batch: BatchView | undefined;
  /** S4: the Board (undefined when the host gave it no ports). */
  readonly board: BoardView | undefined;
  /** A card was opened from the Board: "← Overview" comes back to the Board first. */
  private fromBoard = false;
  /** S3: the "New batch" source box while it is open (the Overview is not shown meanwhile). */
  private source: { project: string; label: string; from: string; text?: string; deciding?: boolean; decided?: { kind: ShapeKind; items: number; why: string; byModel: boolean } } | undefined;
  /** The board open in the focus (undefined = every board, the home), its swimlanes, its filter, the last move (Undo), what to say. */
  watchOpen: number | undefined;
  /** Order by, per board, for this session (kept by the host when it can: `WatchPorts.order`). */
  private swimByBoard = new Map<number, WatchGroup>();
  private swimOf(boardId: number): WatchGroup {
    const kept = this.swimByBoard.get(boardId) ?? this.p.watch?.order?.get(boardId);
    return (WATCH_GROUPS as readonly string[]).includes(kept ?? '') ? (kept as WatchGroup) : 'epic';
  }
  /** The board cells whose "n more" is open. */
  private expanded = new Set<string>();
  /** Dev's "Show n ignored", for what the hide settings leave off the boards. */
  private showHidden = false;
  private watchFilter = '';
  private undo: UndoEntry[] | undefined;
  private undoSaid: string | undefined;
  private undoTimer: ReturnType<typeof setTimeout> | undefined;
  private watchBusy: string | undefined;
  private watchMessage: string | undefined;
  /** The Overview (the project counts) instead of the boards. */
  private legacyOverview = false;
  /** A ticket just created from a draft, shown before the tracker has read it (the tracker then holds the real row). */
  private pinned: TrackerItem | undefined;
  /** The Classification lists per project, read once for the window (Refresh and "Read the lists again" read them anew). */
  private classLists = new Map<string, { lists?: ProjectLists; error?: string }>();
  private classForce = new Set<string>();
  private classReading = new Set<string>();

  constructor(private readonly p: PoSurfacePorts) {
    // A ticket that joins or leaves the mass-action queue moves to or from Running, Queued at once
    (p.pacer ?? jiraPacer()).onChange(() => this.p.changed());
    this.create = p.create ? new CreateView({ ...p.create, readiness: (id) => this.readinessFor(id), research: (id) => this.p.research?.(id), changed: () => this.p.changed(), created: (draftId, key) => this.afterCreated(draftId, key) }) : undefined;
    this.board = p.board ? new BoardView({ ...p.board, pacer: p.board.pacer ?? p.pacer ?? jiraPacer(), changed: () => this.p.changed(), open: (key, how) => this.openCard(key, how), overview: () => ((this.fromBoard = false), this.deselect()) }) : undefined;
    this.batch = p.batch ? new BatchView({ ...p.batch, template: (id) => this.create?.template(id), changed: () => this.p.changed(), created: () => void this.refresh(), open: (key) => void this.openKey(key) }) : undefined;
  }

  /** A draft changed (typed, proposed, created): redraw, except while the person's typing is being saved (the sections would collapse under their hands). */
  ticketChanged(): void {
    if (this.create?.quiet) return;
    // the draft's text may have changed: its research may now be stale, so its list is read again
    const key = this.itemById(this.selected)?.key;
    if (key && this.create?.has(key)) this.readyAsked.delete(key);
    this.p.changed();
  }

  /** Starts listening to the action bus (the chat echo and "focus"). */
  start(): void {
    this.off ??= this.p.events.subscribe((e) => void this.onEvent(e));
    // Pending changes and the set the chat puts in focus: a new set takes the panel; every change of the tray redraws it
    const hub = this.hub();
    if (hub && !this.offPending) {
      this.offPending = hub.subscribe(() => {
        const at = hub.set?.at;
        if (at !== undefined && at !== this.setSeenAt) {
          this.setSeenAt = at;
          this.setShown = true;
          this.selected = undefined;
          this.autonomyShown = false;
          this.board?.hide();
        }
        if (!hub.set) this.setShown = false;
        this.p.changed();
      });
    }
  }

  dispose(): void {
    this.setUndo(undefined);
    this.off?.();
    this.off = undefined;
    this.offPending?.();
    this.offPending = undefined;
  }

  private offPending: (() => void) | undefined;
  private setShown = false;
  private setSeenAt: number | undefined;
  private hub(): PendingHub | undefined {
    return this.p.pending ? this.p.pending() : pendingHub();
  }

  // ---- lookups ------------------------------------------------------------------------------------------------------------------

  /** The last tracker read with the local drafts laid over it. */
  private currentView(): TrackerView | undefined {
    const v = this.queuedOut(this.leftOut(this.p.view()));
    const local = this.p.localCreations?.();
    if (!local) return v;
    return withLocalDrafts(v ?? { needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: false }, local, this.p.localDrafts?.() ?? []);
  }

  /** A ticket waiting its turn in a mass Jira action is Running, Queued. */
  private queuedOut(v: TrackerView | undefined): TrackerView | undefined {
    const q = new Set((this.p.pacer ?? jiraPacer()).queued());
    if (!v || !q.size) return v;
    const isQ = (i: TrackerItem): boolean => q.has(i.key.toUpperCase());
    const { pill, tone } = pillOfKind('queued');
    const moved = [...v.needsYou, ...v.watching].filter(isQ).map((i) => ({ ...i, id: `running:${i.key}`, group: 'running' as const, kind: 'queued' as const, pill, tone, detail: 'Queued: one Jira action every few seconds' }));
    const needsYou = v.needsYou.filter((i) => !isQ(i));
    const watching = v.watching.filter((i) => !isQ(i));
    return { ...v, needsYou, watching, running: [...moved, ...v.running], needYouCount: needsYou.length, watchingCount: watching.length };
  }

  /** Leave it: the ticket leaves Needs you at once, before the next read drops it for good. */
  private leftNow = new Set<string>();
  private leftOut(v: TrackerView | undefined): TrackerView | undefined {
    if (!v || !this.leftNow.size) return v;
    const needsYou = v.needsYou.filter((i) => !this.leftNow.has(i.key));
    return { ...v, needsYou, needYouCount: needsYou.length };
  }

  private all(): TrackerItem[] {
    const v = this.currentView();
    return v ? TRACKER_GROUPS.flatMap((g) => (g === 'needs-you' ? v.needsYou : g === 'running' ? v.running : v.watching)) : [];
  }

  items(): TrackerItem[] {
    return this.all();
  }

  itemById(id: string | undefined): TrackerItem | undefined {
    if (!id) return undefined;
    for (const i of this.all()) {
      if (i.id === id) return i;
      const kid = i.children?.find((c) => c.id === id);
      if (kid) return kid;
    }
    // A row changes group while it is open (a draft waiting on the person becomes Running while a proposal is written; a created draft becomes its ticket): the key
    // is what stays, so the selection follows it.
    const key = id.replace(/^[a-z-]+:/, '');
    return this.itemByKey(key) ?? (this.pinned && this.pinned.key === key ? this.pinned : undefined);
  }

  /** A draft that lives on this machine (a Create ticket, a batch or one of its tickets): nothing to read from Jira. */
  private isLocal(key: string): boolean {
    return !!(this.create?.has(key) || this.batch?.has(key));
  }

  itemByKey(key: string): TrackerItem | undefined {
    const k = key.trim().toUpperCase();
    return this.all().find((i) => i.key.toUpperCase() === k) ?? this.all().flatMap((i) => i.children ?? []).find((c) => c.key.toUpperCase() === k);
  }

  // ---- selection ----------------------------------------------------------------------------------------------------------------

  select(id: string | undefined): void {
    const item = this.itemById(id);
    if (!item) return this.deselect();
    this.autonomyShown = false;
    this.setShown = false;
    this.selected = item.id;
    this.source = undefined;
    this.fromBoard = false;
    this.board?.hide();
    this.message = undefined;
    this.busy = undefined;
    if (this.filled && this.filled.key !== item.key) this.filled = undefined;
    this.tab = item.kind === 'changed' ? 'what' : 'activity';
    this.progressStep = undefined;
    if (!this.isLocal(item.key)) void this.load(item);
    this.p.changed();
  }

  deselect(notice?: string): void {
    if (this.fromBoard && this.board) {
      // "← Overview" from a ticket opened on the Board comes back to the Board first
      this.fromBoard = false;
      this.selected = undefined;
      this.filled = undefined;
      this.message = undefined;
      this.board.open(this.board.current);
      return;
    }
    this.board?.hide();
    this.selected = undefined;
    this.source = undefined;
    this.filled = undefined;
    this.message = undefined;
    this.notice = notice;
    this.p.changed();
  }

  private async load(item: TrackerItem, force = false): Promise<void> {
    const cached = this.details.get(item.key);
    if (cached && !force && (cached.loading || this.p.now() - cached.at < 60_000)) return;
    this.details.set(item.key, { ...(cached?.detail ? { detail: cached.detail } : {}), loading: true, at: this.p.now() });
    let detail: PoDetail | undefined;
    try {
      detail = await Promise.race([this.p.detail(item), new Promise<undefined>((r) => void setTimeout(() => r(undefined), EDGE_TIMEOUT_MS).unref?.())]);
    } catch {
      detail = undefined;
    }
    this.details.set(item.key, { ...(detail ? { detail } : {}), loading: false, at: this.p.now() });
    await this.loadReadiness(item.key);
    this.p.changed();
  }

  /** A draft's list as last read; one is read in the background the first time the draft is shown (and again after every change of its text or of its research). */
  private readyAsked = new Set<string>();
  private readinessFor(id: string): ReadinessView | undefined {
    const v = this.ready.get(id);
    const run = this.p.research?.(id);
    if (!this.readyAsked.has(id) && this.p.readiness) {
      this.readyAsked.add(id);
      void this.loadReadiness(id).then(() => this.p.changed());
    }
    return v ? this.withResearch(id, v, run) : undefined;
  }

  /** The research button's mode comes from the real run (running, or not), never a flag a success clears; an ending that did not finish leaves its note. */
  private researchEnded = new Map<string, string>();
  private withResearch(id: string, v: ReadinessView, run: PoResearchPatch | undefined): ReadinessView {
    const running = run?.research?.running === true;
    const note = running ? undefined : (this.researchEnded.get(id) ?? run?.research?.ended);
    return { ...v, research: running ? 'running' : run ? 'rerun' : v.research, ...(note ? { researchNote: note } : {}) };
  }

  /** The Definition of Ready, read fresh (research moved, or the person decided something). A check that cannot be made leaves no list: it never draws "ready". */
  private async loadReadiness(key: string): Promise<void> {
    if (!this.p.readiness) return;
    try {
      const v = await this.p.readiness(key);
      if (v) this.ready.set(key, v);
      else this.ready.delete(key);
    } catch {
      this.ready.delete(key);
    }
  }

  /** Research moved (a place was read, the run ended): the list is read again for the open ticket, then the page is drawn. */
  researchChanged(): void {
    const item = this.itemById(this.selected);
    if (item && this.p.readiness) void this.loadReadiness(item.key).then(() => this.p.changed());
    else this.p.changed();
  }

  /** A test seam: the detail of a ticket as if it had just been read (the harness draws synchronously). */
  seedDetail(key: string, detail: PoDetail): void {
    this.details.set(key, { detail, loading: false, at: this.p.now() });
  }

  /** A test seam: the Overview's counts as if just read. */
  seedCounts(read: ProjectsRead): void {
    this.countsRead = read;
  }

  // ---- the bus: the chat echo ---------------------------------------------------------------------------------------------------

  private async onEvent(e: PoEvent): Promise<void> {
    if (e.type === 'board') {
      this.openBoard(e.project);
      return;
    }
    // a move or a close from the chat (or another door) shows on the open Board at once
    if (this.board?.isShown && (e.type === 'filled-from-chat' || e.type === 'activity')) this.board.changedElsewhere();
    if (e.type === 'activity') {
      if (e.key) this.details.delete(e.key);
      return;
    }
    if (!e.key) return;
    let item = this.itemByKey(e.key);
    if (!item && !DRAFT_NUMBER_RE.test(e.key)) {
      await this.p.refresh().catch(() => undefined); // a ticket the chat just made or named is not in the last read yet
      item = this.itemByKey(e.key);
    }
    if (!item) return;
    if (e.type === 'filled-from-chat') {
      this.details.delete(item.key);
      this.filled = { key: item.key, text: e.text, ...(e.area ? { area: e.area } : {}), at: e.at };
      const area = PO_TABS.find((t) => t.label.toLowerCase() === (e.area ?? '').toLowerCase());
      this.select(item.id);
      this.filled = { key: item.key, text: e.text, ...(e.area ? { area: e.area } : {}), at: e.at };
      if (area) this.tab = area.id;
      this.p.changed();
      return;
    }
    this.select(item.id); // 'focus'
  }

  /** A notification was opened: show its ticket. False when the ticket is not on the list. */
  openKey(key: string, notifiedAt?: number): boolean {
    const item = this.itemByKey(key);
    if (!item) return false;
    if (notifiedAt !== undefined) this.notified.set(item.key, notifiedAt);
    this.select(item.id);
    return true;
  }

  /** The tracker's rows as the notification tray's model knows items (it matches a notification to an item by key): only the id, kind and key are read. */
  trayItems(): QueueItem[] {
    return this.all().map((i) => ({ id: i.id, kind: 'ticket', key: i.key, title: i.title, meta: i.project, state: i.pill, ref: { key: i.key } }) as unknown as QueueItem);
  }

  // ---- refresh ------------------------------------------------------------------------------------------------------------------

  /** The Refresh button: the tracker read (PoRefresher.refresh), then the Overview's counts (forced). */
  async refresh(): Promise<void> {
    if (this.refreshState.busy) return;
    this.refreshState = { ...this.refreshState, busy: true };
    this.p.changed();
    const r = await this.p.refresh();
    if (r.ran) {
      this.refreshState = { busy: false, lastUpdated: this.p.now() };
      this.details.clear();
      if (this.selected && !this.itemById(this.selected)) this.deselect();
      else {
        // the open ticket is read again with the tracker (its detail was dropped above), or its panel would wait for a read nobody asked for
        const open = this.itemById(this.selected);
        if (open && !this.isLocal(open.key)) void this.load(open, true);
      }
    } else {
      this.refreshState = { busy: false, ...(this.refreshState.lastUpdated !== undefined ? { lastUpdated: this.refreshState.lastUpdated } : {}), failed: r.reason === 'not-po-mode' ? 'J.O.B.S is in Dev mode.' : (r.message ?? 'The tickets could not be read.') };
    }
    this.p.changed();
    await this.loadCounts(true);
    if (this.board?.isShown && this.board.current) await this.board.load(this.board.current);
  }

  /** The tracker was re-read by the schedule (PoRefresher.onView): note when, redraw. */
  viewChanged(): void {
    this.refreshState = { busy: false, lastUpdated: this.p.now() };
    this.leftNow.clear(); // the read knows what was left (the tracker's own rule) from here on
    if (this.selected && !this.itemById(this.selected)) this.deselect();
    this.p.changed();
  }

  /** The Overview's counts: read at once the first time and after Refresh (force), otherwise kept (counts.ts). */
  async loadCounts(force = false): Promise<void> {
    const projects = this.p.projects();
    if (projects.length === 0) return;
    this.countsLoading = true;
    try {
      this.countsRead = await this.p.counts(projects, force);
      const failed = Object.entries(this.countsRead.failed);
      this.countsError = failed.length ? `The counts of ${failed.map(([k]) => k).join(', ')} could not be read.` : undefined;
    } catch (err) {
      this.countsError = `The counts could not be read: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.countsLoading = false;
    this.p.changed();
  }

  // ---- drawing ------------------------------------------------------------------------------------------------------------------

  private freshView() {
    const at = Math.max(this.refreshState.lastUpdated ?? 0, this.p.readAt?.() ?? 0);
    return freshness(at > 0 ? { ...this.refreshState, lastUpdated: at } : this.refreshState, this.p.now(), this.p.focused() ? 3 * 60_000 : 35 * 60_000);
  }

  queueHtml(unread: Readonly<Record<string, number>> = {}, itsm?: (query: string) => string): string {
    const collapsed = { 'needs-you': this.p.isCollapsed('needs-you'), running: this.p.isCollapsed('running'), watching: this.p.isCollapsed('watching') };
    const v = this.currentView();
    return renderPoQueue({
      ...(v ? { view: v } : {}),
      ...(this.itemById(this.selected) ? { selected: this.itemById(this.selected)!.id } : {}),
      query: this.query,
      collapsed,
      watchShown: this.watchShown,
      kidsAll: this.kidsAll,
      ...(itsm ? { itsmHtml: itsm(this.query) } : {}),
      unread,
      leavable: this.leavable(),
      fresh: this.freshView(),
      now: this.p.now(),
    });
  }

  overviewProjects(): OverviewProject[] {
    const v = this.currentView();
    const need = new Map<string, number>();
    for (const i of v?.needsYou ?? []) need.set(i.project, (need.get(i.project) ?? 0) + 1);
    return this.p.projects().map((key) => {
      const c = this.countsRead?.counts[key];
      return { key, ...(this.countsRead?.names[key] ? { name: this.countsRead.names[key] } : {}), counts: c ?? { backlog: 0, ready: 0, inProgress: 0, inReview: 0, done: 0 }, needYou: need.get(key) ?? 0 };
    });
  }

  /** The focus, with the Pending changes tray on top while something is staged or applying; the set in focus when the chat put one there. */
  focusHtml(): string {
    const hub = this.hub();
    const tray = hub ? renderTray(hub.list(), hub.progress, hub.said) : '';
    if (hub?.set && this.setShown && !this.selected) return withTray(renderSet(hub.set, new Set(hub.list().map((c) => c.key).filter((k): k is string => !!k)), hub.busy), tray);
    return withTray(this.focusInner(), tray);
  }

  private focusInner(): string {
    if (this.autonomyShown && this.p.autonomy) return renderPoAutonomy({ ...this.p.autonomy.page(), ...(this.autonomyMessage ? { message: this.autonomyMessage } : {}) });
    const item = this.itemById(this.selected);
    if (!item && this.source) {
      const src = this.source;
      return renderBatchSource({ backTo: this.backLabel(), projects: this.p.projects(), project: src.project, label: src.label, from: src.from, ...(src.text ? { text: src.text } : {}), ...(src.deciding ? { deciding: true } : {}), ...(src.decided ? { decided: src.decided } : {}), ...(this.message ? { message: this.message } : {}), ...(this.busy ? { busy: this.busy } : {}) });
    }
    if (!item && this.board?.isShown) return this.board.html();
    if (!item && this.p.watch && !this.legacyOverview) return this.watchHtml();
    if (!item) {
      const v = this.currentView();
      const projects = this.overviewProjects().filter((p) => this.countsRead?.counts[p.key] || !this.countsRead);
      return renderPoOverview({ projects: this.countsRead ? projects : [], configured: this.p.projects().length, needYou: v?.needYouCount ?? 0, filter: this.filter, sort: this.sort, loading: this.countsLoading, needsSetup: v?.needsSetup === true, ...(this.countsError ? { error: this.countsError } : {}), ...(this.notice ? { notice: this.notice } : {}) });
    }
    if (this.batch?.has(item.key)) return this.batch.html(item.key, this.filled && this.filled.key === item.key ? this.filled : undefined, this.backLabel());
    // The Create view draws no "Filled from chat" tag (the page never says where its words came from); the batch and focus views keep it
    if (this.create?.has(item.key)) return this.create.html(item.key, this.backLabel());
    const cached = this.details.get(item.key);
    const run = this.p.research?.(item.key);
    const at = this.notified.get(item.key);
    const base = cached?.detail;
    const activity = base && at !== undefined && base.activity.length > 0 ? [{ ...base.activity[0]!, tags: [...base.activity[0]!.tags, `Notified · ${agoLabel(at, this.p.now())} ago`] }, ...base.activity.slice(1)] : base?.activity;
    const rd = this.ready.get(item.key);
    const readiness = rd ? this.withResearch(item.key, rd, run) : undefined;
    const drafted = this.p.answer?.(item.key);
    const asking = base?.question && item.kind === 'developer-question' && drafted && drafted.text ? { ...base.question, draft: drafted.text } : base?.question;
    const phases = this.p.refinement?.(item.key) ?? [];
    const moves = this.p.refinementTrail?.(item.key) ?? [];
    const detail = base ? { ...base, ...(phases.length ? { refinement: phases } : {}), ...(moves.length ? { refinementTrail: moves } : {}), ...(asking ? { question: asking } : {}), ...(activity ? { activity } : {}), ...(readiness ? { readiness } : {}), ...(run ? { research: run.research, evidence: run.evidence, ...(run.impact ? { impact: run.impact } : {}) } : {}) } : undefined;
    return renderPoFocus({
      item,
      backTo: this.backLabel(),
      ...(detail ? { detail } : {}),
      loading: cached?.loading ?? true,
      now: this.p.now(),
      tab: this.tab,
      ...(this.progressStep ? { progressStep: this.progressStep } : {}),
      options: this.options(item, drafted),
      ...(drafted?.why && item.kind === 'moved-back' ? { researchWhy: drafted.why } : {}),
      ...(poEstimate(item.key) ? { estimate: poEstimate(item.key)! } : {}),
      ...(this.busy ? { busy: this.busy } : {}),
      ...(this.message ? { message: this.message } : {}),
      ...(this.filled && this.filled.key === item.key ? { filled: this.filled } : {}),
      ...(this.tab === 'class' && base && hasJiraKey({ key: item.key }) ? { lists: this.classifyLists(base.project || item.project) } : {}),
    });
  }

  /** The Classification lists of `project` as the tab draws them: the window's, else the cached read, else read now (the tab says Loading meanwhile). */
  private classifyLists(project: string): ClassifyListsView {
    const key = project.toUpperCase();
    const port = this.p.classifyLists;
    if (!port) return { project, error: 'J.O.B.S has no Jira lists here.' };
    let hit = this.classLists.get(key);
    if (!hit && !this.classForce.has(key)) {
      const peeked = port.peek?.(project);
      if (peeked) this.classLists.set(key, (hit = { lists: peeked }));
    }
    if (hit) return { project, ...hit };
    if (!this.classReading.has(key)) {
      this.classReading.add(key);
      const force = this.classForce.delete(key);
      void port
        .read(project, force)
        .then(
          (lists) => this.classLists.set(key, { lists }),
          (err: unknown) => this.classLists.set(key, { error: err instanceof Error ? err.message : String(err) }),
        )
        .finally(() => {
          this.classReading.delete(key);
          this.p.changed();
        });
    }
    return { project, loading: true };
  }

  options(item: TrackerItem, drafted?: DraftedAnswer): PoOption[] {
    const base = optionsFor(item, item.children ? { creationCount: item.children.length } : {});
    // A technical question the research could not settle: Tag Refine by Devs is the primary way out, instead of asking the PO to guess.
    if (item.kind === 'developer-question' && drafted && !drafted.running && !drafted.settled && !base.some((o) => o.id === 'tagRefineByDevs')) return [{ id: 'tagRefineByDevs', label: 'Tag Refine by Devs', action: 'tagRefineByDevs', writes: true }, ...base];
    return base;
  }

  // ---- clicks -------------------------------------------------------------------------------------------------------------------

  /** One act of the page. True when this surface answered it (the host then does not pass it on to Dev's handler). */
  async handle(m: { act: string; data?: string; id?: string; text?: string; flag?: boolean; ids?: string[] }): Promise<boolean> {
    switch (m.act) {
      case 'refresh':
        // Refresh reads the Classification lists anew too (the next time the tab is shown)
        for (const k of this.classLists.keys()) this.classForce.add(k);
        this.classLists.clear();
        // With the boards, Refresh reads them again too (the open one, else every one), and the tracker with them
        if (this.p.watch && !this.legacyOverview) void this.p.watch.watcher.refresh(this.watchOpen);
        await this.refresh();
        return true;
      case 'po-tab':
        if (PO_TABS.some((t) => t.id === m.data)) {
          this.tab = m.data as PoTab;
          this.p.changed();
        }
        return true;
      case 'po-pstep':
        this.progressStep = String(m.data ?? '');
        this.tab = 'progress';
        this.p.changed();
        return true;
      case 'po-group':
        if (m.data === 'watching') {
          this.p.setCollapsed('watching', !this.p.isCollapsed('watching'));
          this.p.changed();
        }
        return true;
      case 'po-kids':
        if (m.data) this.kidsAll.add(m.data);
        this.p.changed();
        return true;
      case 'po-more':
        this.watchShown += 25;
        this.p.changed();
        return true;
      case 'po-sort':
        // The dropdown names the order; no value (an older page) flips it as before.
        this.sort = m.data === 'needs' || m.data === 'key' ? m.data : this.sort === 'needs' ? 'key' : 'needs';
        this.p.changed();
        return true;
      case 'po-filter':
        this.filter = (m.text ?? '').slice(0, 60); // the page narrows the cards itself; no redraw (it would take the input's focus)
        return true;
      case 'po-option':
        await this.option(m);
        return true;
      case 'po-edit':
        await this.editTicket(m.id);
        return true;
      case 'po-pending':
        await this.pendingAct(m.data ?? '', m.id);
        return true;
      case 'po-watch':
        await this.watchAct(String(m.data ?? ''), m.id, m.text, m.ids);
        return true;
      case 'po-classify':
        await this.classifyAct(String(m.data ?? ''), m.id, m.ids);
        return true;
      case 'po-leave-all':
        await this.leaveAll(m.data ?? '');
        return true;
      case 'po-new':
        if (await this.ensureProjects()) await this.newTicket(m.data);
        return true;
      case 'po-autonomy':
        await this.autonomyAct(String(m.data ?? ''), m.id);
        return true;
      case 'po-research':
        await this.researchAct(String(m.data ?? ''), m.id, m.text);
        return true;
      case 'po-draft': {
        // On a batch's page, a template click is the open row's ticket's (the batch's own pickers are `po-batch`)
        const key = this.draftKey(this.itemById(this.selected)?.key);
        // a draft's template clicks (also a batch ticket followed on its own) are the Create view's; the batch's own clicks come as `po-batch`
        if (key && this.create?.has(key)) await this.create.handle(key, String(m.data ?? ''), m.id, m.text);
        else if (key && this.batch?.has(key)) await this.batch.handle(key, String(m.data ?? ''), m.id, m.text, m.ids);
        return true;
      }
      case 'po-new-batch':
        if (await this.ensureProjects()) this.openSource();
        return true;
      case 'po-board':
        if (this.board) {
          if (m.data === 'open-project') {
            this.openBoard(m.id);
            return true;
          }
          await this.board.handle(String(m.data ?? ''), m.id, m.text);
        }
        return true;
      case 'po-batch': {
        if (this.source && (m.data === 'src-draft' || m.data === 'src-start' || m.data === 'src-single' || m.data === 'src-cancel' || m.data === 'src-project' || (m.data === 'field' && (m.id ?? '').startsWith('src:')))) {
          await this.sourceAct(m.data, m.id, m.text);
          return true;
        }
        const key = this.itemById(this.selected)?.key;
        if (key && this.batch) await this.batch.handle(key, String(m.data ?? ''), m.id, m.text, m.ids);
        return true;
      }
      case 'po-draft-save': {
        // typed text belongs to the draft its box was drawn for, also when another ticket has been opened since (by the chat, during the pause after the last key)
        const key = m.id && this.create?.has(m.id) ? m.id : this.draftKey(this.itemById(this.selected)?.key);
        if (key && this.create && typeof m.data === 'string') this.create.autosave(key, m.data, m.text ?? '');
        return true;
      }
      case 'po-draft-flush':
        this.create?.flush();
        return true;
      default:
        return false;
    }
  }

  /** The draft a template click is for: the selected item, or on a batch's page the ticket whose row is open. */
  private draftKey(key: string | undefined): string | undefined {
    return (key && this.batch?.expandedOf(key)) || key;
  }

  /** The Board of a project (the Overview's "Open board", `/board`, the command). Answers what was opened, in words. */
  openBoard(project?: string): string {
    if (!this.board) return 'The Board is not available in this window yet.';
    this.selected = undefined;
    this.source = undefined;
    this.fromBoard = false;
    this.filled = undefined;
    return this.board.open(project);
  }

  /** A card's Open: its ticket (or draft) in the focus; "← Overview" then comes back to the Board. A ticket the tracker does not list is shown as a pinned one. */
  private openCard(key: string, how?: { acs?: boolean }): void {
    let item = this.itemByKey(key);
    if (!item && /^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key)) {
      const { pill, tone } = pillOfKind('watching');
      const found = this.board?.cardTitle(key);
      this.pinned = { id: `watching:${key}`, group: 'watching', kind: 'watching', key, project: key.replace(/-\d+$/, ''), title: found ?? key, pill, tone, detail: 'On the Board', priority: 2, since: this.p.now(), updatedAt: this.p.now() };
      item = this.pinned;
    }
    if (!item) return;
    this.select(item.id);
    this.fromBoard = true;
    if (how?.acs) this.tab = 'accs';
    this.p.changed();
  }

  /** "New batch": the box where the list is pasted. */
  /**
   * A ticket or a batch is written in one of the PO projects. With none set, the person is asked which to follow (`pickProjects`) before
   * going on; true when there are projects now. Cancelled or no way to ask: false, and the Overview says what is missing.
   */
  private async ensureProjects(): Promise<boolean> {
    if (this.p.projects().length > 0) return true;
    const picked = (await this.p.pickProjects?.()) ?? [];
    if (picked.length === 0) {
      this.notice = 'No PO projects yet: pick the Jira projects PO mode follows (jobs.po.projects), then try again.';
      this.p.changed();
      return false;
    }
    this.notice = undefined;
    void this.loadCounts();
    void this.refresh();
    return true;
  }

  private openSource(): void {
    this.selected = undefined;
    this.message = undefined;
    this.busy = undefined;
    this.source = { project: this.p.projects()[0] ?? '', label: '', from: '' };
    this.p.changed();
  }

  private async sourceAct(op: string, id: string | undefined, text: string | undefined): Promise<void> {
    const src = this.source;
    if (!src) return;
    if (op === 'src-cancel') {
      this.source = undefined;
      this.message = undefined;
      this.p.changed();
      return;
    }
    if (op === 'src-project') {
      if (id) src.project = id;
      this.p.changed();
      return;
    }
    if (op === 'field') {
      if (id === 'src:label') src.label = (text ?? '').slice(0, 80);
      if (id === 'src:from') src.from = (text ?? '').slice(0, 60);
      return;
    }
    // Draft reads the text (the rule, the model only when the
    // rule cannot tell) and SAYS what it will make, with the one-click switch; nothing is drafted before the person's next click
    if (op === 'src-draft') {
      const typed = (text ?? '').trim();
      if (!typed) {
        this.message = 'Write or paste what it is about first. Nothing was drafted.';
        this.p.changed();
        return;
      }
      if (src.deciding) return;
      src.text = text ?? '';
      src.decided = undefined;
      this.message = undefined;
      const sh = shapeOf(typed);
      let kind: ShapeKind | undefined = sh.kind === 'unsure' ? undefined : sh.kind;
      let byModel = false;
      if (!kind && this.p.shape) {
        src.deciding = true;
        this.p.changed();
        try {
          kind = await this.p.shape(typed);
          byModel = kind !== undefined;
        } catch {
          kind = undefined;
        } finally {
          src.deciding = false;
        }
      }
      src.decided = { kind: kind ?? sh.lean, items: sh.items, why: sh.why, byModel };
      this.p.changed();
      return;
    }
    // Create ticket: ONE draft in the picked project; what the person pasted is their own What (never a model's words)
    if (op === 'src-single') {
      const r = await this.p.registry.invoke('newTicket', src.project ? { project: src.project } : {}, { origin: 'panel' });
      if (!r.ok) {
        this.message = r.message;
        this.p.changed();
        return;
      }
      const draftId = typeof r.data?.draftId === 'string' ? r.data.draftId : undefined;
      const typed = (text ?? '').trim();
      if (draftId && typed) await this.p.registry.invoke('fillSection', { draftId, section: 'what', text: typed.slice(0, 8000) }, { origin: 'panel' });
      this.source = undefined;
      const item = draftId ? this.itemByKey(draftId) : undefined;
      if (item) this.select(item.id);
      else this.p.changed();
      return;
    }
    // src-start: the registry's `newBatch`, the same entry the chat tool runs
    if (!(text ?? '').trim()) {
      this.message = 'Paste the list first. Nothing was drafted.';
      this.p.changed();
      return;
    }
    src.text = text ?? '';
    this.busy = 'Splitting the list into tickets.';
    this.message = undefined;
    this.p.changed();
    const r = await this.p.registry.invoke('newBatch', { text: text!, ...(src.project ? { project: src.project } : {}), ...(src.label.trim() ? { label: src.label.trim() } : {}), ...(src.from.trim() ? { from: src.from.trim() } : {}) }, { origin: 'panel' });
    this.busy = undefined;
    if (!r.ok) {
      this.message = r.message;
      this.p.changed();
      return;
    }
    this.source = undefined;
    const batchId = typeof r.data?.batchId === 'string' ? r.data.batchId : undefined;
    const item = batchId ? this.itemByKey(batchId) : undefined;
    if (item) this.select(item.id);
    else this.p.changed();
  }

  /** A click on the tray or the set view. Apply is the person's yes for exactly the staged texts (the hub sends them one at a time). */
  private async pendingAct(op: string, id: string | undefined): Promise<void> {
    const hub = this.hub();
    if (!hub) return;
    if (op === 'apply') {
      void hub.apply();
      return;
    }
    if (op === 'discard') {
      if (await this.p.confirm(`Discard the ${hub.list().length} pending change(s)? Nothing was written for them, and nothing will be.`)) hub.clear();
      return;
    }
    if (op === 'remove' && id) {
      hub.remove(id);
      return;
    }
    if (op === 'dismiss') {
      hub.clear();
      return;
    }
    if (op === 'close-set') {
      this.setShown = false;
      hub.hideSet();
      this.p.changed();
      return;
    }
    if (op === 'open' && id) {
      const item = this.itemByKey(id);
      if (item) return this.select(item.id);
      await this.p.registry.invoke('openInJira', { key: id }, { origin: 'panel' });
      return;
    }
    const m = /^stage:(\w+)$/.exec(op);
    if (m && (SET_ACTIONS as readonly string[]).includes(m[1]!)) {
      // staging writes nothing (Apply is the yes), so it is not asked
      hub.stageMany(m[1] as SetAction, undefined, { by: 'panel' });
    }
  }

  /**
   * The open Edit draft of this
   * ticket, or a new one filled from the ticket as read now (fresh), its Jira markup as Markdown. Local: nothing reaches Jira until its Create.
   */
  private async editTicket(id: string | undefined): Promise<void> {
    // A ticket opened from a board is pinned, not a tracker row: found by id or by its pin, and never silent
    const item = this.itemById(id);
    const tickets = this.p.create?.tickets;
    const say = (text: string): void => {
      this.message = text;
      this.p.changed();
    };
    if (!item) return say('That ticket is not open any more, so nothing was opened for editing.');
    if (!tickets?.startEdit || !tickets.editing) return say('Editing a ticket needs the Create page, which is not ready in this window yet.');
    const open = tickets.editing(item.key);
    if (!open) {
      await this.load(item, true);
      const d = this.details.get(item.key)?.detail;
      if (!d || d.rawDescription === undefined) {
        this.message = `${item.key} could not be read from Jira just now, so nothing was opened. Try Edit again in a moment.`;
        this.p.changed();
        return;
      }
      const md = (t: string | undefined): string => (t && looksLikeWiki(d.rawDescription!) ? wikiToMarkdown(t) : (t ?? '')).trim();
      try {
        tickets.startEdit(item.key, {
          project: d.project,
          title: d.title,
          what: md(d.what),
          why: md(d.why),
          edge: d.edge.map((e) => ({ text: md(e.text), state: e.state })),
          accs: d.accs.map((a) => md(a)),
          base: d.rawDescription,
          ...(d.priority ? { priority: d.priority } : {}),
          labels: d.labels,
          components: d.components,
        });
      } catch (err) {
        this.message = `${item.key} could not be opened for editing: ${err instanceof Error ? err.message : String(err)}`;
        this.p.changed();
        return;
      }
    }
    const draft = tickets.editing(item.key);
    const target = draft ? this.itemByKey(draft.id) : undefined;
    if (target) return this.select(target.id);
    say(draft ? `${draft.id} edits ${item.key}: open it from Needs you (it is not on the list yet).` : `${item.key} could not be opened for editing.`);
  }

  /** "New ticket" / "Create issue": starts a draft ("Ticket #n") and opens it. The registry's `newTicket` makes it, the same entry the chat tool runs. */
  private async newTicket(project: string | undefined): Promise<void> {
    this.message = undefined;
    const r = await this.p.registry.invoke('newTicket', project ? { project } : {}, { origin: 'panel' });
    if (!r.ok) {
      this.deselect(r.message);
      return;
    }
    const key = typeof r.data?.draftId === 'string' ? r.data.draftId : undefined;
    const item = key ? this.itemByKey(key) : undefined;
    if (item) this.select(item.id);
    else this.p.changed();
  }

  /**
   */
  async storyFromItsm(seed: ItsmStorySeed): Promise<{ ok: boolean; message?: string }> {
    const s = this.p.itsmStories;
    if (!s) return { ok: false, message: 'Create story is not available in this window yet.' };
    const had = s.byItsm(seed.itsm);
    if (had?.status === 'created' && had.createdKey) return this.openStory(had.createdKey);
    if (had) {
      const item = this.itemByKey(had.id);
      if (item) {
        this.select(item.id);
        return { ok: true };
      }
    }
    if (!(await this.ensureProjects())) return { ok: false, message: this.notice ?? 'No PO projects yet: nothing was drafted.' };
    const list = this.p.projects();
    const hint = seed.project?.toUpperCase();
    const order = hint && list.includes(hint) ? [hint, ...list.filter((x) => x !== hint)] : list;
    const project = order.length === 1 ? order[0] : this.p.chooseProject ? await this.p.chooseProject(order, `Which project does the story from ${seed.itsm} go to?`) : order[0];
    if (!project) return { ok: false, message: `No project picked: nothing was drafted from ${seed.itsm}.` };
    let id: string;
    try {
      id = s.start(project, seed).id;
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
    const item = this.itemByKey(id);
    if (item) this.select(item.id);
    else this.p.changed();
    return { ok: true };
  }

  /** The Jira story made from an ITSM ticket, in the PO focus (pinned when the tracker does not list it). */
  openStory(key: string): { ok: boolean; message?: string } {
    let item = this.itemByKey(key);
    if (!item) {
      if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key)) return { ok: false, message: `${key} is not a Jira key.` };
      const { pill, tone } = pillOfKind('watching');
      this.pinned = { id: `watching:${key}`, group: 'watching', kind: 'watching', key, project: key.replace(/-\d+$/, ''), title: key, pill, tone, detail: 'Made from an ITSM ticket', priority: 2, since: this.p.now(), updatedAt: this.p.now() };
      item = this.pinned;
    }
    this.select(item.id);
    return { ok: true };
  }

  /** A draft became a ticket: show it at once (the tracker reads it on the next refresh), and read the tracker now. */
  private afterCreated(draftId: string, key: string): void {
    this.create?.forget(draftId);
    const { pill, tone } = pillOfKind('watching');
    this.pinned = { id: `watching:${key}`, group: 'watching', kind: 'watching', key, project: key.replace(/-\d+$/, ''), title: this.itemByKey(draftId)?.title ?? key, pill, tone, detail: 'Just created', priority: 2, since: this.p.now(), updatedAt: this.p.now() };
    this.details.delete(key);
    this.filled = undefined;
    this.select(this.pinned.id);
    this.tab = 'what';
    void this.refresh().then(() => this.p.changed());
  }

  /** Jira's name of a project, when the Overview's read had it. */
  projectName(key: string): string | undefined {
    return this.countsRead?.names[key];
  }

  setQuery(q: string): void {
    this.query = q;
    this.p.changed();
  }

  /** Opens the PO autonomy page. */
  openAutonomy(): void {
    if (!this.p.autonomy) return;
    this.autonomyShown = true;
    this.autonomyMessage = undefined;
    this.p.changed();
  }

  private async autonomyAct(what: string, id: string | undefined): Promise<void> {
    const page = this.p.autonomy;
    if (!page) return;
    if (what === 'back') {
      this.autonomyShown = false;
      this.autonomyMessage = undefined;
      this.p.changed();
      return;
    }
    if (what === 'stop-all') {
      this.autonomyMessage = await page.stopAll();
    } else if (what === 'toggle' && id) {
      const on = !page.page().on[id as keyof AutonomyPageState['on']];
      // Turning on the one that writes tickets without the last click asks first, in words.
      const plan = { id: 'setPoAutonomy', params: { switch: id, on }, ask: false, resolves: false };
      const asked = this.p.registry.confirmationFor(plan.id, plan.params);
      if (on && id === 'createWhenConfirmed' && asked.ok && !(await this.p.confirm(asked.text))) this.autonomyMessage = 'It stays off.';
      else this.autonomyMessage = (await runPlan(this.p, plan)).message;
    } else if (what === 'undo' && id) {
      this.autonomyMessage = (await runPlan(this.p, { id: 'undoAutonomousAct', params: { id }, ask: false, resolves: false })).message;
    }
    this.p.changed();
  }

  /** A research button (Research, Run again, Skip with a reason, Overrule with a reason, Accept fix): ONE registry call, like every other click. */
  private async researchAct(what: string, id: string | undefined, text: string | undefined): Promise<void> {
    const item = this.itemById(this.selected);
    if (!item) return;
    const key = item.key;
    const reason = (text ?? '').trim();
    const plan: Record<string, { id: string; params: Record<string, unknown>; ask: boolean }> = {
      run: { id: 'researchRun', params: { key }, ask: false },
      rerun: { id: 'researchRerun', params: { key }, ask: false },
      skip: { id: 'skipResearch', params: { key, reason }, ask: false },
      overrule: { id: 'overruleFinding', params: { key, findingId: id ?? '', reason }, ask: true },
      'accept-fix': { id: 'acceptFix', params: { key, findingId: id ?? '' }, ask: true },
      write: { id: 'writeResearch', params: { key }, ask: true },
    };
    const p = plan[what];
    if (!p) return;
    if (what === 'overrule' && !reason) {
      this.message = 'Write why this does not hold first. Nothing was recorded.';
      this.p.changed();
      return;
    }
    this.busy = 'Working on it.';
    this.message = undefined;
    const starts = what === 'run' || what === 'rerun';
    if (starts || what === 'skip') this.researchEnded.delete(key);
    this.p.changed();
    const out = await runPlan(this.p, { ...p, resolves: false } as never);
    this.busy = undefined;
    // A start that did not start (cancelled, refused) is said on the research row itself when the list is drawn
    if (starts && !out.ok && this.ready.has(key)) this.researchEnded.set(key, out.message);
    else this.message = out.message;
    this.details.delete(key);
    void this.load(item, true);
    this.p.changed();
  }

  private async option(m: { data?: string; id?: string; text?: string; flag?: boolean }): Promise<void> {
    // The click is run on the item the card was drawn with. When that id no longer resolves, the selected item answers only if it is the same ticket
    // (same key); otherwise the card is stale: say so and post nothing (a reply drawn for A must never be posted on B).
    const drawn = m.id ? this.itemById(m.id) : undefined;
    const sel = this.itemById(this.selected);
    const item = m.id ? drawn ?? (sel && sel.key === m.id.replace(/^[a-z-]+:/, '') ? sel : undefined) : sel;
    if (m.id && !item) {
      this.message = 'That card changed; nothing was sent.';
      this.p.changed();
      return;
    }
    const o = item ? this.options(item).find((x) => x.id === m.data) : undefined;
    if (!item || !o) return;
    this.busy = `${o.label}.`;
    this.message = undefined;
    this.p.changed();
    const out = await runOption(this.p, item, o, { text: m.text, record: m.flag === true, ...(this.details.get(item.key)?.detail?.change ? { changeId: this.details.get(item.key)!.detail!.change!.changeId } : {}) });
    this.busy = undefined;
    this.details.delete(item.key);
    if (out.ok && out.resolved) {
      if (o.id === 'leaveIt') this.leftNow.add(item.key);
      this.deselect(out.message);
      void this.refresh();
      return;
    }
    this.message = out.message;
    void this.load(item, true);
    this.p.changed();
  }

  /**
   * A Classification picker: the new value is written like every PO write (the yes for exactly that text first). picked on the page (no editor
   * pick): `value` for Priority and Epic ('' = no epic), `ticked` for Labels and Components (what the ticket should have). The value it holds writes nothing.
   */
  private async classifyAct(field: string, value: string | undefined, ticked: readonly string[] | undefined): Promise<void> {
    const item = this.itemById(this.selected);
    const d = item ? this.details.get(item.key)?.detail : undefined;
    if (!item || !d) return;
    if (field === 'reload') {
      const key = (d.project || item.project).toUpperCase();
      this.classLists.delete(key);
      this.classForce.add(key);
      this.p.changed();
      return;
    }
    const asked = classifyAsk(item.key, field, value, ticked, { ...(d.priority ? { priority: d.priority } : {}), ...(d.epic ? { epic: d.epic.split(' ')[0]! } : {}), labels: d.labels, components: d.components });
    if (!asked) return;
    this.busy = 'Writing to Jira.';
    this.p.changed();
    const out = await runPlan(this.p, { id: asked.id, params: asked.params as never, ask: true, resolves: false });
    this.busy = undefined;
    this.message = out.message;
    this.details.delete(item.key);
    void this.load(item, true);
    this.p.changed();
  }

  // ---- the boards ------------------------------------------------------------------------------

  /** Where Back goes from a ticket or an ITSM record: the open board, the boards, or the Overview. */
  backLabel(): string {
    if (this.fromBoard) return 'Board';
    if (!this.p.watch || this.legacyOverview) return 'Overview';
    const open = this.watchOpen !== undefined ? this.p.watch.watcher.state(this.watchOpen) : undefined;
    return open ? open.board.name : 'All boards';
  }

  /** The focus takes the whole width (the tracker column is hidden) while the boards are watched. */
  wide(): boolean {
    return !!this.p.watch && !this.legacyOverview;
  }

  /**
   * Needs you, per watched board: each tracker item on the board that holds its ticket (else its project's first board), each ITSM record on the board its
   * assignment group is mapped to (`jobs.po.itsm`). What no board holds is listed apart, so nothing that needs the person is lost with the tracker column.
   */
  boardNeeds(): { byBoard: Map<number, BoardNeed[]>; elsewhere: BoardNeed[] } {
    const byBoard = new Map<number, BoardNeed[]>();
    const elsewhere: BoardNeed[] = [];
    const w = this.p.watch;
    if (!w) return { byBoard, elsewhere };
    const boards: WatchedBoard[] = w.watcher.boards().map((x) => x.board);
    const push = (id: number, n: BoardNeed): void => void byBoard.set(id, [...(byBoard.get(id) ?? []), n]);
    for (const i of this.currentView()?.needsYou ?? []) {
      const n: BoardNeed = { id: i.id, key: i.key, title: i.title, pill: i.pill, tone: i.tone, detail: i.detail, source: 'jira' };
      const b = w.watcher.card(i.key)?.board ?? boards.find((x) => x.project.toUpperCase() === i.project.toUpperCase());
      if (b) push(b.id, n);
      else elsewhere.push(n);
    }
    const map = w.itsmMap?.() ?? {};
    for (const r of w.itsm?.() ?? []) {
      const target = r.group ? Object.entries(map).find(([g]) => g.trim().toLowerCase() === r.group!.trim().toLowerCase())?.[1] : undefined;
      const t = String(target ?? '').trim();
      const b = !t ? undefined : /^\d+$/.test(t) ? boards.find((x) => x.id === Number(t)) : boards.find((x) => x.project.toUpperCase() === t.toUpperCase());
      const n: BoardNeed = { id: r.id, key: r.number, title: r.title, pill: r.state, tone: 'yellow', detail: r.group ? `ITSM · ${r.group}` : 'ITSM', source: 'itsm', ...(b?.project ? { project: b.project } : /^[A-Za-z][A-Za-z0-9_]+$/.test(t) ? { project: t } : {}) };
      if (b) push(b.id, n);
      else if (r.needsYou) elsewhere.push(n);
    }
    return { byBoard, elsewhere };
  }

  private watchHtml(): string {
    const w = this.p.watch!;
    const { byBoard, elsewhere } = this.boardNeeds();
    const now = this.p.now();
    const open = this.watchOpen !== undefined ? w.watcher.state(this.watchOpen) : undefined;
    if (open) {
      const u = this.undo && this.undo[0]!.boardId === open.board.id && now - this.undo[0]!.at < UNDO_FOR_MS ? this.undo[0] : undefined;
      return renderWatchBoard({
        state: open,
        needs: byBoard.get(open.board.id) ?? [],
        swim: this.swimOf(open.board.id),
        leavable: this.leavable(open.board.id),
        expanded: this.expanded,
        showHidden: this.showHidden,
        query: this.query,
        fresh: this.boardsFresh(),
        filter: this.watchFilter,
        ...(u ? { undo: { key: u.key, said: this.undoSaid ?? u.said, left: Math.ceil((UNDO_FOR_MS - (now - u.at)) / 1000) } } : {}),
        ...(this.watchBusy ? { busyKey: this.watchBusy } : {}),
        ...(this.watchMessage ? { message: this.watchMessage } : {}),
        now,
      });
    }
    const running = (this.currentView()?.running ?? []).map((i) => ({ id: i.id, key: i.key, title: i.title, pill: i.pill }));
    return renderWatchHome({ boards: w.watcher.boards(), needs: byBoard, elsewhere, running, resolved: w.watcher.resolved, configured: this.p.projects().length, fresh: this.boardsFresh(), now, ...(this.watchMessage ? { message: this.watchMessage } : {}) });
  }

  private async watchAct(data: string, id: string | undefined, text: string | undefined, ids?: string[]): Promise<void> {
    const w = this.p.watch;
    if (!w) return;
    this.watchMessage = undefined;
    if (data === 'open' && id) {
      this.watchOpen = Number(id);
      w.watcher.open = this.watchOpen;
      const st = w.watcher.state(this.watchOpen);
      if (!st?.snap || this.p.now() - st.snap.readAt > 30_000) void w.watcher.refresh(this.watchOpen);
    } else if (data === 'home') {
      this.watchOpen = undefined;
      w.watcher.open = undefined;
    } else if (data === 'refresh') {
      void w.watcher.refresh();
      void this.refresh();
    } else if (data === 'refresh-board' && id) void w.watcher.refresh(Number(id));
    else if (data === 'jira' && id) {
      const url = w.boardUrl?.(Number(id));
      if (url) w.openUrl?.(url);
      return;
    } else if (data === 'swim' && this.watchOpen !== undefined && (WATCH_GROUPS as readonly string[]).includes(id ?? '')) {
      this.swimByBoard.set(this.watchOpen, id as WatchGroup);
      w.order?.set(this.watchOpen, id!);
    }
    else if (data === 'filter') {
      this.watchFilter = (text ?? '').slice(0, 80); // the page narrows the cards itself; no redraw (it would take the box's focus)
      return;
    } else if (data === 'overview') this.legacyOverview = !this.legacyOverview;
    else if (data === 'add') this.watchMessage = (await w.addBoard?.().catch((err: unknown) => `The board was not added: ${err instanceof Error ? err.message : String(err)}`)) ?? undefined;
    else if (data === 'remove' && id) {
      this.watchMessage = (await w.removeBoard?.(Number(id)).catch((err: unknown) => `The board was not removed: ${err instanceof Error ? err.message : String(err)}`)) ?? undefined;
      if (this.watchOpen === Number(id)) this.watchOpen = undefined;
    }
    else if (data === 'projects') {
      if (await this.ensureProjects()) w.watcher.reset();
    } else if (data === 'card' && id) return this.openWatchCard(id);
    else if (data.startsWith('stage:') && id) {
      const hub = this.hub();
      const r = hub ? hub.stage(data.slice(6), { key: id }, 'panel') : { ok: false as const, message: 'Pending changes is not running: nothing was staged.' };
      this.watchMessage = r.ok ? `Staged: ${r.text}. Apply it in Pending changes above.` : r.message;
    } else if (data === 'reorder' && ids?.length) {
      const order = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
      w.watcher.reorder(order);
      await w.reorderBoards?.(order).catch(() => undefined);
    } else if (data === 'hidden') this.showHidden = !this.showHidden;
    else if (data === 'more' && id) {
      if (this.expanded.has(id)) this.expanded.delete(id);
      else this.expanded.add(id);
    } else if (data.startsWith('stage-many:')) {
      const keys = [...new Set((ids?.length ? ids : id ? [id] : []).map((k) => k.toUpperCase()))].slice(0, 300);
      const hub = this.hub();
      if (!hub) this.watchMessage = 'Pending changes is not running: nothing was staged.';
      else {
        const which = data.slice('stage-many:'.length);
        const action = which === 'flag' || which === 'unflag' ? 'setFlag' : which;
        let staged = 0;
        const refused: string[] = [];
        for (const key of keys) {
          const r = hub.stage(action, action === 'setFlag' ? { key, on: which === 'flag' } : { key }, 'panel');
          if (r.ok) staged++;
          else refused.push(r.message);
        }
        this.watchMessage = `Staged ${staged} change${staged === 1 ? '' : 's'}: apply ${staged === 1 ? 'it' : 'them'} in Pending changes above.${refused.length ? ` ${refused.length} not staged: ${refused[0]}` : ''}`;
        // Staged from the ticket's own page ("Mark backlog ready" in its Ready to develop? panel): said there too
        const open = this.itemById(this.selected)?.key.toUpperCase();
        if (open && keys.includes(open)) this.message = this.watchMessage;
      }
    } else if ((data === 'close-done' || data === 'close-dup') && id) {
      // The card menu's Close as done / Close as duplicate of...: the Board's own close (guard, the original's key, the consent card, one write)
      if (!this.board) this.watchMessage = 'The Board is not available in this window yet: nothing was closed.';
      else {
        const r = await this.board.closeFromWatch(id, data === 'close-done' ? 'done' : 'duplicate');
        this.watchMessage = r.message;
        if (r.ok && this.watchOpen !== undefined) void w.watcher.refresh(this.watchOpen);
      }
    } else if (data === 'jira-card' && id) {
      const url = w.issueUrl?.(id);
      if (url) w.openUrl?.(url);
      return;
    } else if (data === 'move' && id) return this.watchMove(ids?.length ? ids : [id], text);
    else if (data === 'undo') return this.watchUndo();
    this.p.changed();
  }

  /** A card's key or title: the ticket in the focus (the tracker's row when it has one, else the card itself); Back returns to the board. */
  private openWatchCard(key: string): void {
    let item = this.itemByKey(key);
    if (!item) {
      const found = this.p.watch?.watcher.card(key);
      if (!found) return;
      const { pill, tone } = pillOfKind('watching');
      this.pinned = { id: `watching:${key}`, group: 'watching', kind: 'watching', key, project: found.board.project || key.replace(/-\d+$/, ''), title: found.card.title, pill, tone, detail: `${found.card.status} on ${found.board.name}`, priority: 2, since: this.p.now(), updatedAt: found.card.updatedAt || this.p.now() };
      item = this.pinned;
    }
    this.select(item.id);
    this.p.changed();
  }

  private moveError(err: unknown): string {
    if (err instanceof RateLimitError) return `Jira asked to slow down (HTTP 429): nothing was moved. Try again${err.retryAfterMs !== undefined ? ` in ${Math.ceil(err.retryAfterMs / 1000)} s` : ' in a minute'}.`;
    return `Jira refused the move: ${err instanceof Error ? err.message : String(err)}`;
  }

  private setUndo(list: UndoEntry[] | undefined, said?: string): void {
    this.undo = list?.length ? list : undefined;
    this.undoSaid = said;
    if (this.undoTimer) clearTimeout(this.undoTimer);
    this.undoTimer = undefined;
    if (!this.undo) return;
    this.undoTimer = setTimeout(() => {
      this.undo = undefined;
      this.p.changed();
    }, UNDO_FOR_MS);
    (this.undoTimer as { unref?: () => void }).unref?.();
  }

  /** Cards dropped on a column (one, or every selected one): what Jira does with each, written at once (the drop is the yes), Undo for a minute. */
  private async watchMove(keys: string[], text: string | undefined): Promise<void> {
    const w = this.p.watch!;
    let t: { board?: unknown; column?: unknown; stage?: unknown };
    try {
      t = JSON.parse(text ?? '') as typeof t;
    } catch {
      return;
    }
    const boardId = Number(t.board);
    const memo: MoveMemo = {};
    const done: UndoEntry[] = [];
    const refused: string[] = [];
    for (const key of [...new Set(keys)].slice(0, 60)) {
      const st = w.watcher.state(boardId);
      const card = st?.snap?.cards.find((c) => c.key === key);
      if (!st?.snap || !card) {
        refused.push(`${key} is not on that board any more.`);
        continue;
      }
      const stage: CanonStage = (CANON_STAGES as readonly unknown[]).includes(t.stage) ? (t.stage as CanonStage) : card.stage;
      this.watchBusy = key;
      this.p.changed();
      try {
        const r = await moveCard(w.move, st.snap, card, { stage, ...(typeof t.column === 'string' && t.column ? { column: t.column } : {}) }, memo);
        if (r.ok) {
          w.watcher.moved(boardId, key, r.to);
          done.push(r.undo);
        } else {
          refused.push(r.message);
          if (/^Cancelled/.test(r.message)) break;
        }
      } catch (err) {
        refused.push(this.moveError(err));
        if (err instanceof RateLimitError) break;
      }
    }
    this.watchBusy = undefined;
    if (done.length) {
      const where = typeof t.column === 'string' && t.column ? t.column : 'the backlog';
      this.setUndo(done, done.length === 1 ? done[0]!.said : `Moved ${done.length} tickets to ${where}.`);
      setTimeout(() => void w.watcher.refresh(boardId), 4_000);
    }
    this.watchMessage = refused.length ? refused.slice(0, 4).join(' ') + (refused.length > 4 ? ` And ${refused.length - 4} more.` : '') : undefined;
    this.p.changed();
  }

  private async watchUndo(): Promise<void> {
    const w = this.p.watch!;
    const list = this.undo;
    if (!list?.length) return;
    const failed: string[] = [];
    for (const u of [...list].reverse()) {
      this.watchBusy = u.key;
      this.p.changed();
      try {
        const now = w.watcher.card(u.key)?.card;
        const r = await undoMove(w.move, u, { status: now?.status ?? '' });
        if (r.ok) w.watcher.moved(u.boardId, u.key, r.to);
        else failed.push(r.message);
      } catch (err) {
        failed.push(this.moveError(err));
      }
    }
    this.watchBusy = undefined;
    this.setUndo(undefined);
    setTimeout(() => void w.watcher.refresh(list[0]!.boardId), 4_000);
    this.watchMessage = failed.length ? failed.join(' ') : list.length === 1 ? `Undone: ${list[0]!.key} is back.` : `Undone: the ${list.length} tickets are back.`;
    this.p.changed();
  }

  /** The boards' Refresh pill: Dev's (the last read, Refresh now), over the boards' reads. */
  private boardsFresh(): FreshnessView {
    const states = this.p.watch?.watcher.boards() ?? [];
    const reads = states.map((x) => x.snap?.readAt).filter((n): n is number => n !== undefined);
    const busy = this.refreshState.busy || states.some((x) => x.reading);
    const at = reads.length ? Math.min(...reads) : undefined;
    return freshness({ busy, ...(at !== undefined ? { lastUpdated: at } : {}) }, this.p.now(), this.p.focused() ? 3 * 60_000 : 35 * 60_000);
  }

  /** Leave all: every Needs you ticket Leave it can quiet (on one board, or every one), after one yes for the whole list. */
  private async leaveAll(scope: string): Promise<void> {
    const all = scope ? (this.boardNeeds().byBoard.get(Number(scope)) ?? []).map((n) => this.itemById(n.id)).filter((i): i is TrackerItem => !!i) : (this.currentView()?.needsYou ?? []);
    const items = all.filter((i) => this.options(i).some((o) => o.id === 'leaveIt'));
    if (!items.length) return;
    if (!(await this.p.confirm(`Leave ${items.length} ticket${items.length === 1 ? '' : 's'} as they are? They leave Needs you; only something new (a comment, a question, a move back, a change) brings one back. Nothing is written to Jira.`))) return;
    for (const i of items) {
      const r = await this.p.registry.invoke('leaveIt', { key: i.key, reasons: [i.kind, ...(i.also ?? [])].join(',') }, { origin: 'panel' });
      if (r.ok) this.leftNow.add(i.key);
    }
    this.watchMessage = `Left ${items.length} ticket${items.length === 1 ? '' : 's'} as they are.`;
    this.message = this.watchMessage;
    if (this.selected && this.leftNow.has(this.itemById(this.selected)?.key ?? '')) this.deselect(this.watchMessage);
    this.p.changed();
  }

  /** How many Needs you rows Leave all would quiet (the tracker's group header and the board's sidecar say it). */
  leavable(scope?: number): number {
    const list = scope !== undefined ? (this.boardNeeds().byBoard.get(scope) ?? []).map((n) => this.itemById(n.id)).filter((i): i is TrackerItem => !!i) : (this.currentView()?.needsYou ?? []);
    return list.filter((i) => this.options(i).some((o) => o.id === 'leaveIt')).length;
  }
}

/** B4 M5(c): the estimate line of PO mode's own Refine (research) action: code, from recorded actuals, never a model call. Absent when no budget hub runs. */
function poEstimate(key: string): { text: string; tone: string; title: string } | undefined {
  const v = getBudgetHub()?.estimate('refine', scopeOf('refine', key));
  return v ? { text: v.text, tone: v.tone, title: v.title } : undefined;
}

/**
 * What a Classification pick writes: the same action and params the editor's pick wrote (setPriority, setEpic with no epic for None, setLabels /
 * setComponents with what is added and removed). Undefined when nothing changes (the value it holds, or an unknown field).
 */
export function classifyAsk(key: string, field: string, value: string | undefined, ticked: readonly string[] | undefined, now: { priority?: string; epic?: string; labels: readonly string[]; components: readonly string[] }): { id: string; params: Record<string, unknown> } | undefined {
  if (field === 'priority') return value && value !== now.priority ? { id: 'setPriority', params: { key, priority: value } } : undefined;
  if (field === 'epic') return value !== undefined && value !== (now.epic ?? '') ? { id: 'setEpic', params: { key, ...(value ? { epic: value } : {}) } } : undefined;
  if (field !== 'labels' && field !== 'components' || !ticked) return undefined;
  const had = field === 'labels' ? now.labels : now.components;
  const want = [...new Set(ticked.map((x) => x.trim()).filter(Boolean))];
  const add = want.filter((x) => !had.includes(x));
  const remove = had.filter((x) => !want.includes(x));
  return add.length || remove.length ? { id: field === 'labels' ? 'setLabels' : 'setComponents', params: { key, add, remove } } : undefined;
}
