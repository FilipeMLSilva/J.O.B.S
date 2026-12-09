// The only PO-cockpit file that imports `vscode`. Builds the PO surface's ports over what S0 registered (the action registry, the tracker refresher,
// the action bus, the local PO state) and the editor (the confirmation modal, the settings, the window focus). cockpit/panel.ts calls `createPoCockpit` the
// first time the cockpit is drawn in PO mode, and nothing else of the PO surface is its business.

import * as vscode from 'vscode';
import { jiraPacer } from '../../jira/pacer.js';
import { setReadyMove, setReadyStatuses } from '../boards/readyMove.js';
import { askPerson } from '../../cockpit/pageAskVscode.js';
import { vsCodeJira } from '../../jira/vscodeJira.js';
import { poEvents } from '../actions/bus.js';
import { lifecycleFrom, poProjectsFrom, projectsFrom } from '../actions/lifecycleConfig.js';
import { poAutonomyPage, onPoResearchChange, onPoTicketChange, onPoTrackerRead, poCloseGuard, poRefresher, poRegistry, poResearch, poShapeModel, poSources, poTickets } from '../actions/register.js';
import { shapeAnswer, shapePrompt } from '../batch/shape.js';
import { researchPatch } from './researchView.js';
import { readinessView } from './readinessView.js';
import { researchedAnswer } from './draftAnswer.js';
import { BoardPrefs } from '../board/prefs.js';
import { AcceptanceFieldResolver } from '../../live/acceptanceField.js';
import { PoLocalState } from '../actions/state.js';
import { poChangeBook } from '../tracker/changeBook.js';
import { PoViewPrefs } from '../tracker/prefs.js';
import { OverviewCounts, readProjectCounts } from './counts.js';
import { readDetail } from './detail.js';
import { PoSurface, type WatchItsm } from './surface.js';
import { BoardWatcher, type WatchedBoard } from '../boards/watch.js';

/** The surface, or undefined while the PO actions are not registered yet (the cockpit then draws nothing PO and asks again at the next draw). */
export function createPoCockpit(context: vscode.ExtensionContext, hooks: { changed(): void; trace(line: string): void; itsm?(): WatchItsm[] }): PoSurface | undefined {
  const registry = poRegistry();
  const refresher = poRefresher();
  if (!registry || !refresher) return undefined;
  const jira = vsCodeJira(context, hooks.trace);
  const state = new PoLocalState(context.workspaceState);
  const tickets = poTickets();
  const prefs = new PoViewPrefs(context.globalState);
  const poCfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('jobs.po');
  const projects = (): string[] => poProjectsFrom((k) => poCfg().get(k));
  const lifecycle = () => lifecycleFrom((k) => poCfg().get(k));
  let self: { name: string; displayName: string } | undefined;
  void jira.myself().then((m) => (self = { name: m.name, displayName: m.displayName }), () => undefined);
  const acceptance = new AcceptanceFieldResolver(jira, () => vscode.workspace.getConfiguration('jobs').get<string>('jira.acceptanceCriteriaField'));
  const counts = new OverviewCounts((list) => readProjectCounts({ jira, projects: list, lifecycle: lifecycle(), now: () => Date.now(), trace: hooks.trace }));
  // Every PO question is asked in the page when it is showing, natively (scalable) when not: cockpit/pageAskVscode.ts has the rule. A write's yes keeps
  // its meaning: the exact words of what is written, then the person's click on Allow.
  const confirm = async (text: string): Promise<boolean> => (await askPerson({ kind: 'confirm', title: `J.O.B.S wants to: ${text}`, yes: 'Allow' })).ok;
  let names: (project: string) => string | undefined = () => undefined;
  // The boards PO mode always watches (one at a time, each minute while focused, every 30 minutes otherwise)
  const choose = async (text: string, options: readonly string[]): Promise<number | undefined> => {
    const a = await askPerson({ kind: 'choose', title: text, options });
    const at = a.ok ? options.indexOf(a.value) : -1;
    return at >= 0 ? at : undefined;
  };
  // The boards the person added or removed in the cockpit are kept here (the setting may not be registered yet after a hot reload, and a write to
  // an unregistered setting fails); `jobs.po.boards` is where they start, and is kept in step when it can be.
  const BOARDS_KEY = 'jobs.po.boards.v1';
  const chosenBoards = (): number[] => {
    const kept = context.globalState.get<number[]>(BOARDS_KEY);
    const raw = kept ?? poCfg().get<unknown[]>('boards') ?? [];
    return raw.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  };
  const saveBoards = async (ids: number[]): Promise<void> => {
    await context.globalState.update(BOARDS_KEY, ids);
    await Promise.resolve(poCfg().update('boards', ids, vscode.ConfigurationTarget.Global)).catch((err: unknown) => hooks.trace(`[jobs-po] jobs.po.boards not saved in Settings (kept in J.O.B.S): ${err instanceof Error ? err.message : String(err)}`));
  };
  const watcher = new BoardWatcher({
    jira,
    projects,
    chosen: () => chosenBoards(),
    overrides: (b: WatchedBoard) => {
      const all = poCfg().get<Record<string, Record<string, string>>>('stageMap') ?? {};
      const hit = Object.entries(all).find(([k]) => k === String(b.id) || k.trim().toLowerCase() === b.name.trim().toLowerCase());
      return hit && hit[1] && typeof hit[1] === 'object' ? hit[1] : {};
    },
    lifecycle,
    hidden: () => ({
      types: poCfg().get<string[]>('hiddenTypes') ?? [],
      labels: poCfg().get<string[]>('hiddenLabels') ?? [],
      // The PO boards hide what jobs.tickets.ignore hides (`!team:31415`: other teams and no team), behind "Show n hidden".
      ignore: vscode.workspace.getConfiguration('jobs.tickets').get<string[]>('ignore') ?? [],
    }),
    focused: () => vscode.window.state.focused,
    now: () => Date.now(),
    changed: hooks.changed,
    trace: hooks.trace,
  });
  watcher.start();
  setReadyMove((k) => watcher.readyMove(k));
  setReadyStatuses(() => watcher.readyStatuses());
  context.subscriptions.push({ dispose: () => (setReadyMove(undefined), setReadyStatuses(undefined)) });
  context.subscriptions.push(
    { dispose: () => watcher.dispose() },
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs.po.boards') && !sameIds(context.globalState.get<number[]>(BOARDS_KEY), poCfg().get<unknown[]>('boards'))) void context.globalState.update(BOARDS_KEY, undefined).then(() => watcher.reset());
      else if (['jobs.po.stageMap', 'jobs.po.hiddenTypes', 'jobs.po.hiddenLabels', 'jobs.tickets.ignore', 'jobs.po.projects', 'jobs.po.lifecycle'].some((k) => e.affectsConfiguration(k))) watcher.reset();
      else if (e.affectsConfiguration('jobs.po.itsm')) hooks.changed();
    }),
  );
  let moveRun = 0;
  const addBoard = async (): Promise<string | undefined> => {
    const all = await watcher.available().catch(() => [] as WatchedBoard[]);
    const watched = new Set(watcher.boards().map((s) => s.board.id));
    const items = all.filter((b) => !watched.has(b.id)).map((b) => ({ label: b.name, description: `${b.project} · ${b.type || 'board'} · ${b.id}`, id: b.id }));
    const asked = await askPerson({ kind: 'pick', subject: 'new-board', title: 'Which board should PO mode watch?', detail: 'One of the boards of your projects, or a board by its id.', multi: false, options: [{ id: '0', label: 'A board by its id…', note: 'the number in the board address (rapidView=42)' }, ...items.map((b) => ({ id: String(b.id), label: b.label, note: b.description }))], search: 'Search boards', done: 'Watch it' });
    if (!asked.ok) return undefined;
    const pick = { id: Number(asked.value), label: items.find((b) => String(b.id) === asked.value)?.label ?? `board ${asked.value}` };
    let id = pick.id;
    if (!id) {
      const typed = await askPerson({ kind: 'input', title: 'The board id', detail: 'The number in its address (rapidView=42).', placeholder: '42', pattern: '^\\d{1,9}$', invalid: 'A board id is a number.', done: 'Watch it' });
      if (!typed.ok) return undefined;
      id = Number(typed.value);
    }
    // the first board the person adds keeps the main boards watched too (the setting then lists them all)
    if (watched.has(id)) return `${pick.label} is already watched.`;
    const now = chosenBoards();
    const next = [...new Set([...(now.length ? now : [...watched]), id])];
    await saveBoards(next);
    watcher.reset();
    return `Watching ${pick.id ? pick.label : `board ${id}`} from now on.`;
  };
  const removeBoard = async (id: number): Promise<string | undefined> => {
    const watched = watcher.boards().map((x) => x.board);
    const gone = watched.find((b) => b.id === id);
    const rest = watched.filter((b) => b.id !== id).map((b) => b.id);
    if (!rest.length) return 'That is the last watched board, so it stays: with none chosen, PO mode watches each project\'s main board. Add another board first.';
    await saveBoards(rest);
    watcher.reset();
    return `Stopped watching ${gone?.name ?? `board ${id}`}. New board brings it back.`;
  };
  const surface = new PoSurface({
    registry,
    confirm,
    refresh: () => refresher.refresh(),
    view: () => refresher.view,
    readAt: () => refresher.readAt,
    detail: (item) => readDetail({ readyStatuses: () => watcher.readyStatuses(), jira, state, drafts: { draft: (id) => tickets?.service.get(id) as never }, changes: poChangeBook(), lifecycle, now: () => Date.now(), me: () => self ?? { name: '', displayName: '' }, acceptanceFields: () => acceptance.fieldIds(), created: (key) => tickets?.store.byCreatedKey(key) }, item),
    counts: (list, force) => counts.get(list, force),
    projects,
    // New ticket / New batch with no projects set: ask for the keys here and save them (the setting stays the one place they live).
    pickProjects: async () => {
      const asked = await askPerson({
        kind: 'input',
        title: 'Which Jira projects does PO mode follow?',
        detail: 'The Jira project keys, separated by commas or spaces. Saved in jobs.po.projects; change them in Settings any time.',
        placeholder: 'SHOP, BILL',
        pattern: '^[A-Za-z][A-Za-z0-9_]*([ ,]+[A-Za-z][A-Za-z0-9_]*)*[ ,]*$',
        invalid: 'A project key is letters, digits or _, starting with a letter (like SHOP).',
      });
      const typed = asked.ok ? asked.value : '';
      const keys = typed ? projectsFrom(<T,>() => typed as T) : [];
      if (keys.length) await poCfg().update('projects', keys, vscode.ConfigurationTarget.Global);
      return keys;
    },
    refinement: (key) => state.refinePhases(key),
    refinementTrail: (key) => state.refineTrail(key),
    research: (key) => {
      const snap = poResearch()?.snapshot(key);
      const patch = snap ? researchPatch(snap, { overrules: poResearch()?.decisions(key).overrules ?? [], draft: !/^[A-Za-z][A-Za-z0-9_]+-\d+$/.test(key) }) : undefined;
      // What research writes into the description, and its verdicts on the edge cases, shown where the findings are
      const description = snap && (snap.status === 'done' || snap.status === 'answered-now') ? poResearch()?.section(key) : undefined;
      const edges = snap?.edges;
      const edgeLine = edges?.length ? `Research settled ${edges.filter((e) => e.state === 'settled').length} of ${edges.length} edge case${edges.length === 1 ? '' : 's'}; ${edges.filter((e) => e.state !== 'settled').length ? 'the rest go to a developer (Inconclusive)' : 'none is left for a developer'}.` : undefined;
      return patch?.research ? { ...patch, research: { ...patch.research, ...(description ? { description } : {}), ...(edgeLine ? { edgeLine } : {}) } } : patch;
    },
    autonomy: { page: () => poAutonomyPage() ?? { on: { sync: false, researchFirst: false, exactMatches: false, linkDuplicates: false, settle: false, createWhenConfirmed: false }, stopped: false, log: [] }, stopAll: async () => (await vscode.commands.executeCommand('jobs.stopAll').then(undefined, () => undefined), 'Stop all is on: every autonomous switch is off and steps in flight are stopped.') },
    answer: (key) => {
      const svc = poResearch();
      const snap = svc?.snapshot(key);
      return snap ? researchedAnswer(snap, new Set(svc!.decisions(key).overrules.map((o) => o.findingId))) : undefined;
    },
    readiness: async (key) => {
      const svc = poResearch();
      if (!svc) return undefined;
      const r = await svc.readiness(key);
      const live = svc.snapshot(key);
      return readinessView(r, { research: live && (live.status === 'running' || live.status === 'pending') ? 'running' : live ? 'rerun' : 'run', ...(svc.decisions(key).skipped ? { skipped: svc.decisions(key).skipped!.reason.trim() || 'No reason given' } : {}) });
    },
    events: poEvents(),
    isCollapsed: (g) => prefs.isCollapsed(g),
    setCollapsed: (g, c) => prefs.setCollapsed(g, c),
    focused: () => vscode.window.state.focused,
    now: () => Date.now(),
    changed: hooks.changed,
    // Classification on a Jira ticket: what the project already uses. picked in the page's own dropdowns (no editor pick); the write asks its own yes after
    ...(tickets ? { classifyLists: tickets.lists } : {}),
    watch: {
      watcher,
      move: { jira, choose, runId: () => `po-board-${Date.now().toString(36)}-${++moveRun}`, now: () => Date.now() },
      ...(hooks.itsm ? { itsm: hooks.itsm } : {}),
      itsmMap: () => poCfg().get<Record<string, string>>('itsm') ?? {},
      addBoard,
      removeBoard,
      // the order is saved with the boards themselves (no read again: the boards are the same)
      reorderBoards: async (ids: number[]) => saveBoards(ids),
      openUrl: (url: string) => void vscode.env.openExternal(vscode.Uri.parse(url)),
      order: {
        get: (id: number) => context.globalState.get<Record<string, string>>('jobs.po.boardOrder.v1')?.[String(id)],
        set: (id: number, by: string) => void context.globalState.update('jobs.po.boardOrder.v1', { ...(context.globalState.get<Record<string, string>>('jobs.po.boardOrder.v1') ?? {}), [String(id)]: by }),
      },
      issueUrl: (key: string) => (jira.baseUrl() && /^[A-Z][A-Z0-9_]*-\d+$/.test(key) ? `${jira.baseUrl(key)}/browse/${key}` : undefined),
      boardUrl: (id: number) => (jira.baseUrl() ? `${jira.baseUrl(id)}/secure/RapidBoard.jspa?rapidView=${id}` : undefined),
    },
    ...(tickets
      ? {
          create: { registry, tickets: tickets.service, lists: tickets.lists, confirm, projectName: (p: string) => names(p), autoFill: () => vscode.workspace.getConfiguration('jobs.po').get<boolean>('fillGapsOnConfirm', true) },
          batch: { registry, batches: tickets.batches, lists: tickets.lists, confirm, projectName: (p: string) => names(p) },
          // New ticket's Draft, when its rule cannot tell one ticket from several: one small model call; a secret in the text, no model or no answer is no answer
          shape: async (text: string) => {
            const model = poShapeModel();
            if (!model || (await model.hasSecret?.(text))) return undefined;
            return shapeAnswer(await model.ask(shapePrompt(text)));
          },
          board: {
            jira,
            lifecycle,
            pace: jiraPacer(),
            projects: () => projects().map((key) => ({ key, ...(names(key) ? { name: names(key)! } : {}) })),
            drafts: () => tickets.store.all().map((t) => tickets.store.asBatchDraft(t.id)).filter((d): d is NonNullable<typeof d> => !!d).map((d) => { const total = tickets.creations.list().find((r) => r.number === d.id)?.gapsTotal; return total ? { ...d, gapsTotal: total } : d; }),
            agentDrafting: () => new Set((refresher.view?.running ?? []).filter((i) => i.kind === 'drafting').map((i) => i.key)),
            movedBack: (project) => new Map((refresher.view?.needsYou ?? []).filter((i) => i.movedBack && i.project === project).map((i) => [i.key, i.movedBack?.from ?? 'its stage'] as [string, string])),
            registry,
            confirm,
            choose,
            ask: async (prompt, placeHolder) => {
              const a = await askPerson({ kind: 'input', title: prompt, ...(placeHolder ? { placeholder: placeHolder } : {}) });
              return a.ok ? a.value : undefined;
            },
            ...(poCloseGuard() ? { guard: poCloseGuard()! } : {}),
            ...(poSources() ? { readSource: (source: 'ticket' | 'page', ref: string) => poSources()!.read(source, ref) } : {}),
            prefs: new BoardPrefs(context.globalState),
            now: () => Date.now(),
          },
          localCreations: () => tickets.creations.list(),
          localDrafts: () => tickets.drafts.all(),
          // Create story on an open ITSM ticket: one draft per ticket, filled from it; the project asked when several (the mapped one first).
          itsmStories: { byItsm: (n: string) => tickets.service.byItsm(n), start: (project: string, seed: Parameters<typeof tickets.service.startFromItsm>[1]) => tickets.service.startFromItsm(project, seed) },
          chooseProject: async (list: string[], title: string) => {
            const a = await askPerson({ kind: 'pick', title, detail: 'The Jira project of the new story (nothing is written until you dispatch it).', multi: false, options: list.map((key) => ({ id: key, label: key, ...(names(key) ? { note: names(key)! } : {}) })), likely: list.slice(0, 1), search: 'Search projects', done: 'Use this project' });
            return a.ok ? a.value : undefined;
          },
        }
      : {}),
  });
  names = (p) => surface.projectName(p);
  surface.start();
  context.subscriptions.push({ dispose: () => surface.dispose() }, { dispose: onPoTrackerRead(() => surface.viewChanged()) }, { dispose: onPoTicketChange(() => surface.ticketChanged()) }, { dispose: onPoResearchChange(() => surface.researchChanged()) });
  void surface.loadCounts();
  return surface;
}

/** The same board ids, in any order. */
function sameIds(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
  const x = [...(a ?? [])].map(Number).sort((m, n) => m - n);
  const y = [...(b ?? [])].map(Number).sort((m, n) => m - n);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}
