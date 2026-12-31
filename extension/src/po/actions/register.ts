// / S2: the only PO-actions file that imports `vscode`. Registers the thirty `jobs.po.<id>` commands and the `jobs_po<Id>` chat tools over
// the one registry (the declarations are in package.json; po/actions/registry.test.ts pins them equal). Never imported by a test.

import { PendingHub, setPendingHub } from '../pending/hub.js';
import { jiraPacer } from '../../jira/pacer.js';
import { readyMoveOf } from '../boards/readyMove.js';
import { setPoHandover } from '../handover.js';
import { contextToolRegistrar } from '../../lmtools/contributedVscode.js';
import * as vscode from 'vscode';
import { askYes } from '../../cockpit/pageAskVscode.js';
import { getBudgetHub } from '../../budget/hub.js';
import { vsCodeJira } from '../../jira/vscodeJira.js';
import type { LmToolDeps } from '../../lmtools/core.js';
import { invokeGuarded } from '../../lmtools/core.js';
import type { DegradedMonitor } from '../../degraded/monitor.js';
import type { SidecarManager } from '../../sidecarManager.js';
import { poLmTools, runPoCommand, type PoCommandUi } from './adapters.js';
import { poEvents } from './bus.js';
import { FileWriteLog } from './approvalLog.js';
import { JiraPoWriter } from './jiraWriter.js';
import { lazyHolder } from './lazyWriter.js';
import { JiraReactions } from './jiraReactions.js';
import { commandIdOf, PoActionRegistry } from './registry.js';
import { PO_ACTIONS } from './actions.js';
import { PoLocalState } from './state.js';
import { lifecycleFrom, poProjectsFrom, staleDaysFrom } from './lifecycleConfig.js';
import { poChangeBook } from '../tracker/changeBook.js';
import { CreationBook, DraftNumbers } from '../tracker/creations.js';
import { readTracker } from '../tracker/sources.js';
import type { TrackerView } from '../tracker/types.js';
import { PoRefresher } from '../refresh.js';
import { currentMode } from '../../mode/statusBar.js';
import { isPoMode, modeChanges } from '../../mode/modeChanges.js';
import { workLedger } from '../../cockpit/ledgerHub.js';
import { vsCodeConfluence } from '../../confluence/vscodeConfluence.js';
import { makeCloseGuard } from '../board/guard.js';
import { poLookups } from '../board/lookups.js';
import { makeSourcePort } from '../board/sources.js';
import { hiddenTypesFrom } from '../../inbox/board.js';
import { AcceptanceFieldResolver } from '../../live/acceptanceField.js';
import { sidecarAcChecker } from '../../research/po/acChecker.js';
import { createdTitle, creatingTitle, DRAFT_NUMBER_RE } from '../tracker/creations.js';
import { researchApplied } from '../create/researchApply.js';
import { PO_AGENT } from '../../chats/agents.js';
import { poTools } from '../../chats/poTools.js';
import { questionLine } from '../../chats/chatActivity.js';
import { chatActivityNow } from '../../chats/chatActivityVscode.js';
import { inLane } from '../../lmtools/ticketLane.js';
import { chatSwitchTarget, chatSwitcher } from '../../chats/switchVscode.js';
import { firstMessage, openItemChat, renameDraftChat, type DraftChatDeps } from '../create/draftChat.js';
import type { PoGatePort } from './types.js';
import { getModelServices } from '../../models/register.js';
import { BatchBook } from '../batch/book.js';
import { BatchService } from '../batch/service.js';
import { CombinedDrafts } from '../create/drafts.js';
import { ProjectListsReader } from '../create/lists.js';
import { defaultTeamResolver } from '../../jira/team.js';
import { routedPoModel } from '../create/modelPort.js';
import { creationPatch, TicketService } from '../create/service.js';
import { TicketDraftStore } from '../create/store.js';
import { createPoResearch } from '../../research/po/serviceVscode.js';
import type { PoResearchService } from '../../research/po/service.js';
import { poAutonomyState } from '../../research/po/poAutonomyVscode.js';
import { AutonomyLog, type LoggedAct } from '../../research/po/autonomyActs.js';
import { JsonFile } from '../../research/po/fileStore.js';
import type { PoAutonomyPort } from './types.js';
import { PO_SWITCHES, PO_SWITCH_INFO, type PoSwitchId } from '../../research/po/poAutonomy.js';
import { AutonomyRunner } from './autonomyRunner.js';
import { join } from 'node:path';
import { runAutonomous, switchOn, type AutonomousLogEntry } from '../../research/po/poAutonomy.js';
import { suspendedReason } from '../../autonomy/state.js';

let registry: PoActionRegistry | undefined;
let autonomyLog_: AutonomyLog | undefined;
let autonomyPage_: (() => import('../cockpit/autonomyView.js').AutonomyPageState) | undefined;
/** The PO autonomy page's state (switches, Stop all, the log). */
export const poAutonomyPage = (): import('../cockpit/autonomyView.js').AutonomyPageState | undefined => autonomyPage_?.();
let autonomyRunner_: AutonomyRunner | undefined;
/** The persisted autonomy log (the autonomy page reads it). */
export const poAutonomyLog = (): AutonomyLog | undefined => autonomyLog_;
let research_: PoResearchService | undefined;
const researchListeners = new Set<() => void>();
/** The window's research service (the panel draws its runs) and a way to hear when a run changed. */
export const poResearch = (): PoResearchService | undefined => research_;
export function onPoResearchChange(l: () => void): () => void {
  researchListeners.add(l);
  return () => void researchListeners.delete(l);
}
type TicketParts = { store: TicketDraftStore; service: TicketService; creations: CreationBook; lists: ProjectListsReader; batches: BatchService; drafts: CombinedDrafts };
let ticketParts: TicketParts | undefined;
const ticketListeners = new Set<() => void>();

/** The PO surface asks to hear when a ticket draft changed (typed, proposed, created), so it redraws the template and the tracker rows. */
/** The editor side of a draft's chat: the window's one ChatSwitcher, the command bridge, the pause between chat commands. Undefined before the switcher exists. */
function chatDeps(): DraftChatDeps | undefined {
  const switcher = chatSwitcher();
  if (!switcher) return undefined;
  return {
    switcher,
    exec: (command, ...args) => Promise.resolve(vscode.commands.executeCommand(command, ...args)),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    target: chatSwitchTarget,
    trace: (l) => console.log(l),
  };
}

export function onPoTicketChange(listener: () => void): () => void {
  ticketListeners.add(listener);
  return () => void ticketListeners.delete(listener);
}

/** The Create parts of this window (the template view reads and acts through them). */
export function poTickets(): TicketParts | undefined {
  return ticketParts;
}
let refresher: PoRefresher<TrackerView> | undefined;
const viewListeners = new Set<() => void>();

/** The PO surface asks to hear when the tracker was read again (by the schedule or the Refresh button). */
export function onPoTrackerRead(listener: () => void): () => void {
  viewListeners.add(listener);
  return () => void viewListeners.delete(listener);
}

const readLifecycleConfig = () => {
  const c = vscode.workspace.getConfiguration('jobs.po');
  return lifecycleFrom((k) => c.get(k));
};

/**
 * The window's PO tracker refresh (S1's Refresh button calls `poRefresher()?.refresh()`; its `view` is the last read). It runs only in PO mode: 1 minute
 * while the window is focused, 30 minutes while it is not, a read at once when PO mode is switched on.
 */
export function poRefresher(): PoRefresher<TrackerView> | undefined {
  return refresher;
}

/** The ONE close safeguard (the Board's menu asks it, and `closeTicket` asks it again at write time) and the sources of a dispatched draft. */
let closeGuard_: import('../actions/types.js').PoCloseGuardPort | undefined;
let sourcePort_: import('../actions/types.js').PoSourcePort | undefined;
/** The one approval-gated Jira writer, for the follow-up story a review dispute may create (with the person's consent). Undefined until the PO tools are registered. */
const poWriterHolder = lazyHolder<JiraPoWriter>();
/** Built on first use from the deps `registerPoActions` armed at activation, so no PO surface or cockpit has to open first. */
export const poJiraWriter = (): import('../actions/types.js').PoWriter | undefined => poWriterHolder.get();
export const poCloseGuard = (): import('../actions/types.js').PoCloseGuardPort | undefined => closeGuard_;
export const poSources = (): import('../actions/types.js').PoSourcePort | undefined => sourcePort_;
/** The small model New ticket's Draft asks when its rule cannot tell one ticket from several (the `summarize` role, the same guards). */
let shapeModel_: (() => import('../create/propose.js').PoModelPort | undefined) | undefined;
export const poShapeModel = (): import('../create/propose.js').PoModelPort | undefined => shapeModel_?.();

/** The window's registry (the PO surface of S1 dispatches panel acts through it). */
export function poRegistry(): PoActionRegistry | undefined {
  return registry;
}

const ui: PoCommandUi = {
  // In the cockpit page when it shows (the same words, the same Allow), else the modal
  confirm: (text) => askYes(`J.O.B.S wants to: ${text}`, undefined, 'Allow'),
  say: (text, level) => void (level === 'warn' ? vscode.window.showWarningMessage(text) : vscode.window.showInformationMessage(text)),
};

export function registerPoActions(context: vscode.ExtensionContext, sidecar: SidecarManager, getDegraded: () => DegradedMonitor | undefined): void {
  const storagePath = context.globalStorageUri.fsPath;
  const jira = vsCodeJira(context, (l) => console.log(l));
  const gate: PoGatePort = {
    stopped: async () => {
      try {
        return (await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped;
      } catch {
        return true; // cannot tell: refuse
      }
    },
    mode: async () => {
      try {
        return (await sidecar.request<{ mode: string }>('mode/get', {})).mode === 'po' ? 'po' : 'dev';
      } catch {
        return 'dev';
      }
    },
  };
  const reactions = new JiraReactions(jira, (l) => console.log(l)); // Jira's native thumbs: probed once per session, fail-closed; the ADD request is untested (jira/reactions.ts)
  // The ONE writer, armed as soon as its deps exist (before the long PO setup below); the first caller of `poJiraWriter()` or this function builds it, every caller gets the same instance.
  poWriterHolder.arm(
    () =>
      new JiraPoWriter({
        jira,
        reactions,
        trace: (l) => console.log(l),
        gate,
        log: new FileWriteLog(storagePath),
        acceptanceField: () => vscode.workspace.getConfiguration('jobs').get<string>('jira.acceptanceCriteriaField'),
        delivered: (key, step) => void getBudgetHub()?.deliver(key, step), // local spend sum only, never written to Jira
      }),
  );
  const state = new PoLocalState(context.workspaceState);
  const numbers = new DraftNumbers(context.workspaceState);
  const creations = new CreationBook(context.workspaceState, numbers);
  const batchBook = new BatchBook(context.workspaceState);
  let batchService: BatchService | undefined;
  const lists = new ProjectListsReader({ jira, team: () => defaultTeamResolver(jira) }); // the project's Plans team, shown and asked in Create
  // The Create drafts: local until created; every change follows into the tracker's record of the draft and tells the surface.
  const store: TicketDraftStore = new TicketDraftStore(context.workspaceState, {
    lifecycle: readLifecycleConfig,
    onChange: (d) => {
      creations.update(d.id, creationPatch(d));
      batchService?.onTicketChange(d); // a line of a batch: the batch's record follows it
      ticketListeners.forEach((l) => l());
    },
    shared: (batchId) => batchBook.shared(batchId),
  });
  const poCfg = () => vscode.workspace.getConfiguration('jobs.po');
  const service = new TicketService({
    store,
    creations,
    projects: () => poProjectsFrom((k) => poCfg().get(k)),
    lists: (project) => lists.read(project),
    peekLists: (project) => lists.peek(project),
    research: (id) => research_?.digest(id),
    model: () =>
      routedPoModel({
        provider: () => getModelServices()?.provider,
        stopped: () => gate.stopped(),
        scan: async (text) => (await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true,
      }),
    // A draft started from ad-hoc work (jobsPoNewTicket fromAdhoc): the item by its id or its name as the cockpit shows it, and what was done in it
    adhoc: {
      find: (hint) => {
        const h = hint.trim().toLowerCase();
        const all = (workLedger()?.list() ?? []).filter((r) => r.kind === 'adhoc');
        const hit = all.find((r) => r.id.toLowerCase() === h) ?? all.filter((r) => (r.title ?? '').trim().toLowerCase() === h || (r.chat ?? '').trim().toLowerCase() === h).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
        return hit ? { id: hit.id, ...(hit.title ? { title: hit.title } : {}) } : undefined;
      },
      // Imported when used: adhoc/panel.ts reaches this module back through the pipeline host (a require cycle at load).
      context: async (id) => (await import('../../adhoc/panel.js')).adhocWorkReader()?.(id),
    },
  });
  shapeModel_ = () =>
    routedPoModel({
      provider: () => getModelServices()?.provider,
      stopped: () => gate.stopped(),
      scan: async (text) => (await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true,
      role: 'summarize',
    });
  setPoHandover((source, items) => service.handoverFromDev(source, items)); // a Dev run's follow-ups land here as local drafts
  context.subscriptions.push({ dispose: () => setPoHandover(undefined) });
  const drafts = new CombinedDrafts(store);
  batchService = new BatchService({
    store,
    book: batchBook,
    numbers,
    creations,
    projects: () => poProjectsFrom((k) => poCfg().get(k)),
    lists: (project) => lists.read(project),
    research: (id) => research_?.digest(id),
    model: () =>
      routedPoModel({
        provider: () => getModelServices()?.provider,
        stopped: () => gate.stopped(),
        scan: async (text) => (await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true,
      }),
    jira,
    decisions: { open: (d) => state.openDecision(d), resolve: (id) => state.resolveDecision(id) },
  });
  ticketParts = { store, service, creations, lists, batches: batchService, drafts };
  // Hardline 3: read-only lookups of what Dev mode already knows (the branches that name the ticket, its open pull requests) and the work ledger; checked at write time.
  const closeGuard = makeCloseGuard({
      jira,
      branches: async (key) => {
        if (!poLookups.branches) throw new Error('the branch lookup is not ready yet: open the J.O.B.S cockpit once');
        return poLookups.branches(key);
      },
      prs: async (key) => {
        if (!poLookups.prs) throw new Error('the pull request lookup is not ready yet: open the J.O.B.S cockpit once');
        return poLookups.prs(key);
      },
      run: (key) => workLedger()?.list().find((r) => (r.key ?? '').toUpperCase() === key.toUpperCase() && (r.status === 'running' || r.status === 'waiting'))?.title,
  });
  const sourcePort = makeSourcePort({ jira, confluence: { view: (ref, format) => vsCodeConfluence(context, (l) => console.log(l)).view(ref, format), search: (q) => vsCodeConfluence(context, (l) => console.log(l)).search(q) } });
  const poWriter = poWriterHolder.get()!; // armed above, right after the gate and the reactions exist
  const registryWriter = (): JiraPoWriter => poWriter;
  const autonomy = poAutonomyState(() => suspendedReason() !== undefined);
  const autoLog = (e: AutonomousLogEntry): void => console.log(`[jobs-po-autonomy] ${e.switch} ${e.key}: ${e.what}${e.undoable ? ' (undoable)' : ''}`);
  research_ = createPoResearch({
    context,
    sidecar,
    stopped: () => gate.stopped(),
    draft: (id) => store.get(id),
    changed: () => researchListeners.forEach((l) => l()),
    syncDefault: () => switchOn(autonomy, 'sync'),
    // Link duplicates: after research, a probable duplicate is linked as "relates to" (never closed) ONLY with that switch on; logged with its switch.
    finished: (key, snap) => {
      // On a draft, research settles what it can by itself: each edge case gets its verdict, and the edge cases and criteria it found are added
      if (DRAFT_NUMBER_RE.test(key)) {
        const ev = researchApplied(store.get(key), snap, (id) => research_?.decisions(key).overrules.some((o) => o.findingId === id) === true);
        if (ev) {
          try {
            store.applyModel(key, ev);
            void research_?.adopt(key);
          } catch (err) {
            console.log(`[jobs-research] ${key}: the research results were not applied: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      for (const f of snap.findings.filter((x) => x.kind === 'duplicate')) {
        const other = f.evidence.find((c) => c.kind === 'ticket');
        if (!other || other.kind !== 'ticket' || !/^[A-Z][A-Z0-9_]*-\d+$/.test(key)) continue;
        void runAutonomous('linkDuplicates', autonomy, { key, what: `linked to ${other.key} as relates to`, now: () => Date.now(), log: autoLog }, () => registryWriter().apply({ kind: 'link', key, to: other.key }, { via: 'command-confirmed', text: `Link ${key} to ${other.key} as relates to (the Link duplicates switch)` })).catch(() => undefined);
      }
    },
  });
  // Research first: a developer's question (Needs you, "pending") arrives with the researched answer; the run is started on its own, never asking the person anything.
  context.subscriptions.push({
    dispose: onPoTrackerRead(() => {
      const view = refresher?.view;
      for (const item of view?.needsYou ?? []) {
        // a developer's question, and a story that moved back with no reason given (research looks for the reason)
        const wants = item.kind === 'developer-question' || (item.kind === 'moved-back' && !item.movedBack?.reason);
        if (!wants || research_?.snapshot(item.key)) continue;
        void runAutonomous('researchFirst', autonomy, { key: item.key, what: item.kind === 'moved-back' ? 'looked for why it moved back' : 'researched the question before showing it', now: () => Date.now(), log: autoLog }, () => research_!.start(item.key, { silent: true })).catch(() => undefined);
      }
    }),
  });
  // PO autonomy: the persisted log, the runner that acts on draft changes (Exact matches, Create when confirmed) and on tracker reads (Settle), and the port the actions and the page use.
  const autonomyLog = new AutonomyLog(new JsonFile<LoggedAct[]>(join(storagePath, 'po-research', 'autonomy-log.json'), () => []));
  autonomyLog_ = autonomyLog;
  autonomyPage_ = () => {
    const stopped = suspendedReason() !== undefined;
    const label = (id: string): string => PO_SWITCH_INFO[id as PoSwitchId].label;
    const ago = (at: number): string => ((m) => (m < 60 ? `${Math.max(1, m)} m` : m < 1440 ? `${Math.floor(m / 60)} h` : `${Math.floor(m / 1440)} d`))(Math.floor((Date.now() - at) / 60_000));
    return { on: Object.fromEntries(PO_SWITCHES.map((id) => [id, switchOn(autonomy, id)])) as Record<PoSwitchId, boolean>, stopped, log: [...autonomyLog.list()].reverse().slice(0, 12).map((e) => ({ id: e.id, when: ago(e.at), switchLabel: label(e.switch), key: e.key, what: e.what, undoable: e.undoable, undone: e.state === 'undone' })) };
  };
  const autonomyPort: PoAutonomyPort = {
    isOn: (id) => switchOn(autonomy, id as PoSwitchId),
    set: async (id, on) => {
      await vscode.workspace.getConfiguration('jobs.po.autonomy').update(id, on, vscode.ConfigurationTarget.Global);
      return `${PO_SWITCH_INFO[id as PoSwitchId].label} is ${on ? 'on' : 'off'}.`;
    },
    undo: (logId) => autonomyRunner_?.undo(logId) ?? { ok: false, message: 'The autonomy runner is not ready yet.' },
  };
  autonomyRunner_ = new AutonomyRunner({
    state: autonomy,
    log: autonomyLog,
    drafts: store,
    lists: async (project) => {
      const l = await lists.read(project);
      return { epics: l.epics, labels: l.labels, components: l.components };
    },
    decisions: { open: (key) => state.openDecisions(key), resolve: (id) => state.resolveDecision(id) },
    readiness: async (id) => {
      if (!research_) throw new Error('research is not ready');
      return research_.readiness(id);
    },
    registry: { invoke: (id, raw, call) => registry!.invoke(id, raw, call), confirmationFor: (id, raw) => registry!.confirmationFor(id, raw) },
    fresh: async (key) => {
      const raw = (await jira.issue(key, ['description', 'labels', 'components', 'parent'])) as { fields?: Record<string, unknown> };
      const f = raw.fields ?? {};
      return { description: typeof f['description'] === 'string' ? f['description'] : '', labels: Array.isArray(f['labels']) ? (f['labels'] as unknown[]).map(String) : [], components: Array.isArray(f['components']) ? (f['components'] as { name?: string }[]).map((c) => String(c.name ?? '')).filter(Boolean) : [], ...((f['parent'] as { key?: string } | undefined)?.key ? { epic: (f['parent'] as { key: string }).key } : {}) };
    },
    changeBefore: async (key, changeId) => (await poChangeBook().get(key, changeId))?.before,
    lifecycleLabels: () => ((l) => [l.refineByDevs, l.poCheck, l.backlogReady])(readLifecycleConfig()),
    now: () => Date.now(),
    trace: (l) => console.log(l),
    changed: () => ticketListeners.forEach((l) => l()),
  });
  context.subscriptions.push(
    { dispose: onPoTicketChange(() => void autonomyRunner_?.onDraftChange()) },
    { dispose: onPoResearchChange(() => void autonomyRunner_?.onDraftChange()) },
    { dispose: onPoTrackerRead(() => void autonomyRunner_?.onTrackerRead().then((n) => n.length > 0 && viewListeners.forEach((l) => l()))) },
  );
  closeGuard_ = closeGuard;
  sourcePort_ = sourcePort;
  // Chat first: what the chat asks to write waits in Pending changes until the person's Apply in the panel; sets of tickets are read here (read-only)
  const pendingHub_ = new PendingHub({
    registry: () => registry,
    search: (q) => jira.search({ jql: q.jql, startAt: q.startAt, maxResults: q.maxResults, fields: ['summary', 'status', 'labels', 'issuetype'] }),
    projects: () => poProjectsFrom((k) => poCfg().get(k)),
    lifecycle: readLifecycleConfig,
    pace: jiraPacer(),
    memento: context.workspaceState,
    now: () => Date.now(),
    trace: (l) => console.log(l),
    refreshed: async () => void (await refresher?.refresh().catch(() => undefined)),
  });
  setPendingHub(pendingHub_);
  context.subscriptions.push({ dispose: () => setPendingHub(undefined) });
  registry = new PoActionRegistry({
    gate,
    autonomy: autonomyPort,
    // ONE writer for everything that reaches Jira: the logged approval, the re-check at write time and the provenance marker live here (jiraWriter.ts).
    writer: poWriter,
    reactions,
    state,
    drafts,
    tickets: service,
    batches: batchService,
    guard: closeGuard,
    sources: sourcePort,
    research: research_,
    changes: poChangeBook(),
    view: {
      focus: async () => void (await vscode.commands.executeCommand('jobs.openCockpit').then(undefined, () => undefined)), // the PO surface subscribes to the `focus` event
      openInJira: async (key) => {
        const url = `${jira.baseUrl(key)}/browse/${encodeURIComponent(key)}`;
        await vscode.env.openExternal(vscode.Uri.parse(url));
        return url;
      },
      openInChat: async (key) => {
        // The item's own chat through the ChatSwitcher (created once, named with Copilot's `/rename`, the same path Dev's ad-hoc chats use): "Creating - Ticket #n" / "PO - KEY".
        const deps = chatDeps();
        if (deps) return openItemChat(key, deps, batchService?.info(key)?.lines);
        const title = DRAFT_NUMBER_RE.test(key) ? creatingTitle(key) : createdTitle(key);
        poTools.opens({ agent: PO_AGENT });
        await vscode.commands.executeCommand('workbench.action.chat.open', { mode: PO_AGENT, query: firstMessage(key), isPartialQuery: false }).then(undefined, () => undefined);
        return title;
      },
      openBoard: async (project) => {
        await vscode.commands.executeCommand('jobs.openCockpit').then(undefined, () => undefined);
        poEvents().emit({ type: 'board', ...(project ? { project } : {}), at: Date.now() }); // the PO surface subscribes to the `board` event
        return `The Board${project ? ` of ${project}` : ''} is opening.`;
      },
      renameChat: async (draftNo, key) => {
        const deps = chatDeps();
        return deps ? renameDraftChat(draftNo, key, deps) : { renamed: false };
      },
    },
    events: poEvents(),
    lifecycle: readLifecycleConfig,
    readyMove: (key) => readyMoveOf(key),
    now: () => Date.now(),
    trace: (l) => console.log(l),
    pending: pendingHub_,
  });
  for (const d of PO_ACTIONS) {
    context.subscriptions.push(vscode.commands.registerCommand(commandIdOf(d.id), (args?: unknown) => runPoCommand(registry!, ui, d.id, args)));
  }
  // `J.O.B.S: Create story` (jobs.createStory) was the pre-2.3 sidecar flow with its own Jira writer; it is retired. The command stays and starts a new ticket.
  context.subscriptions.push(vscode.commands.registerCommand('jobs.createStory', () => runPoCommand(registry!, ui, 'newTicket', {})));
  let self: { name: string; displayName: string } | undefined;
  refresher = new PoRefresher<TrackerView>({
    read: async () => {
      const cfg = vscode.workspace.getConfiguration('jobs');
      const poCfg = vscode.workspace.getConfiguration('jobs.po');
      const get = <T,>(k: string): T | undefined => poCfg.get<T>(k);
      // No project picked: nothing is asked of Jira at all (the tracker says "pick your projects").
      const me = poProjectsFrom(get).length > 0 ? (self ??= await jira.myself()) : { name: '', displayName: '' };
      const priorities = jira.priorities ? (await jira.priorities().catch(() => [])).map((p) => p.name) : [];
      return readTracker({
        jira,
        projects: () => poProjectsFrom(get),
        creations,
        // A PO agent whose chat (`PO - KEY`) asks the person waits on them too: its question rides on its record (Needs input)
        ledger: () =>
          (workLedger()?.list() ?? []).map((r) => {
            if (r.asks?.length || r.kind !== 'agent' || !r.key || r.responded) return r;
            const a = chatActivityNow(r.chat ?? `PO - ${r.key}`);
            return a?.kind === 'question' && Date.now() - a.since < 24 * 3_600_000 ? { ...r, asks: [{ gateId: 'chat', text: questionLine(a.text), since: a.since }] } : r;
          }),
        context: () => ({ now: Date.now(), me: { name: me.name, displayName: me.displayName }, lifecycle: readLifecycleConfig(), staleDays: staleDaysFrom(get), priorities, changeKept: (k, c) => state.changeKept(k, c), acknowledgedAt: (k) => state.acknowledgedAt(k), leftOf: (k) => state.leftOf(k) }),
        drafts,
        research: () => research_?.agentRuns() ?? [],
        changes: poChangeBook(),
        state,
        acChecker: sidecarAcChecker(sidecar),
        watching: {
          // the Definition of Ready of a ticket made outside J.O.B.S is judged from the Watching read itself: the Acceptance Criteria field rides along in the same search
          textFields: async () => ({ acFields: await new AcceptanceFieldResolver(jira, () => cfg.get<string>('jira.acceptanceCriteriaField')).fieldIds().catch(() => [] as string[]), lifecycleLabels: ((l) => [l.refineByDevs, l.poCheck, l.backlogReady])(readLifecycleConfig()) }),
          boardId: () => Number(cfg.get<number>('jira.boardId', 0)) || undefined,
          boardOnly: () => cfg.get<boolean>('jira.boardOnly', true) !== false,
          hiddenTypes: () => hiddenTypesFrom((k) => cfg.get<unknown>(k)),
          trace: (l) => console.log(l),
        },
      });
    },
    active: () => isPoMode(currentMode()),
    onView: () => viewListeners.forEach((l) => l()),
    focused: () => vscode.window.state.focused,
    timers: { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    log: (l) => console.log(l),
  });
  context.subscriptions.push(
    { dispose: () => (refresher?.dispose(), (refresher = undefined)) },
    modeChanges.on(() => refresher?.modeChanged()),
    vscode.window.onDidChangeWindowState(() => refresher?.setFocused()),
  );
  refresher.start();
  const guardDeps = { sidecar, degraded: getDegraded, storagePath, workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath, trace: (l: string) => console.log(l) } as unknown as LmToolDeps;
  for (const def of poLmTools(() => registry)) {
    context.subscriptions.push(
      contextToolRegistrar(context).register(def.name, {
        async invoke(options, token) {
          const text = await inLane(def.name, options.input as Record<string, unknown>, token, () => invokeGuarded(def, options.input as Record<string, unknown>, guardDeps), console.log);
          return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(text)]);
        },
        prepareInvocation: def.confirmation
          ? (options) => {
              if (def.needsConfirmation && !def.needsConfirmation(options.input as Record<string, unknown>)) return { invocationMessage: def.invocation?.({}) ?? `J.O.B.S: ${def.name}` };
              const c = def.confirmation!(options.input as Record<string, unknown>);
              return { invocationMessage: def.invocation?.({}) ?? `J.O.B.S: ${def.name}`, confirmationMessages: { title: c.title, message: c.message } };
            }
          : (options) => ({ invocationMessage: def.invocation?.(options.input as Record<string, unknown>) ?? `J.O.B.S: ${def.name}` }),
      }),
    );
  }
}
