// The cockpit's editor wiring: `jobs.openCockpit`, the one J.O.B.S screen. Two panes (Queue left, Focus centre) under a
// top bar. It reuses what the viewers, the Inbox and Home already read: the PR listing and the Jira board (the same services, cache and
// refresh controllers' rules), the lifecycle's waiting questions, the decide engine's pending decisions, the acceptance runtime's story
// and double-check (stage A), and the work ledger (ad-hoc work, pipeline runs, dispatched agents). Never imported by a test (needs
// `vscode`); the logic is model.ts, focus.ts, render.ts, startControl.ts and ledger.ts.
//
//   jobs.openCockpit [{id?|key?|repo?, number?}]   open (or reveal) the cockpit, optionally on one item
//   jobs.cockpit.focusCommand                      Ctrl K: focus the command box
//   jobs.cockpit.select {id|key|repo,number}       what a toast, the bell or another panel calls to land on an item
//
// Nothing polls while the panel is closed or hidden. The old panels (Home, Inbox, PRs Viewer, Ticket Viewer) stay reachable.

import { DocsTicketStore } from '../devagent/pipeline/docsTicket.js';
import { prCheckRunsBody, readSuitesNotForThePr } from '../github/prChecks.js';
import { buildLine, loadedBuild } from '../loadedBuild.js';
import { iconFiles } from '../ui/icons.js';
import * as vscode from 'vscode';
import { chatTargetOf as chatTargetPure, type ChatTarget } from './chatTarget.js';
import { cockpitHome, isWelcomeTab } from './placement.js';
import { acceptanceRuntime } from '../acceptance/acceptanceVscode.js';
import type { DoubleCheckResult } from '../acceptance/doubleCheck.js';
import type { TicketStory } from '../acceptance/story.js';
import { flowIsAtWork, isAutonomous, onSkipsChanged, setFlowAtWork, skipState, suspendedReason } from '../autonomy/state.js';
import { poAutonomousCount } from '../research/po/poAutonomyVscode.js';
import { PO_SWITCHES } from '../research/po/poAutonomy.js';
import { FileBacklogStore } from '../backlog/store.js';
import { badgeOf, markRefined } from '../backlog/types.js';
import { creditsSummary } from '../budget/index.js';
import { describeCredits } from '../context/session.js';
import { activeSession, contextReadout, masterSession } from '../context/register.js';
import { contextText, readoutTone } from '../context/indicator.js';
import type { ControlState } from '../control/ports.js';
import { getDecideEngine } from '../decide/panel.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { inboxShared, onInboxPoll } from '../inbox/panel.js';
import { ItsmActivity, FileItsmActivityStore } from '../itsm/activity.js';
import type { ItsmChange } from '../itsm/diff.js';
import { ItsmFeed } from '../itsm/feed.js';
import { setStopReason, stopReason } from '../control/stopReason.js';
import { classChips, hiddenClassSet, isHiddenClass, noteItsmTypes } from '../itsm/classes.js';
import type { ItsmRecord } from '../itsm/types.js';
import { effectiveFilter } from '../itsm/filterTest.js';
import { FileItsmLinkStore, ItsmLinks } from '../itsm/links.js';
import { ItsmHost, ITSM_ACTS } from '../itsm/host.js';
import { syncStoryLinks } from '../itsm/createStory.js';
import { onPoTicketChange, poTickets } from '../po/actions/register.js';
import { ITSM_AGENT, itsmChatTitle, openItsmChat } from '../itsm/chat.js';
import { poFocusOwner, poSelectOwner } from '../itsm/poRoute.js';
import { ownPrActionKind } from '../budget/ownPrAction.js';
import { setItsmToolPorts } from '../itsm/hub.js';
import { setItsmLifecycleHooks } from '../itsm/lifecycleHub.js';
import { vsCodeJira } from '../jira/vscodeJira.js';
import { mappingFromSetting } from '../wizard/itsmStep.js';
import { itsmNotification } from '../itsm/notifyMap.js';
import { vsCodeServiceNow } from '../servicenow/vscodeServiceNow.js';
import { lifecycleNow } from '../jira/lifecycleVscode.js';
import { liveSettings } from '../live/liveSettingsVscode.js';
import { contributeReload } from '../live/reloadVscode.js';
import { readIssue } from '../live/issueShape.js';
import { notifyService, onNotifyChanged, readSettings as readNotifySettings, setCockpitFocus } from '../notify/register.js';
import type { NotifyEntry } from '../notify/types.js';
import { AWAY_MIN_MS, digestOf, itemFor, keyOfRef, NOTIFY_FILTERS, refOf, trayOf, unreadCounts, unreadIdsFor, wholeOf as notifyWholeOf, type NotifyFilter } from './notifyView.js';
import { CHAT_JOB_AGENTS, OLD_INSTALL_GATE, buildQueue, classifyPr, DONE_RE, prTicketKey, readyForReview, type DecisionInput, type Queue, type QueueItem, type RunInput, type TicketInput, type PrInput } from '../queue/states.js';
import { namesOfAccount, selfMatcher } from '../queue/identity.js';
import { queueTicketOf, type RawTicket } from './boardView.js';
import { resilience } from '../resilience/report.js';
import { tunable } from '../resilience/tunables.js';
import { jiraPacer } from '../jira/pacer.js';
import type { SidecarManager } from '../sidecarManager.js';
import { fontFolderUri, uiOptionsFor } from '../ui/assets.js';
import { FileViewerCache } from '../viewers/cache.js';
import { RefreshController, refreshPrs, refreshTickets } from '../viewers/refresh.js';
import { ticketKeyOfPr } from '../viewers/prActions.js';
import type { ViewersRegistration } from '../viewers/panel.js';
import type { PrListing, PrRow, PrStatus } from '../viewers/types.js';
import { buildFocus, esc, gateStepOf, renderDecision, sendBackText, groupPrs, groupWork, logEvent, type FocusInput, type FocusModel, type TabId, type TimelineEvent } from './focus.js';
import { mergeClickFromUi, updateClickFromUi } from '../github/mergeConsent.js';
import { checkUpdateClick, conflictsQuestion } from './updateMain.js';
import { acceptanceLines } from '../jira/lifecycle.js';
import { parseRepoRef } from '../repoRef.js';
import { MergeControl } from './mergeControl.js';
import { answerDisputeGate, approveTicketGate, boundGate, chatGateFor, gateRefData, manualSteps, parseGateRef, STALE_QUESTION, stepsBehindGate } from './gateApprove.js';
import { parseQOption, parseWordsButton, qOptionData } from './choice.js';
import { answerOfPick, questionOf, wordsPrompt } from '../devagent/pipeline/question.js';
import { withBehindOf } from './behind.js';
import { cardDecisionOf, decisionLog } from '../rlcd/decisionLog.js';
import { openSteps, openStepsLine } from './stepDone.js';
import { gateRegistry } from '../devagent/pipeline/gateHub.js';
import { settleOutside } from './outsideSettle.js';
import type { MergeMethodSetting } from '../github/gh.js';
import { answeredOnly, answerStep, FileLedgerStore, REVIEW_STEPS, sameRepo, WorkLedger, type WorkRecord } from './ledger.js';
import { reRequestsDue, rememberAsk, type ReRequestMemo } from './reRequest.js';
import { attachPr, parseAttachData, type AttachPrInput, type AttachPrResult } from './attachPr.js';
import { notifyCockpitHidden, setCockpitVisible, setStartControl, setWorkLedger } from './ledgerHub.js';
import { installedPrevious, OLD_INSTALL_NOTICE_ID, syncOldInstallNotice } from '../handover/oldInstall.js';
import { CriteriaMarks, FileMarksStore, setCriteriaMarks } from '../acceptance/marks.js';
import { shortPrRef, unifiedGoal } from '../review/siblings.js';
import { deepReviewHub } from '../review/deepReviewHub.js';
import { chatText } from '../review/deepReview.js';
import { autonomyCount, groupByTicket, opensOnClick, PR_GROUP_PREFIX, visibleQueue, type QueueFilter, type TopBar } from './model.js';
import { bulkSummary, commonActions, drawnRowIds, familyOf, keepVisible, launchActionOf, launchAll, launchConfirm, launchSummary, menuActionsOf, nextSelection, renderRowMenu, renderSetMenu, runBulk, heard, hearOne, saidOutcome, type BulkOutcome, type LaunchFamily, type LaunchRow, type SetFocusModel } from './rowMenu.js';
import { stopItem } from '../control/itemStops.js';
import { getBudgetHub, scopeOf } from '../budget/hub.js';
import { prKey } from '../handoff/chat.js';
import { ChatCreditsReader, itemChats, itemCreditsOf, sessionDataDirOf, type ItemCredits } from '../budget/chatCredits.js';
import { jobsOwnUsd, type ActionKind } from '../budget/spend.js';
import { renderCockpit, renderBudgetBar, renderConfig, renderFocusRegion, renderItsmSection, renderModelBanner, renderQueue, renderTopLeft, renderTopRight, renderTrayHost, type CockpitViewState, type ConfigInfo, type StaleLogin } from './render.js';
import { buildDefs } from '../wizard/settingsModel.js';
import { isExposedNow, isLiveNow } from '../expose/index.js';
import { jiraTurns, StartControl, type ClickOutcome, type StartPhase, type StartView } from './startControl.js';
import { EXPANSION } from './name.js';
import { EXTENSION_VERSION } from '../version.js';
import { FileTakeoverStore, setTakeovers, Takeovers } from './takeover.js';
import { chatSwitcher } from '../chats/switchVscode.js';
import { adhocNames } from '../chats/adhocNamesVscode.js';
import { renameAdhoc } from '../chats/renameAdhoc.js';
import { isOpenedTitle } from '../chats/sessionState.js';
import { choiceOf } from '../autonomy/approvals.js';
import { decideChoice, setChoiceDecider, type AgentDecision, type ChoiceQuestion } from '../devagent/pipeline/agentDecision.js';
import { openGateCheck, openWordsChat } from '../devagent/pipeline/gateChatVscode.js';
import { isNoFurtherChange, stopCheckPrompt } from '../devagent/pipeline/gates.js';
import { nodeProofPorts } from '../devagent/pipeline/proofPorts.js';
import { failingCriteria, recordProof } from '../devagent/pipeline/proofRecord.js';
import type { ProofKind } from '../devagent/pipeline/criterionProof.js';
import { userInfo } from 'node:os';
import { parseDiffFiles, type DiffFile } from './diffFiles.js';
import { BranchScanner, type TicketBranch } from './ticketBranches.js';
import { Engaged, FileEngagedStore } from './engaged.js';
import { conditionalApi } from '../viewers/conditional.js';
import type { GhApiPort } from '../inbox/ghApi.js';
import { sidecarRoleAsk } from '../models/ask.js';
import { claudeTier, modelBanner, type ClaudeTierInfo } from '../models/claudeTier.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { TICKET_KEY_RE } from '../live/ticketSource.js';
import { countsOf, draftsToRestore, readStoredDrafts, reviewDecisionOf, staleReviewDecisions } from './reviewDecisions.js';
import { inProgressCandidates, inReviewCandidates } from './inReviewOffer.js';
import { addressGoal, checksGoal, commentsBlock, openThreads, prBlock, reviewNotes } from './addressPlan.js';
import { intentBlock, readPersonDecisions } from '../devagent/pipeline/personDecisions.js';
import { restartForChecksFlow } from './fixChecksRestart.js';
import { DOCS_RULE } from '../handoff/dispatch.js';
import { docsGapOfPr, gapMessage } from '../devagent/pipeline/docsGateVscode.js';
import { appendFileSync, existsSync, promises as fsp, readFileSync } from 'node:fs';
import { join as joinPath } from 'node:path';
import { letGo, revert as revertTicket } from './letGo.js';
import { discardTicketGit, resetWorktree, tidyTicketGit } from './letGoGit.js';
import { rewindPlan, rewindStepOf } from './rewind.js';
import { backToPlanning } from './backToPlanning.js';
import { FilePlanStore } from '../devagent/pipeline/planStore.js';
import { planInstructionsRefusal } from '../devagent/pipeline/plan.js';
import { pipelineRuns } from '../devagent/pipeline/runs.js';
import { registerWorktreeCleanup } from '../devagent/pipeline/cleanupVscode.js';
import { testingHost } from '../testing/vscode.js';
import { workspaceCheckouts } from '../adhoc/workRepoVscode.js';
import { FileRunMemory, recordFollowUpPlan } from '../devagent/pipeline/runMemory.js';
import { liveGateFor } from '../lmtools/liveGate.js';
import { SetupState } from '../devagent/pipeline/setup.js';
import { liveRuns } from '../devagent/pipeline/chatFollow.js';
import { questionLine } from '../chats/chatActivity.js';
import { diffStageText, openAllChanges, openFileChange, openWorktreeChange, registerDiffDocuments, worktreeChangeFiles, type ChangeTarget, type DiffEditorPorts, type WorktreeFile } from './diffEditor.js';
import { readRouting } from '../live/settings.js';
import { journalMarkdown, readJournal, runJournal } from '../devagent/pipeline/runJournal.js';
import { DEV_AGENT, PO_AGENT } from '../chats/agents.js';
import { ticketLanes } from '../lmtools/ticketLane.js';
import { machineGate } from '../devagent/pipeline/machineGate.js';
import { admitPrompt, chatActivityNow, initChatActivity, notePromptSent, sampleChatActivity } from '../chats/chatActivityVscode.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { currentMode } from '../mode/statusBar.js';
import { isDevMode, modeChanges } from '../mode/modeChanges.js';
import { flowsDesk, flowsWorkWith } from '../automations/panel.js';
import { FlowHost } from '../flow/host.js';
import { setFlowLive } from '../flow/live.js';
import { pace } from '../pace/shared.js';
import { FlowsPage, type World } from '../flows/pageHost.js';
import { renderFlowTabs } from '../flows/page.js';
import { setFlowAgentPort } from '../flows/agentTools.js';
import { develops } from '../flows/places.js';
import { startOf } from '../flows/runs.js';
import { rowsOf, seenIn, StepClock, thingsOf, type RowPorts } from '../flow/world.js';
import { clock as paceClock, SERVICE_NAME } from '../pace/pace.js';
import { buildPlanRoster } from '../devagent/pipeline/host.js';
import { FileFlowStore } from '../flow/store.js';
import { flowItemPage, renderFlow, renderFlowOffer } from '../flow/render.js';
import { factsOf, placesLeftOut, type FlowInput, type Move } from '../flow/core.js';
import { workPort } from '../flow/work.js';
import { TicketChanges } from '../flow/changes.js';
import { added, inSettings, type BasicId } from '../flows/lines.js';
import { parseAllPicks, resolveSlots } from '../roster/slots.js';
import { FlowShelf } from '../flows/shelf.js';
import type { Carried } from '../flow/keeper.js';
import { createPoCockpit } from '../po/cockpit/wire.js';
import { poLookups } from '../po/board/lookups.js';
import { lifecycleFrom } from '../po/actions/lifecycleConfig.js';
import { unreadByKey, type PoSurface } from '../po/cockpit/surface.js';
import { jiraWrites } from '../jira/writeFunnel.js';
import { setFlag } from '../jira/flag.js';
import { PageAsks } from './pageAsk.js';
import { askButtons, askNative, askPerson, askPick, askPickMany, askText, askYes, setPageAsks, tellWaiting } from './pageAskVscode.js';
import { JobPlans } from '../adhoc/jobPlans.js';
import { stopRun } from '../devagent/pipeline/runStop.js';

/** the start control's phases a click acts on. */
const CLICKABLE: ReadonlySet<StartPhase> = new Set<StartPhase>(['assign', 'start', 'takeover', 'continue']);

/** The Jira user name an issue is assigned to (Data Center `name`, else the Cloud `accountId`); null when nobody. */
function assigneeNameOf(issue: unknown): string | null {
  const fields = (issue as { fields?: { assignee?: { name?: unknown; accountId?: unknown } | null } } | null)?.fields;
  const a = fields?.assignee;
  const name = typeof a?.name === 'string' && a.name ? a.name : typeof a?.accountId === 'string' && a.accountId ? a.accountId : '';
  return name || null;
}

const VIEW_TYPE = 'jobs.cockpit';
/** the cockpit's view in the Secondary Side Bar (package.json `viewsContainers.secondarySidebar` `jobs-cockpit`). */
const SIDE_VIEW = 'jobs.cockpitView';

/** Where the cockpit is drawn: an editor tab or the side view. `active` is "the person is on it" (a side view that is shown is). */
interface Surface {
  readonly webview: vscode.Webview;
  readonly visible: boolean;
  readonly active: boolean;
  reveal(): void;
}

const tabSurface = (p: vscode.WebviewPanel): Surface => ({
  webview: p.webview,
  get visible() {
    return p.visible;
  },
  get active() {
    return p.active;
  },
  reveal: () => p.reveal(p.viewColumn, false),
});

const sideSurface = (v: vscode.WebviewView, focused: () => boolean): Surface => ({
  webview: v.webview,
  get visible() {
    return v.visible;
  },
  // A side view is always shown, so "the person is on it" is the page's own focus (it posts `page-focus`), or toasts would never show.
  get active() {
    return v.visible && focused();
  },
  reveal: () => v.show(false),
});

/** The side view while the person keeps the cockpit in an editor tab: one button that opens it there. */
function launcherHtml(cspSource: string): string {
  const nonce = Math.random().toString(36).slice(2);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';"><style>body{font-family:var(--vscode-font-family);color:var(--vscode-foreground);padding:12px}button{font:inherit;color:var(--vscode-button-foreground);background:var(--vscode-button-background);border:0;border-radius:4px;padding:6px 12px;cursor:pointer}p{opacity:.8}</style></head><body><p>The J.O.B.S cockpit opens in an editor tab (<code>jobs.cockpit.openIn</code>).</p><button type="button" id="o">Open the cockpit</button><script nonce="${nonce}">const v=acquireVsCodeApi();document.getElementById('o').addEventListener('click',()=>v.postMessage({type:'open'}));</script></body></html>`;
}
const POLL_MS = 2000;
const msg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export interface CockpitSources {
  /** The kill switch and run count (ControlEngine.refresh). */
  readControl(): Promise<ControlState>;
  degraded(): DegradedMonitor | undefined;
}

interface BoardView {
  me: string | undefined;
  tickets: TicketInput[];
  urls: Map<string, string>;
}

export interface CockpitHandle {
  open(arg?: OpenArg): Promise<void>;
  ledger: WorkLedger;
  start: StartControl;
}

interface OpenArg {
  /** Open on the Configuration sheet (the cog of Settings, Setup, Agents and Mechanism points here). */
  config?: boolean;
  /** Open with the tray (the popover under the bell) showing, or on the whole Notifications view. */
  tray?: boolean;
  notifications?: boolean;
  /** The commands that used to open the PRs and Tickets screens (`jobs.openPrs`, `jobs.openTickets`) land on that tab. */
  filter?: 'prs' | 'tickets';
  /** `jobs.prs.refresh` and `jobs.tickets.refresh`: read both lists again now. */
  refresh?: boolean;
  id?: string;
  key?: string;
  repo?: string;
  number?: number;
}

/** Flow starts nothing on what was read longer ago than this (the network is down, or a sign-in is gone). */
const FLOW_FRESH_MS = 10 * 60_000;
/** A run writes many lines in a row: Flow looks once after them. */
const FLOW_WAKE_MS = 3_000;

export function registerCockpit(context: vscode.ExtensionContext, sidecar: SidecarManager, viewers: ViewersRegistration | undefined, sources: CockpitSources): CockpitHandle | undefined {
  const shared = inboxShared();
  if (!shared || !viewers) {
    console.log('[jobs-cockpit] the Inbox or the viewers are not registered, so the cockpit is not available');
    return undefined;
  }
  const storagePath = context.globalStorageUri.fsPath;
  initChatActivity(context);
  // A change opens in VS Code's diff editor (cockpit/diffEditor.ts)
  const diffPorts: DiffEditorPorts = {
    runner: new NodeCommandRunner(),
    api: (host) => shared.gh.api(host),
    // Also the repositories' configured local paths, where a branch with no worktree here gets one
    checkouts: async () => [...new Set([...ledger.list().flatMap((r) => (r.worktrees ?? []).map((w) => w.path)), ...workspaceCheckouts((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)), ...readRouting().repos.flatMap((r) => (r.path && existsSync(r.path) ? [r.path] : []))])],
    worktreeRoot: () => vscode.workspace.getConfiguration('jobs.pipeline').get<string>('worktreeRoot') || undefined,
  };
  /** The change being opened now (`repo#n|path`, or `repo#n|*` for the full diff) and what it is doing, for the Diff tab's busy row and line. */
  let diffOpening: { key: string; text: string } | undefined;
  const openingChange = async <T>(key: string, t: ChangeTarget, run: (stage: (s: Parameters<typeof diffStageText>[0]) => void) => Promise<T>, claimed = false): Promise<T> => {
    if (diffOpening && !claimed) throw new Error('another change is being opened; wait for it, then click again');
    diffOpening = { key, text: diffStageText('looking', t) };
    schedule();
    try {
      return await run((st) => {
        diffOpening = { key, text: diffStageText(st, t) };
        schedule();
      });
    } finally {
      diffOpening = undefined;
      schedule();
    }
  };
  registerDiffDocuments(context, diffPorts);
  // A ticket that joins or leaves the mass-action queue moves to or from Running, Queued at once
  context.subscriptions.push({ dispose: jiraPacer().onChange(() => schedule()) });
  context.subscriptions.push({ dispose: machineGate().onChange(() => schedule()) });
  const cfg = () => vscode.workspace.getConfiguration('jobs');
  const prActions = viewers.prs.actions;
  const ticketActions = viewers.tickets.actions;
  const cache = new FileViewerCache(storagePath);
  const backlogStore = new FileBacklogStore(storagePath);
  // Which tickets are a repository's documentation ticket (their card carries Run full documentation); read again at most every 30 s.
  let docsTicketKeys = new Map<string, string>();
  let docsTicketsAt = 0;
  const refreshDocsTickets = async (): Promise<void> => {
    if (Date.now() - docsTicketsAt < 30_000) return;
    docsTicketsAt = Date.now();
    docsTicketKeys = await new DocsTicketStore(storagePath).byKey().catch(() => docsTicketKeys);
  };
  void refreshDocsTickets();
  // A finished run with steps nobody confirmed in 30 days leaves the list with a line: the console trace and `cockpit-pruned.log` in the storage folder.
  const ledger = new WorkLedger(new FileLedgerStore(storagePath), Date.now, {
    onPruned: (line) => {
      console.log(line);
      try {
        appendFileSync(joinPath(storagePath, 'cockpit-pruned.log'), `${new Date().toISOString()} ${line}
`);
      } catch {
        // The line is in the trace; a log that cannot be written never breaks the ledger.
      }
    },
  });
  setWorkLedger(ledger);
  // An old install (`previous-publisher.jobs`, `undefined_publisher.jobs`) is still here: one Needs-you question offering to uninstall it (never silently).
  const oldStillInstalled = (): string[] => installedPrevious((id) => id.toLowerCase() !== context.extension.id.toLowerCase() && vscode.extensions.getExtension(id) !== undefined);
  syncOldInstallNotice(oldStillInstalled(), ledger, OLD_INSTALL_GATE);
  // Caveat 4: the criteria checklist (the checker's and the reviewer's verdicts, your overrides).
  const marks = new CriteriaMarks(new FileMarksStore(storagePath));
  // the tickets taken over and not continued yet; the pipeline host reads the same hub.
  const takeoverStore = new Takeovers(new FileTakeoverStore(storagePath));
  setTakeovers(takeoverStore);
  const engaged = new Engaged(new FileEngagedStore(storagePath));
  setCriteriaMarks(marks);
  const trace = (line: string): void => console.log(line);
  ledger.onTrace = trace; // B8d D5: the delivered-outside decisions reach the Activity trace
  // Worktrees and local branches whose pull requests are merged go on each Update, after a Merge click, and on jobs.cleanupWorktrees.
  const worktreeCleanup = registerWorktreeCleanup(context, { api: (host) => shared.gh.api(host), ledger, trace });

  // ---- state -------------------------------------------------------------------------------------------------------
  let panel: Surface | undefined;
  // The questions asked in the page (pageAskVscode.ts has the rule): drawn on top of the focus column, answered by the page's clicks
  const asks = new PageAsks(() => schedule());
  setPageAsks({ asks, shown: () => !!panel && panel.visible });
  let board: BoardView | undefined;
  let filter: QueueFilter = 'all';
  let query = '';
  let showIgnored = false;
  let selected: string | undefined;
  /** The rows of a selection (Ctrl/Cmd-click, Shift-click), in drawn order; it is one only from two on (one is `selected`, as before). */
  let multi: string[] = [];
  /** Where a Shift-click's run starts. */
  let anchor: string | undefined;
  /** The last bulk run's summary line, and the run in progress. */
  let bulkNote: string | undefined;
  let bulkBusy: string | undefined;
  /** the pull request the focus stays on while its row changes (its review drafting in the background, then its draft). */
  let follow: { repo: string; number: number } | undefined;
  let tab: TabId | undefined;
  /** The step the Progress tab shows, per run; absent = the step the run is at. */
  const progressStep = new Map<string, string>();
  let config = false;
  let trayOpen = false;
  let whole = false;
  let nFilter: NotifyFilter = 'all';
  let nQuery = '';
  /** The notification the whole view has chosen (its item is in the focus pane, with what happened under it). */
  let nSelected: string | undefined;
  let notifFocus: CockpitViewState['notifFocus'];
  /** When the person last had the cockpit in front of them, if that was long enough ago for "Since you were away" to say something. */
  let awaySince: number | undefined;
  const AWAY_KEY = 'jobs.cockpit.lastActiveAt';
  let stampedAt = 0;
  let top: TopBar = { sidecar: 'unknown', autonomous: false, unread: 0, version: EXTENSION_VERSION };
  // The best Claude model of the Copilot list; Sonnet as the best shows one dismissible banner (models/claudeTier.ts). Read again when the list changes.
  const BANNER_KEY = 'jobs.models.sonnetBannerDismissed';
  let claude: ClaudeTierInfo | undefined;
  const bannerNow = (): string | undefined => modelBanner(claude, context.globalState.get<string>(BANNER_KEY));
  const checkClaude = async (): Promise<void> => {
    try {
      claude = claudeTier(await vscode.lm.selectChatModels({ vendor: 'copilot' }));
    } catch {
      claude = undefined;
    }
    schedule();
  };
  const stories = new Map<string, TicketStory>();
  const doubleChecks = new Map<string, DoubleCheckResult>();
  const dcRunning = new Set<string>();
  const prStatus = new Map<string, PrStatus>();
  const withBehind = (pr: PrRow | undefined): PrRow | undefined => {
    return pr ? withBehindOf(pr, prStatus.get(`${pr.repo}#${pr.number}`)) : pr;
  };
  const diffLines = new Map<string, string[]>();
  const diffFiles = new Map<string, DiffFile[]>();
  const diffReading = new Set<string>();
  /** Each run's worktree change (per repo), read for the record as it was last updated (`id@updatedAt`). */
  const worktreeDiffs = new Map<string, { at: string; repos: { repo: string; path: string; files: WorktreeFile[] }[] }>();
  const worktreeReading = new Set<string>();
  const readWorktreeDiff = (rec: WorkRecord): void => {
    const at = `${rec.updatedAt ?? ''}`;
    if (worktreeDiffs.get(rec.id)?.at === at || worktreeReading.has(rec.id)) return;
    worktreeReading.add(rec.id);
    void Promise.all((rec.worktrees ?? []).map(async (w) => ({ repo: w.repo, path: w.path, files: existsSync(w.path) ? await worktreeChangeFiles(diffPorts, w.path).catch(() => [] as WorktreeFile[]) : [] })))
      .then((repos) => void worktreeDiffs.set(rec.id, { at, repos }))
      .finally(() => {
        worktreeReading.delete(rec.id);
        schedule();
      });
  };
  const BRANCH_SCAN_MS = 5 * 60_000;
  const branchApis = new Map<string, GhApiPort>();
  const branchScan = new BranchScanner({
    targets: () => viewers.prs.targets(),
    api: (host) => {
      let a = branchApis.get(host);
      if (!a) branchApis.set(host, (a = conditionalApi(shared.gh.api(host))));
      return a;
    },
    trace: (l) => trace(l),
  });
  // S4 hardline 3: the PO Board's close safeguard asks what Dev mode already knows: the branches that name a ticket (with commits) and its open pull requests. Read only.
  poLookups.branches = async (key) => {
    const found = await branchScan.scan(new Set([key.toUpperCase()]));
    return (found.get(key.toUpperCase()) ?? []).map((b) => ({ repo: b.repo, branch: b.branch, ahead: b.ahead }));
  };
  poLookups.prs = async (key) => {
    if (viewers.prs.targets().length === 0) return []; // no repository is configured: there is nothing J.O.B.S could see
    const hosts = (await shared.gh.hosts()).filter((h) => h.ok);
    if (hosts.length === 0) throw new Error('gh is not signed in');
    const out: { number: number; repo?: string }[] = [];
    for (const h of hosts) for (const p of await shared.gh.searchPrs(key, h.host)) out.push({ number: p.number, repo: p.repo });
    return out;
  };
  let ticketBranches = new Map<string, TicketBranch[]>();
  let branchScanAt = 0;
  let branchScanning = false;
  const scanBranches = async (force = false): Promise<void> => {
    if (!board || branchScanning || (!force && Date.now() - branchScanAt < BRANCH_SCAN_MS)) return;
    branchScanning = true;
    try {
      const keys = new Set(board.tickets.filter((t) => !DONE_RE.test(t.status.trim())).map((t) => t.key.toUpperCase()));
      ticketBranches = await branchScan.scan(keys);
      branchScanAt = Date.now();
      schedule();
    } catch (err) {
      trace(`[jobs-cockpit] the ticket branches could not be read: ${msg(err)}`);
    } finally {
      branchScanning = false;
    }
  };
  let busy: string | undefined;
  let message: string | undefined;
  const errors: string[] = [];
  let last: { topLeft: string; topRight: string; banner: string; queue: string; focus: string; config: boolean; tray: string; budget: string; nview: boolean; wide: boolean } | undefined;
  let queue: Queue = emptyQueue();
  /** A merged PR leaves the listing; its focus stays on screen (with Move to Done) until the person moves on. */
  const held = new Map<string, { item: QueueItem; row: PrRow }>();

  function emptyQueue(): Queue {
    return buildQueue({ now: Date.now(), me: {} });
  }

  // ---- the data: the same reads the viewers make --------------------------------------------------------------------
  const readListing = async (): Promise<PrListing> => {
    const listing = await prActions.list();
    cache.savePrs(listing, Date.now());
    return listing;
  };
  const viewerGate = async (): Promise<string | undefined> => {
    const down = sources.degraded()?.refusalFor(['sidecar']);
    if (down) return down;
    try {
      if ((await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped) return 'J.O.B.S is stopped. Resume it to refresh.';
    } catch (err) {
      return `The sidecar did not answer: ${msg(err)}`;
    }
    return undefined;
  };
  const toBoard = (b: { me: string | undefined; tickets: readonly RawTicket[] }): BoardView => {
    const urls = new Map<string, string>();
    for (const t of b.tickets) if (t.url) urls.set(t.key, t.url);
    return {
      me: b.me,
      urls,
      tickets: b.tickets.map((t) => queueTicketOf(t, badgeOf(backlogStore.get(t.key)).state === 'refined')),
    };
  };
  // One board read for a run of quick clicks (Mark as refined), once the person has stopped for a moment; the cockpit redraws at once from what it holds
  let boardTimer: ReturnType<typeof setTimeout> | undefined;
  const rereadBoardWhenIdle = (ms = 1500): void => {
    schedule();
    if (boardTimer) clearTimeout(boardTimer);
    boardTimer = setTimeout(() => {
      boardTimer = undefined;
      void readBoard().then(() => schedule(), () => schedule());
    }, ms);
  };
  const readBoard = async (): Promise<void> => {
    const b = await ticketActions.board();
    board = toBoard(b);
    // The same shape the viewers keep (kind included), so the Ticket Viewer paints this cache correctly.
    cache.saveBoard(
      {
        me: b.me,
        tickets: b.tickets.map((t) => ({
          key: t.key,
          summary: t.summary,
          status: t.status,
          assignee: t.assignee,
          kind: t.kind,
          ...(t.reporter ? { reporter: t.reporter } : {}),
          ...(t.created ? { created: t.created } : {}),
          ...(t.issuetype ? { issuetype: t.issuetype } : {}),
          ...(t.labels ? { labels: t.labels } : {}),
          ...(t.components ? { components: t.components } : {}),
          ...(t.team !== undefined ? { team: t.team } : {}),
          sprint: t.sprint,
          ...(t.recent ? { recent: t.recent } : {}),
          ...(t.offBacklog ? { offBacklog: true } : {}),
          ...(t.ready ? { ready: true } : {}),
          refined: badgeOf(backlogStore.get(t.key)).state === 'refined',
        })),
      },
      Date.now(),
    );
  };

  const prsRefresh = new RefreshController({
    name: 'prs',
    load: async () => {
      const out = await refreshPrs({ feed: shared, gate: viewerGate, list: async () => (await shared.defaultHost.resolve(), readListing()) });
      void refreshShown();
      void scanBranches();
      worktreeCleanup.afterRefresh();
      return out;
    },
    backoffUntil: () => shared.feedView().backoffUntil,
    active: () => isDevMode(currentMode()), // S0: in PO mode only a manual refresh fetches
    now: Date.now,
    report: (e) => resilience.report(e),
    onChange: () => schedule(),
  });
  const ticketsRefresh = new RefreshController({
    name: 'tickets',
    load: async () => {
      const out = await refreshTickets({ board: readBoard });
      void scanBranches();
      return out;
    },
    active: () => isDevMode(currentMode()),
    now: Date.now,
    report: (e) => resilience.report(e),
    onChange: () => schedule(),
  });

  // ---- ITSM (itsm/): read in the same inbox polling as the PRs and the board, diffed, notified, kept as Activity lines ------------------
  const itsmLinks = new ItsmLinks(new FileItsmLinkStore(storagePath));
  const itsmActivity = new ItsmActivity(new FileItsmActivityStore(storagePath));
  const itsmCfg = (): vscode.WorkspaceConfiguration => vscode.workspace.getConfiguration('jobs.itsm');
  // The ITSM classes the person hid (`jobs.itsm.hiddenClasses`): no rows and no notifications for them.
  const hiddenClasses = (): Set<string> => hiddenClassSet(itsmCfg().get<unknown>('hiddenClasses'));
  const itsmShown = (): ItsmRecord[] => {
    const h = hiddenClasses();
    // The Settings row (ITSM: types to hide) offers the types of this read.
    if (itsmFeed.snapshot) noteItsmTypes(classChips(itsmFeed.snapshot.records, h));
    return (itsmFeed.snapshot?.records ?? []).filter((r) => !isHiddenClass(r.className, h));
  };
  const raiseItsm = (c: ItsmChange): void => {
    if (isHiddenClass(itsmFeed.snapshot?.records.find((r) => r.number === c.number)?.className, hiddenClasses())) return;
    notifyService()?.raise(itsmNotification(c, isDevMode(currentMode()) ? 'dev' : 'po'));
  };
  const itsmFeed = new ItsmFeed({
    // `jobs.itsm.enabled` off ("I don't use ITSM"): no client, so no ITSM section and no polling of ServiceNow.
    client: () => (itsmCfg().get<boolean>('enabled') === false ? undefined : vsCodeServiceNow(context, trace)),
    filter: () => effectiveFilter(vsCodeServiceNow(context, trace), { filter: itsmCfg().get<string>('filter'), name: itsmCfg().get<string>('filterName') }),
    notify: raiseItsm, activity: itsmActivity, log: trace, now: Date.now, changed: () => schedule() });
  // Both modes show it (PO has no automatic Dev poll, so PO polls it on its own slower timer below); the freshness line merges its state while it is on.
  const itsmRefresh = new RefreshController({
    name: 'itsm',
    load: async () => {
      await itsmFeed.poll();
    },
    now: Date.now,
    report: (e) => resilience.report(e),
    onChange: () => schedule(),
  });
  // The developer portal's budget is read on the same triggers as the
  // rest (the cockpit opening, the window or the cockpit coming back into focus, the feed's poll, Refresh), through the same controller: one read
  // at a time (a second trigger joins it), at most one a minute except Refresh, and never awaited by the others, so nothing waits on the portal.
  const budgetRefresh = new RefreshController({
    name: 'budget',
    load: async () => {
      await getBudgetHub()?.refresh();
    },
    now: Date.now,
    report: (e) => resilience.report(e),
    onChange: () => schedule(),
  });
  context.subscriptions.push({ dispose: onInboxPoll((manual) => void budgetRefresh.trigger(manual ? 'manual' : 'timer')) });
  const ITSM_PO_POLL_MS = 2 * 60_000;
  context.subscriptions.push({ dispose: onInboxPoll((manual) => void itsmRefresh.trigger(manual ? 'manual' : 'timer')) });

  // ---- the sign-ins that are gone: ServiceNow (ITSM, while it is on) and the developer portal (Budget) --------------------------------
  const staleLogins = (): StaleLogin[] => [
    ...(itsmCfg().get<boolean>('enabled') !== false && itsmFeed.signInNeeded ? (['itsm'] as const) : []),
    ...(getBudgetHub()?.needsSignIn() ? (['budget'] as const) : []),
  ];
  const SIGN_IN: Record<StaleLogin, { command: string; name: string; action: string }> = {
    itsm: { command: 'jobs.servicenow.signIn', name: 'ITSM (ServiceNow)', action: 'Sign in to ServiceNow' },
    budget: { command: 'jobs.budget.portalSignIn', name: 'Budget (developer portal)', action: 'Sign in to the developer portal' },
  };
  const signInTo = async (l: StaleLogin): Promise<void> => {
    await vscode.commands.executeCommand(SIGN_IN[l].command);
    // The portal's sign-in command reads the budget again itself; ServiceNow's is read here.
    if (l === 'itsm') {
      itsmRefresh.reset();
      await itsmRefresh.trigger('manual');
    }
    schedule();
  };
  /** After a Refresh the person pressed: each sign-in that is gone is asked for, in one prompt. */
  const promptStaleLogins = async (): Promise<void> => {
    const list = staleLogins();
    if (!list.length) return;
    const pick = await askButtons(
      `J.O.B.S: ${list.map((l) => SIGN_IN[l].name).join(' and ')} ${list.length === 1 ? 'needs' : 'need'} you to sign in again.`,
      list.map((l) => SIGN_IN[l].action),
      { toast: true, warn: true },
    );
    const chosen = list.find((l) => SIGN_IN[l].action === pick);
    if (chosen) await signInTo(chosen);
  };

  /** The paint-from-cache the viewers do on open: what was read last time is on the page before any request. */
  const seedFromCache = (): void => {
    if (!prActions.listing) {
      const c = cache.loadPrs();
      if (c) {
        prActions.restore(c.listing);
        prsRefresh.seedFromCache(c.savedAt);
      }
    }
    if (!board) {
      const c = cache.loadBoard();
      if (c) {
        board = toBoard(c.board);
        ticketsRefresh.seedFromCache(c.savedAt);
      }
    }
  };

  // ---- the queue ------------------------------------------------------------------------------------------------------
  const decisionInputs = (): DecisionInput[] =>
    (lifecycleNow()?.items() ?? []).map((i) => ({ id: i.id, key: i.key, pr: i.pr, text: i.text, kind: i.kind, at: i.at }));

  /** Decisions the sidecar's pipeline is waiting on ("Waiting on me") become Needs decision runs. */
  const discarding = new Set<string>();
  const sweepReviewDecisions = (engine: ReturnType<typeof getDecideEngine>): void => {
    for (const s of staleReviewDecisions(engine.waitingOnMe, prActions.listing, prActions.draftDecisionIds())) {
      if (discarding.has(s.id)) continue;
      discarding.add(s.id);
      void engine.answer(s.id, { kind: 'chosen', option: 3, why: `J.O.B.S cockpit: ${s.why}` }).then(
        () => trace(`[jobs-cockpit] discarded the stale review draft ${s.id}: ${s.why}`),
        (err: unknown) => (discarding.delete(s.id), trace(`[jobs-cockpit] could not discard ${s.id}: ${msg(err)}`)),
      );
    }
  };
  let restoredOnce = false;
  const restoreDrafts = (engine: ReturnType<typeof getDecideEngine>): void => {
    if (restoredOnce || !prActions.listing || !engine.waitingOnMe.length) return;
    restoredOnce = true;
    for (const d of draftsToRestore(engine.waitingOnMe, readStoredDrafts(storagePath), (repo, n) => prActions.pendingPost(repo, n) !== undefined)) {
      const counts = countsOf(d.body);
      prActions.restoreDraft({ repo: d.repo, number: d.number, key: d.key, body: d.body, decisionId: d.decisionId, draftedAt: d.createdAt, ...(counts ? { counts } : {}) });
    }
  };
  const sidecarRuns = (): RunInput[] => {
    try {
      const engine = getDecideEngine(context, sidecar);
      restoreDrafts(engine);
      sweepReviewDecisions(engine);
      return engine.waitingOnMe
        .filter((p) => reviewDecisionOf(p) === undefined)
        .map((p) => ({ key: p.ticketId, title: p.payload.question, status: 'waiting' as const, gate: 'decision', startedAt: new Date(p.raisedAt).toISOString() }));
    } catch {
      return [];
    }
  };

  /** A run known only by its key is named after its ticket's summary when the board has it. */
  const titled = (r: RunInput): RunInput => {
    if (r.key && r.title === r.key) return { ...r, title: board?.tickets.find((t) => t.key === r.key)?.summary ?? r.title };
    // A ticket's review row is named after the ticket (an older row is titled `KEY: host/owner/repo#n`).
    if (r.key && r.dispatch?.agent === 'review' && r.dispatch.number === undefined) return { ...r, title: board?.tickets.find((t) => t.key === r.key)?.summary ?? r.title };
    if (r.dispatch?.number !== undefined && r.title === `${r.repo}#${r.dispatch.number}`) return { ...r, title: (prActions.listing?.groups ?? []).flatMap((g) => g.rows).find((x) => x.repo === r.repo && x.number === r.dispatch!.number)?.title ?? r.title };
    return r;
  };

  // What the
  // chat of each live item is doing, read from its Copilot session (chats/chatActivity.ts). A question there is Needs decision; a chat that ended
  // its turn is the person's only when nothing of J.O.B.S still works on the item (no live pipeline, nothing written to its record since).
  const IDLE_AFTER_MS = 60_000;
  const liveItem = (r: RunInput): boolean => (r.dispatch ? !r.dispatch.finished && !r.dispatch.responded && r.status !== 'done' && r.status !== 'failed' : r.status === 'running' || r.status === 'waiting');
  const chatOfRun = (r: RunInput): string | undefined => {
    if (r.chat) return r.chat;
    const key = r.key ?? prTicketKey(r.title, undefined);
    if (!key) return undefined;
    return r.dispatch?.agent === 'review' ? `Review - ${key}` : `Dev - ${key}`;
  };
  // A finished agent's or a delivered run's chat that asks
  // the person afterwards is read too; only a question of the last day counts there, so a chat left asking long ago does not come back.
  const QUESTION_FRESH_MS = 24 * 3_600_000;
  const askableItem = (r: RunInput): boolean => (r.dispatch ? !r.dispatch.responded && r.status !== 'failed' : r.status !== 'failed');
  const withChatWait = (r: RunInput): RunInput => {
    if (!askableItem(r)) return r;
    const live = liveItem(r);
    // A heavy command of this run waits for the machine
    const behind = live && r.key ? machineGate().state().find((x) => x.waiting.some((w) => w.startsWith(`${r.key}: `))) : undefined;
    if (behind) r = { ...r, machineWait: behind.running.join('; ') || 'another run' };
    const title = chatOfRun(r);
    const a = title ? chatActivityNow(title) : undefined;
    if (!a || a.kind === 'working') return r;
    if (a.kind === 'question') return live || Date.now() - a.since < QUESTION_FRESH_MS ? { ...r, chatWait: { kind: 'question', text: questionLine(a.text) } } : r;
    if (!live) return r;
    const now = Date.now();
    if (now - a.since < IDLE_AFTER_MS) return r;
    const rec = r.dispatch ? (r.id ? ledger.get(r.id) : undefined) : ledger.list().find((x) => x.kind === 'run' && x.key === r.key);
    if (!rec || rec.updatedAt > a.since || rec.startedAt > a.since) return r;
    if (r.dispatch) return CHAT_JOB_AGENTS.has(r.dispatch.agent) ? { ...r, chatWait: { kind: 'idle', ...(a.kind === 'idle' && a.limited ? { limited: true as const } : {}) } } : r;
    const k = r.key?.toUpperCase();
    if (!k || r.gate || r.adhoc || liveRuns().get(k) || pipelineRuns.running().includes(k)) return r;
    return { ...r, chatWait: { kind: 'idle', ...(a.kind === 'idle' && a.limited ? { limited: true as const } : {}) } };
  };
  /** Types a J.O.B.S job into the chat now in view, through the prompt guard. Undefined: sent; a string: why it was not. */
  const sendToChat = async (title: string, query: string, opts: { whileAsking?: 'hold' | 'allow' } = {}): Promise<string | undefined> => {
    const held = await admitPrompt(title, query, opts);
    if (held) return held;
    try {
      // Typed in the chat's own agent (a message without one turns the chat back to the default Agent)
      await vscode.commands.executeCommand('workbench.action.chat.open', { mode: title.startsWith('PO - ') ? PO_AGENT : DEV_AGENT, query, isPartialQuery: false });
      notePromptSent(title, query);
    } catch (err) {
      trace(`[jobs-cockpit] the job could not be sent to ${title}: ${msg(err)}`);
    }
    return undefined;
  };
  let chatsSampledAt = 0;
  const sampleChats = (): void => {
    if (Date.now() - chatsSampledAt < 10_000) return;
    chatsSampledAt = Date.now();
    const titles = ledger.toRuns().filter(liveItem).map(chatOfRun).filter((t): t is string => !!t);
    if (titles.length) void sampleChatActivity(titles).then((changed) => changed && schedule());
  };

  // the tickets whose Dev chat J.O.B.S has (recorded links): "In Progress", not "Pending Start".
  let devChats = new Set<string>();
  // Jira-to-GitHub user matching: every name the person's signed-in accounts give (Jira `/myself`, `gh api user` on each host), so a branch whose
  // latest commit carries their GitHub login, their git name or their e-mail is theirs, not someone's to join. Read once per window (again after
  // SELF_RETRY_MS when nothing could be read); a new name redraws the queue.
  const SELF_RETRY_MS = 10 * 60_000;
  let selfAliases: string[] = [];
  let selfReadAt = 0;
  let selfReading = false;
  const readSelf = async (): Promise<void> => {
    if (selfReading || (selfReadAt && (selfAliases.length > 0 || Date.now() - selfReadAt < SELF_RETRY_MS))) return;
    selfReading = true;
    const names = new Set<string>();
    try {
      try {
        for (const n of namesOfAccount(await shared.jira.myself())) names.add(n);
      } catch (err) {
        trace(`[jobs-cockpit] who you are on Jira could not be read: ${msg(err)}`);
      }
      for (const host of new Set(viewers.prs.targets().map((t) => t.host))) {
        try {
          for (const n of namesOfAccount((await shared.gh.api(host).get('user')).body)) names.add(n);
        } catch (err) {
          trace(`[jobs-cockpit] who you are on ${host} could not be read: ${msg(err)}`);
        }
      }
    } finally {
      selfReading = false;
      selfReadAt = Date.now();
    }
    const next = [...names];
    if (next.length && next.join('\n') !== selfAliases.join('\n')) {
      selfAliases = next;
      trace(`[jobs-cockpit] matched your Jira and GitHub accounts (${next.length} names)`);
      schedule();
    }
  };
  /** My PRs (`repo#n@head`) whose ticket's In Review status was asked in this window. */
  const askInReview = new Set<string>();
  /** my tickets whose "Move to In Progress" was weighed in this window. */
  const askInProgress = new Set<string>();
  /** J.O.B.S's drafts (`repo#n@head`) the Pull request autonomy switch already marked ready in this window. */
  const autoReadied = new Set<string>();
  /** drafts (`repo#n`) marked ready for review here: read as out of draft until the listing says so itself (no stale "Draft" row). */
  const markedReady = new Set<string>();
  /** The re-requests in flight (`repo#n@head:logins`); what was asked is kept in `RE_REQUEST_KEY`. */
  const reRequesting = new Set<string>();
  const RE_REQUEST_KEY = 'jobs.cockpit.reRequested';
  /** The tickets the queue was last built from (Flow reads the assignee, the sprint and the priority there). */
  let queueTickets: TicketInput[] = [];
  let ticketChanges: TicketChanges | undefined;
  const rebuildQueue = (): void => {
    devChats = new Set((chatSwitcher()?.records() ?? []).map((r) => /^Dev - (.+)$/.exec(r.title)?.[1]?.toUpperCase()).filter((k): k is string => !!k));
    const listing = prActions.listing;
    const rows = (listing?.groups ?? []).flatMap((g) => g.rows).map((r) => {
      const k = `${r.repo}#${r.number}`;
      if (!markedReady.has(k)) return r;
      if (!r.draft) markedReady.delete(k);
      return r.draft ? { ...r, draft: false } : r;
    });
    const prs: PrInput[] = rows.map((r) => ({ ...r, ...(prActions.pendingPost(r.repo, r.number) ? { pendingApproval: true } : {}) }));
    const meGh = listing?.me?.toLowerCase();
    if (meGh) {
      for (const r of rows) {
        if ((r.author ?? '').toLowerCase() !== meGh) continue;
        const k = prTicketKey(r.title, r.headRef);
        if (k && ledger.deliveredOutside(k, { repo: r.repo, number: r.number, ...(r.headRef ? { headRef: r.headRef } : {}) })) askInReview.delete(`${r.repo}#${r.number}@${r.headSha}`);
      }
      const life = lifecycleNow();
      if (life) {
        for (const c of inReviewCandidates(rows, { me: meGh, ...(board?.me ? { boardMe: board.me } : {}), tickets: board?.tickets ?? [], asked: askInReview })) {
          askInReview.add(c.mark);
          const r = c.row;
          void life.pullRequestSeen(c.key, { repo: r.repo.split('/').slice(-2).join('/'), number: r.number, url: r.url, title: r.title }, `lc-${Date.now()}`, r.headSha).then(
            (out) => {
              if (out.status === 'error') askInReview.delete(c.mark); // asked again at the next redraw
              if (out.status === 'offered') schedule();
            },
            (err: unknown) => (askInReview.delete(c.mark), trace(`[jobs-jira] ${c.key}: ${msg(err)}`)),
          );
        }
        if (skipState().pr && modeCache !== 'po') {
          for (const r of rows) {
            const mark = `${r.repo}#${r.number}@${r.headSha}`;
            if ((r.author ?? '').toLowerCase() !== meGh || !r.draft || autoReadied.has(mark) || !readyForReview({ ...r, draft: false })) continue;
            if (!life.openedByJobs(`${r.repo.split('/').slice(-2).join('/')}#${r.number}`)) continue;
            autoReadied.add(mark);
            const key = prTicketKey(r.title, r.headRef);
            // Never ready for review with its documentation out of date; the next push is weighed again (a new head, a new mark).
            void docsGapOfPr((repo, n) => shared.gh.prDiff(repo, n), r.repo, r.number)
              .catch((err: unknown) => ({ known: false as const, why: msg(err) }))
              .then((gap) => {
                if (gap.known && gap.missing.length > 0) {
                  trace(`[jobs-cockpit] autonomous: ${gapMessage(r.number, gap.missing)}`);
                  return { ok: false as const, reason: 'documentation out of date', quiet: true };
                }
                return shared.gh.markReady(r.repo, r.number);
              })
              .then(async (out) => {
                if ('quiet' in out) return;
                if (!out.ok) {
                  trace(`[jobs-cockpit] autonomous: #${r.number} could not be marked ready for review`);
                  return;
                }
                const moved = key ? await life.readyForReview(key, `lc-${Date.now()}`).catch(() => undefined) : undefined;
                markedReady.add(`${r.repo}#${r.number}`);
                const note = `Autonomous: #${r.number} passed its pipelines and is ready for review${moved?.status === 'moved' ? `; ${key} moved to ${moved.transition.name}` : ''}.`;
                trace(`[jobs-cockpit] ${note}`);
                say(note);
                void prsRefresh.trigger('manual');
              });
          }
        }
      }
    }
    // After a reload the window's memory is empty: an address run still Running in the ledger is followed again from the head it recorded.
    for (const rec of listing ? ledger.list() : []) {
      if (rec.kind !== 'agent' || rec.agent !== 'address' || rec.status !== 'running' || !rec.repo || rec.number === undefined || !rec.head) continue;
      const k = `${rec.repo}#${rec.number}`;
      if (!addressing.has(k)) addressing.set(k, { id: rec.id, head: rec.head, plan: '', ...(rec.withYou ? { withYou: true } : {}) });
    }
    for (const d of meGh ? reRequestsDue(rows, context.globalState.get<ReRequestMemo>(RE_REQUEST_KEY) ?? {}, Date.now()) : []) {
      const mark = `${d.repo}#${d.number}@${d.head}:${d.logins.join(',')}`;
      if (reRequesting.has(mark)) continue;
      reRequesting.add(mark);
      void (async () => {
        if (await viewerGate()) return;
        const out = await shared.gh.requestReviewers(d.repo, d.number, d.logins);
        const memo = context.globalState.get<ReRequestMemo>(RE_REQUEST_KEY) ?? {};
        await context.globalState.update(RE_REQUEST_KEY, rememberAsk(memo, d, Date.now(), out.ok ? undefined : out.reason));
        trace(`[jobs-cockpit] ${d.repo}#${d.number}: re-request review from ${d.logins.join(', ')}: ${out.ok ? 'done' : out.reason}`);
        say(out.ok ? `Asked ${d.logins.join(', ')} to review #${d.number} again: the changes they requested were pushed.` : `#${d.number}: J.O.B.S could not ask ${d.logins.join(', ')} to review again (${out.reason}). It tries again in 10 minutes; GitHub's "Re-request review" does it by hand.`);
      })()
        .catch((err: unknown) => trace(`[jobs-cockpit] re-request review failed: ${msg(err)}`))
        .finally(() => reRequesting.delete(mark));
    }
    for (const over of listing ? ledger.chatRunsOver(rows) : []) {
      ledger.finishDispatch(over.id, over.why, true);
      ledger.respondMatching({ repo: over.repo, number: over.number }, over.agent);
      if (over.agent === 'fix') fixing.delete(`${over.repo}#${over.number}`);
      else if (over.agent === 'address') addressing.delete(`${over.repo}#${over.number}`);
    }
    if (listing?.me) {
      for (const rec of ledger.list()) {
        if (rec.kind !== 'agent' || rec.agent !== 'review' || !rec.key || rec.number !== undefined || rec.status !== 'running') continue;
        const mineToReview = prs.filter((p) => prTicketKey(p.title, p.headRef) === rec.key!.toUpperCase());
        const seen = mineToReview.map((p) => {
          const id = classifyPr(p, { now: Date.now(), me: listing.me ?? '' }).id;
          const at = p.myActivityAt ? Date.parse(p.myActivityAt) : NaN;
          return { needsReview: id === 'needs-review' || id === 're-review', ...(Number.isFinite(at) ? { reviewedAt: at } : {}) };
        });
        ledger.reviewSettled(rec.key, seen);
      }
    }
    const lifeNow = lifecycleNow();
    if (lifeNow && board?.me) {
      const isMe = selfMatcher({ ...(listing?.me ? { github: listing.me } : {}), jira: board.me, aliases: selfAliases });
      for (const c of inProgressCandidates(board.tickets, { boardMe: board.me, branches: (k) => (ticketBranches.get(k) ?? []).map((b) => ({ branch: b.branch, ahead: b.ahead, ...(b.author ? { author: b.author } : {}), ...(b.authorEmail ? { authorEmail: b.authorEmail } : {}) })), isMe, asked: askInProgress })) {
        askInProgress.add(c.key);
        void lifeNow.workStarted(c.key, c.branch, `lc-${Date.now()}`).then(
          (out) => {
            if (out.status === 'error') askInProgress.delete(c.key);
            if (out.status === 'offered') schedule();
          },
          (err: unknown) => (askInProgress.delete(c.key), trace(`[jobs-jira] ${c.key}: ${msg(err)}`)),
        );
      }
    }
    // A ticket the board says is closed takes its stopped run,
    // its finished agents and their questions with it (a run still working is settled once it stops).
    for (const t of board?.tickets ?? []) {
      if (!DONE_RE.test(t.status.trim())) continue;
      const settled = ledger.closedOutside(t.key, t.status.trim());
      if (!settled.length) continue;
      for (const g of gateRegistry().pendingFor(t.key.toUpperCase())) gateRegistry().closeRun(g.runId);
      trace(`[jobs-cockpit] ${t.key} is ${t.status.trim()} on the board: settled ${settled.join(', ')}`);
    }
    const owned = new Set(ledger.toRuns().map((r) => r.key?.toUpperCase()).filter(Boolean));
    void readSelf();
    queue = buildQueue({
      now: Date.now(),
      me: { ...(listing?.me ? { github: listing.me } : {}), ...(board?.me ? { jira: board.me } : {}), ...(selfAliases.length ? { aliases: selfAliases } : {}) },
      prs,
      tickets: queueTickets = (board?.tickets ?? [])
        .filter((t) => !DONE_RE.test(t.status.trim()))
        .map((t) => {
          const branches = ticketBranches.get(t.key.toUpperCase())?.map((b) => (engaged.branchJoined(b.repo, b.branch) ? { ...b, joined: true } : b));
          return {
            ...t,
            ...(devChats.has(t.key.toUpperCase()) ? { chat: true } : {}),
            ...(branches?.length ? { branches } : {}),
            ...(engaged.ticketJoined(t.key) ? { joined: true } : {}),
            ...(engaged.takenOver(t.key) ? { takenOver: true } : {}),
          };
        }),
      runs: [...ledger.toRuns().map(titled).map(withChatWait), ...sidecarRuns().filter((r) => !r.key || !owned.has(r.key.toUpperCase()))],
      decisions: decisionInputs(),
      ignore: { prs: liveSettings.prsIgnore(), tickets: liveSettings.ticketsIgnore() },
      refine: refineRule(),
      queued: jiraPacer().queued(),
      ready: readyRule(),
      ...(itsmFeed.snapshot ? { itsm: { records: itsmShown(), links: itsmLinks.all() } } : {}),
    });
    itsmFeed.noteUnknownStates(queue.itsmUnknown);
    void ticketChanges?.note(queueTickets, flowIsAtWork()).catch((err: unknown) => trace(`[jobs-flows] the changes on the boards: ${err instanceof Error ? err.message : String(err)}`));
  };

  /** S4: what Dev mode's "Needs refinement" follows: the PO lifecycle's Refine by Devs (a label, or a status in statuses mode). */
  const refineRule = (): { mode: 'labels' | 'statuses'; name: string } => {
    const lc = lifecycleFrom((k) => vscode.workspace.getConfiguration('jobs.po').get(k));
    return { mode: lc.mode, name: lc.refineByDevs };
  };
  /** Dev mode's Ready group follows PO mode's Backlog ready (the same lifecycle setting). */
  const readyRule = (): { mode: 'labels' | 'statuses'; name: string } => {
    const lc = lifecycleFrom((k) => vscode.workspace.getConfiguration('jobs.po').get(k));
    return { mode: lc.mode, name: lc.backlogReady };
  };

  /** my own pull request (nothing to review; its comments are addressed in the ticket's Dev chat). */
  const isMinePr = (pr: PrRow): boolean => pr.mine === true || (!!prActions.listing?.me && pr.author.toLowerCase() === prActions.listing.me.toLowerCase());
  const prRowOf = (item: QueueItem): PrRow | undefined => {
    if (item.ref.repo === undefined || item.ref.number === undefined) return undefined;
    return (prActions.listing?.groups ?? []).flatMap((g) => g.rows).find((r) => r.repo === item.ref.repo && r.number === item.ref.number) ?? held.get(item.id)?.row;
  };
  // Caveat 5: each listed PR's ticket key, so the PRs of one ticket draw as one group; the groups the person opened.
  const prKeys = (): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const r of (prActions.listing?.groups ?? []).flatMap((g) => g.rows)) {
      const k = ticketKeyOfPr(r.title, r.headRef);
      if (k) out[`${r.repo}#${r.number}`] = k;
    }
    return out;
  };
  const expanded = new Set<string>();
  const itemById = (id: string | undefined): QueueItem | undefined => {
    if (!id) return undefined;
    if (id.startsWith(PR_GROUP_PREFIX)) return groupByTicket(queue.items, prKeys()).find((i) => i.id === id);
    return queue.items.find((i) => i.id === id) ?? held.get(id)?.item;
  };

  // ---- C2: the Merge button and Move to Done -------------------------------------------------------------------------------
  const mergeCtl = new MergeControl({
    fresh: (repo, number) => shared.gh.freshRow(repo, number, prActions.listing?.me),
    methodSetting: () => {
      const v = cfg().get<string>('github.mergeMethod', 'default');
      return (v === 'merge' || v === 'squash' || v === 'rebase' ? v : 'default') as MergeMethodSetting;
    },
    methods: (repo) => shared.gh.mergeMethods(repo),
    merge: (click, method) => shared.gh.mergePr(click, method),
    mergeSha: async (repo, number) => {
      const ref = parseRepoRef(repo);
      if (!ref) return undefined;
      const r = await shared.gh.api(await shared.gh.hostFor(repo)).get(`repos/${ref.owner}/${ref.repo}/pulls/${number}`);
      const sha = (r.body as { merge_commit_sha?: unknown } | null)?.merge_commit_sha;
      return typeof sha === 'string' && sha ? sha : undefined;
    },
    ticketFacts: async (key) => {
      const v = readIssue(await shared.jira.issue(key, ['summary', 'description']));
      return { summary: v.summary, acceptance: acceptanceLines(v.description) };
    },
    stillOpen: (key, except) => prActions.listing?.groups.flatMap((g) => g.rows).filter((r) => `${r.repo}#${r.number}` !== except && ticketKeyOfPr(r.title, r.headRef) === key).map((r) => shortPrRef(r.repo, r.number)),
    life: {
      draftDone: (pr, facts) => lifeOf().draftDone(pr, facts),
      publishDone: (key, pr, sha, comment, runId, source) => lifeOf().publishDone(key, pr, sha, comment, runId, source),
    },
    journal: (line) => trace(line),
    onChange: () => schedule(),
  });

  // ---- the focus -----------------------------------------------------------------------------------------------------------
  async function mode(): Promise<'dev' | 'po' | undefined> {
    const m = await sidecar
      .request<{ mode?: string }>('mode/get', {})
      .then((r) => r.mode)
      .catch(() => sidecar.request<{ mode?: string }>('mode/init', { storagePath }).then((r) => r.mode, () => undefined));
    return m === 'po' || m === 'dev' ? m : undefined;
  }

  const startView = (item: QueueItem) => {
    const t = board?.tickets.find((x) => x.key === item.ref.key);
    if (!t || !item.ref.key || item.kind === 'prgroup') return undefined;
    const dev = ledger.list().some((r) => r.kind === 'run' && r.key === item.ref.key && r.status !== 'done' && r.status !== 'failed');
    return start.view(item.ref.key, { assignee: t.assignee, status: t.status }, board?.me, dev);
  };

  /**
   * B3: the mechanical estimate of an action (code, from recorded actuals; never a model call). It warns and never blocks: a red one leaves the
   * button as it was. Absent when no hub is running.
   */
  const estimateLine = (kind: ActionKind, key: string, repo?: string): StartView['estimate'] | undefined => {
    const v = getBudgetHub()?.estimate(kind, scopeOf(kind, key, repo), key);
    return v ? { text: v.text, tone: v.tone, title: v.title } : undefined;
  };
  /** The Start control with its estimate on the note line while a click would still start the run. */
  const withEstimate = (v: StartView | undefined, kind: ActionKind, key: string | undefined): StartView | undefined => {
    if (!v || !key || !(v.phase === 'assign' || v.phase === 'start' || v.phase === 'takeover' || v.phase === 'continue')) return v;
    const estimate = estimateLine(kind, key);
    return estimate ? { ...v, estimate } : v;
  };
  /** The estimate of the action an item's header offers that is not Start: Review (a pull request that is not mine) or Refine (a ticket). */
  const otherEstimate = (item: QueueItem, started: StartView | undefined): StartView['estimate'] | undefined => {
    if (started?.estimate) return undefined;
    if (item.kind === 'pr' || item.kind === 'prgroup') {
      const pr = prRowOf(item);
      const key = item.ref.key ?? (pr ? ticketKeyOfPr(pr.title, pr.headRef) : undefined) ?? (pr ? `PR-${pr.number}` : undefined);
      // B4 M5(c): MY pull request offers Address comments, Fix the checks or (its chat gone) a touch-up: each has its own estimate line.
      if ((item.kind === 'pr' && pr && isMinePr(pr)) || (item.kind === 'prgroup' && shownPrs(item).some((r) => isMinePr(r)))) return key ? estimateLine(ownPrActionKind(item.stateId), key, pr?.repo) : undefined;
      return key ? estimateLine('review', key, pr?.repo) : undefined;
    }
    if (item.kind === 'ticket' && item.ref.key && !item.itsm) return estimateLine('refine', item.ref.key);
    return undefined;
  };

  /** the ticket an item belongs to, when it is not the person's: Join it or take it over as a whole. */
  const wholeKeyOf = (item: QueueItem): string | undefined => {
    if (item.kind === 'prgroup' || item.kind === 'ticket' || item.kind === 'branch') return item.ref.key?.toUpperCase();
    const pr = prRowOf(item);
    return item.kind === 'pr' && pr ? ticketKeyOfPr(pr.title, pr.headRef) : undefined;
  };
  const wholeOf = (item: QueueItem): { whole?: { key: string; joined: boolean } } => {
    const key = wholeKeyOf(item);
    if (!key) return {};
    const t = board?.tickets.find((x) => x.key.toUpperCase() === key);
    const mine = !!t?.assignee && !!board?.me && t.assignee.toLowerCase() === board.me.toLowerCase();
    if (mine) return {}; // already the person's (assigned, or taken over)
    if (item.kind === 'branch' && item.mine) return {}; // the person's own branch (their commits), whoever the ticket is assigned to
    const pr = item.kind === 'pr' ? prRowOf(item) : undefined;
    if (pr && isMinePr(pr)) return {}; // the person's own pull request
    return { whole: { key, joined: engaged.ticketJoined(key), ...(pr ? { branchJoined: engaged.branchJoined(pr.repo, pr.headRef) } : {}) } };
  };
  /** the one branch a branch row or a pull request stands for (a PR: its head branch), for Join / Takeover this branch. */
  const branchFocus = (item: QueueItem): { repo: string; name: string; author?: string; what: string; url?: string } | undefined => {
    if (item.kind === 'branch' && item.branch) {
      const b = item.branch;
      return { repo: b.repo, name: b.name, ...(b.author ? { author: b.author } : {}), what: `${b.ahead} commit${b.ahead === 1 ? '' : 's'} beyond its default branch, no pull request yet` };
    }
    const pr = item.kind === 'pr' ? prRowOf(item) : undefined;
    return pr?.headRef ? { repo: pr.repo, name: pr.headRef, author: pr.author, what: `the branch of pull request #${pr.number}`, ...(pr.url ? { url: pr.url } : {}) } : undefined;
  };
  /** a ticket's collapsed item that is the person's own work: assigned to them, taken over, or every PR theirs. */
  const ownGroup = (item: QueueItem): boolean => {
    if (item.kind !== 'prgroup' || !item.ref.key) return false;
    const key = item.ref.key.toUpperCase();
    const t = board?.tickets.find((x) => x.key.toUpperCase() === key);
    if (t?.assignee && board?.me && t.assignee.toLowerCase() === board.me.toLowerCase()) return true;
    if (engaged.takenOver(key)) return true;
    const rows = shownPrs(item);
    return rows.length > 0 && rows.every((r) => isMinePr(r));
  };
  /** The repositories of a ticket's work: those of its open PRs and of its branches with changes. */
  const reposOfTicket = (key: string): string[] => {
    const tail = (r: string): string => r.toLowerCase().split('/').slice(-2).join('/');
    const fromPrs = (prActions.listing?.groups ?? []).flatMap((g) => g.rows).filter((r) => ticketKeyOfPr(r.title, r.headRef) === key).map((r) => tail(r.repo));
    const fromBranches = (ticketBranches.get(key) ?? []).map((b) => tail(b.repo));
    return [...new Set([...fromPrs, ...fromBranches])];
  };
  /** a ticket's collapsed item with branches and no pull request yet is the ticket itself (its focus, its Dev chat). */
  const effective = (item: QueueItem): QueueItem => (item.kind === 'prgroup' && groupPrs(item).length === 0 ? item.ticketRow ?? item : item);
  /** a branch row's facts from the last branch scan. */
  const branchOf = (item: QueueItem): TicketBranch | undefined =>
    item.branch && item.ref.key ? (ticketBranches.get(item.ref.key.toUpperCase()) ?? []).find((b) => b.repo === item.branch!.repo && b.branch === item.branch!.name) : undefined;
  /** What Revert and Let Go both clear: J.O.B.S's own records of a ticket; returns what was cleared, in words. */
  const clearTicketRecords = async (x: string): Promise<string[]> => {
              const said: string[] = [];
              const recs = ledger.list().filter((r) => r.key?.toUpperCase() === x);
              for (const r of recs) ledger.remove(r.id);
              if (recs.length) said.push('its run');
              for (const g of gateRegistry().pendingFor(x)) gateRegistry().closeRun(g.runId);
              if (takeoverStore.pending(x)) said.push('its takeover record');
              takeoverStore.done(x);
              engaged.forget(x);
              start.forget(x);
              const orders = lifecycleNow()?.forget(x) ?? 0;
              if (orders) said.push(`${orders} Jira order${orders === 1 ? '' : 's'}`);
              await new FileRunMemory(storagePath).clear(x);
              for (const f of [joinPath(storagePath, 'setup', `${x}.json`), joinPath(storagePath, `plan-${x}.md`)]) await fsp.rm(f, { force: true }).catch(() => undefined);
              said.push('its plan, research memory and setup');
              const session = masterSession();
              if (session) {
                session.store.update((s) => {
                  for (const h of s.handoffs) if (h.ticket.toUpperCase() === x && h.status !== 'done') Object.assign(h, { status: 'done', report: 'Cleared: J.O.B.S was told to forget the ticket (Revert or Let Go).', updatedAt: Date.now() });
                });
                session.store.dropTicket(x);
                said.push('its handoffs');
              }
              return said;
            };
  // Tickets Revert wiped and that wait for Let Go (the same button, its second click). A new run of the ticket ends the wait.
  const REVERTED_KEY = 'jobs.cockpit.reverted';
  const revertedKeys = (): string[] => context.globalState.get<string[]>(REVERTED_KEY) ?? [];
  const setReverted = (k: string, on: boolean): void => void context.globalState.update(REVERTED_KEY, [...revertedKeys().filter((x) => x !== k), ...(on ? [k] : [])]);
  const isReverted = (k: string | undefined): boolean => !!k && revertedKeys().includes(k.toUpperCase()) && !ledger.list().some((r) => r.key?.toUpperCase() === k.toUpperCase() && r.kind === 'run');

  /** The plan the Dev pipeline keeps for a ticket (`plan-KEY.md`), for its approval card. */
  const planOf = (key: string): string | undefined => {
    try {
      return readFileSync(joinPath(storagePath, `plan-${key.toUpperCase()}.md`), 'utf8');
    } catch {
      return undefined;
    }
  };
  // Read for the focused item only, each session re-read only when its files change.
  const chatCredits = new ChatCreditsReader(sessionDataDirOf(storagePath));
  const creditsOfItem = (keys: readonly (string | undefined)[], titles: readonly (string | undefined)[], spendKey: string | undefined): ItemCredits | undefined => {
    try {
      const chats = itemChats(chatSwitcher()?.records() ?? [], titles, keys);
      return itemCreditsOf(
        chats.map((c) => chatCredits.creditsOf(c.uri)),
        // The runs' chat step is already in the chats read here: only J.O.B.S's own calls are added.
        spendKey ? jobsOwnUsd(getBudgetHub()?.spentOn(spendKey)) : 0,
      );
    } catch {
      return undefined;
    }
  };
  const buildFocusFor = (whole: QueueItem, tabNow: TabId | undefined, modeNow: 'dev' | 'po' | undefined): FocusModel => {
    const item = effective(whole);
    const key = item.ref.key;
    const pr = prRowOf(item);
    // A ticket's PR group stands for the ticket's review: its record is that review (the newest), never a Dev run of the same key.
    const reviewOf = (k: string): WorkRecord | undefined =>
      ledger.openReview(k) ?? ledger.list().filter((r) => r.kind === 'agent' && r.agent === 'review' && r.number === undefined && r.key?.toUpperCase() === k.toUpperCase()).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const record =
      item.kind === 'prgroup' && key
        ? reviewOf(key)
        : ledger.list().find((r) => r.id === item.id || (r.kind !== 'agent' && key !== undefined && r.key === key) || (r.kind === 'agent' && pr && r.repo === pr.repo && r.number === pr.number) || (r.kind === 'agent' && key && r.key === key)) ??
          // A pull request no chat job worked on shows the run that delivered it (its milestones and progress)
          (pr && item.kind === 'pr' ? ledger.list().find((r) => r.kind === 'run' && r.key !== undefined && r.key.toUpperCase() === ticketKeyOfPr(pr.title, pr.headRef) && (r.status === 'running' || (r.status === 'done' && !openSteps(r).length))) : undefined);
    const life = item.kind === 'decision' ? lifecycleNow()?.items().find((i) => i.id === item.id) : item.lifecycleId ? lifecycleNow()?.items().find((i) => i.id === item.lifecycleId) : undefined;
    const handoff = key ? masterSession()?.store.get().handoffs.filter((h) => h.ticket === key).sort((a, b) => b.updatedAt - a.updatedAt)[0] : undefined;
    const linkedKey = pr ? ticketKeyOfPr(pr.title, pr.headRef) : undefined;
    const gateKey = key ?? linkedKey;
    const storyKey = key && stories.get(key) ? key : linkedKey && stories.get(linkedKey) ? linkedKey : undefined;
    const storyNow = storyKey ? stories.get(storyKey) : undefined;
    // Caveat 4: active work (a run, ad-hoc work, an agent on it) or a review (a PR) shows the criteria as a checklist.
    const checklist = item.kind === 'pr' || item.kind === 'run' || item.kind === 'agent' || (record !== undefined && record.kind !== 'adhoc');
    const itsmData = whole.itsm ? itsmHost.focusFor(whole) : undefined;
    // B4 M5(f): an ITSM item's spend is summed on its Jira ticket's key (the pipeline), or on its own number when it never had one (Triage, an answer).
    const spendKeyOf = (it: QueueItem, k: string | undefined): string | undefined => (it.itsm ? it.itsm.jiraKey ?? it.itsm.number : k);
    const refinementCount = item.stateId === 'needs-refinement' ? drawnItems().filter((x) => x.stateId === 'needs-refinement' && x.ref.key).length : 0;
    void refreshDocsTickets();
    const docsRepo = key ? docsTicketKeys.get(key.toUpperCase()) : undefined;
    const credits = creditsOfItem(
      [key, linkedKey, whole.itsm?.jiraKey, whole.itsm?.number, pr && !linkedKey ? prKey(pr.number) : undefined],
      [record?.chat, handoff?.chat?.title],
      spendKeyOf(whole, key ?? linkedKey),
    );
    return buildFocus({
      item,
      ...(docsRepo ? { docsRepo } : {}),
      ...(refinementCount > 1 ? { refinementCount } : {}),
      ...(tabNow ? { tab: tabNow } : {}),
      ...(progressStep.get(item.id) ? { progressStep: progressStep.get(item.id)! } : {}),
      ...(key && stories.get(key) ? { story: stories.get(key)! } : linkedKey && stories.get(linkedKey) ? { story: stories.get(linkedKey)! } : {}),
      ...(key && doubleChecks.get(key) ? { doubleCheck: doubleChecks.get(key)! } : {}),
      ...(key && dcRunning.has(key) ? { doubleCheckRunning: true } : {}),
      ...(withEstimate(startView(item), 'start', key) ? { start: withEstimate(startView(item), 'start', key)! } : {}),
      ...(otherEstimate(item, withEstimate(startView(item), 'start', key)) ? { estimate: otherEstimate(item, withEstimate(startView(item), 'start', key))! } : {}),
      ...(loadedBuild() ? { build: { at: loadedBuild()!.at, text: buildLine(loadedBuild()!.build) } } : {}),
      ...(credits ? { credits } : {}),
      ...(spendKeyOf(whole, key) && getBudgetHub()?.deliveryLines(spendKeyOf(whole, key)!).length ? { spent: getBudgetHub()!.deliveryLines(spendKeyOf(whole, key)!) } : {}),
      ...(pr ? { pr } : {}),
      // The merge conditions weigh how far behind its base the branch is, as the live status read it
      ...(mergeCtl.view(withBehind(pr), item.id) ? { merge: mergeCtl.view(withBehind(pr), item.id)! } : {}),
      ...(pr && prStatus.get(`${pr.repo}#${pr.number}`) ? { prStatus: prStatus.get(`${pr.repo}#${pr.number}`)! } : {}),
      ...(pr ? { prMilestones: prActions.milestonesOf(pr.repo, pr.number, 'review') ?? prActions.milestonesOf(pr.repo, pr.number, 'status') ?? [] } : {}),
      ...(record ? { record } : {}),
      ...(record && key && gateStepOf(record) === 'planning' && planOf(key) ? { planText: planOf(key)! } : gateKey && shownGate(gateKey, record)?.step === 'planning' && planOf(gateKey) ? { planText: planOf(gateKey)! } : {}),
      ...(isReverted(key) ? { reverted: true } : {}),
      // A pull request's row has no ticket key of its own, so the ticket's questions (the push
      // of its chat job, a new plan) were never looked up for it: the key is the one its title or branch names.
      ...(gateKey && shownGate(gateKey, record) ? { gate: shownGate(gateKey, record)! } : record && askGateOf(record.id) ? { gate: askGateOf(record.id)! } : {}),
      ...(life ? { lifecycle: { id: life.id, kind: life.kind, text: life.text, ...(life.comment ? { comment: life.comment } : {}), ...(life.commentSource ? { commentSource: life.commentSource } : {}) } } : {}),
      ...(handoff ? { handoff: { status: handoff.status, report: handoff.report, milestones: handoff.milestones, ...(handoff.chat ? { chatTitle: handoff.chat.title } : {}) } } : {}),
      ...(handoff?.chat ? { chat: { title: handoff.chat.title, recorded: true } } : {}),
      ...(pr && diffLines.get(`${pr.repo}#${pr.number}`) ? { diffLines: diffLines.get(`${pr.repo}#${pr.number}`)! } : {}),
      ...diffFocusOf(item, record),
      ...((key ?? linkedKey) && runJournal()?.list((key ?? linkedKey)!).length ? { journals: runJournal()!.list((key ?? linkedKey)!).length } : {}),
      ...(diffOpening ? { diffOpening } : {}),
      // B2b: a bare ITSM ticket has no Jira ticket to join or take over.
      ...(whole.itsm && !whole.itsm.jiraKey ? {} : wholeOf(item)),
      ...(item.kind === 'branch'
        ? { branchView: { commits: branchOf(item)?.commits ?? [], ...(branchOf(item)?.url ? { url: branchOf(item)!.url! } : {}), assignee: board?.tickets.find((t) => t.key === item.ref.key)?.assignee ?? null } }
        : {}),
      ...(key && (item.kind === 'ticket' || item.kind === 'prgroup') && ticketBranches.get(key.toUpperCase())?.length ? { branches: ticketBranches.get(key.toUpperCase())! } : {}),
      ...(pr && prActions.pendingPost(pr.repo, pr.number) ? { pendingPost: true, draft: draftOf(prActions.pendingPost(pr.repo, pr.number)!) } : {}),
      ...(pr ? { ownPr: isMinePr(pr) } : {}),
      // A PR whose ticket's review runs (or waits) in its own chat is reviewed there: no Draft a review / Review in chat of its own.
      ...(pr && item.kind === 'pr' && linkedKey && ledger.openReview(linkedKey) ? { ticketReview: ticketReviewOf(linkedKey, ledger.openReview(linkedKey)!) } : {}),
      ...(pr && addressOf(pr) ? { address: addressOf(pr)! } : {}),
      ...(pr && prActions.pendingPost(pr.repo, pr.number)?.proposed ? { proposedVerdict: prActions.pendingPost(pr.repo, pr.number)!.proposed! } : {}),
      ...(storyKey && storyNow ? { marks: marks.marksFor(storyKey, storyNow.criteria.rows), checklist } : {}),
      ...(item.kind === 'prgroup' ? groupFocusData(item) : {}),
      ...(ownGroup(item) ? { ownTicket: true, ...(board?.tickets.find((t) => t.key.toUpperCase() === key?.toUpperCase())?.summary ? { ticketTitle: board!.tickets.find((t) => t.key.toUpperCase() === key!.toUpperCase())!.summary } : {}) } : {}),
      // B2b: an ITSM item: its SLA, Activity and actions; a bare one also its story and its one button (Assign to me, then Triage).
      ...(itsmData ? { itsm: itsmData.itsm, ...(itsmData.story ? { story: itsmData.story } : {}), ...(itsmData.start ? { start: withEstimate(itsmData.start, whole.itsm?.jiraKey ? 'start' : 'triage', whole.itsm?.jiraKey ?? whole.itsm?.number ?? key)! } : {}) } : {}),
      ...(modeNow ? { mode: modeNow } : {}),
      ...(busy ? { busy } : {}),
      ...(message ? { message } : {}),
      now: Date.now(),
    });
  };

  const draftOf = (p: { body: string; kind: 'review-post' | 'recheck-post' }): { body: string; kind: 'review-post' | 'recheck-post' } => ({ body: p.body, kind: p.kind });
  /** The PR's ticket review, with the background review's step (or why it stopped) when it is the in-depth one. */
  const ticketReviewOf = (k: string, open: WorkRecord): NonNullable<FocusInput['ticketReview']> => {
    const st = deepReviewHub()?.state(k);
    const stopped = open.gate === 'stopped' || st?.status === 'stopped';
    return {
      key: k,
      chat: `Review - ${k}`,
      running: open.status === 'running',
      ...(st ? { background: { status: stopped ? 'stopped' : st.status, step: REVIEW_STEPS[Math.min(st.step, REVIEW_STEPS.length - 1)]!, ...(stopped ? { reason: st.reason ?? open.gateText ?? '' } : {}) } } : {}),
    };
  };

  /** What a Diff tab id (`repo#n` or `branch:repo#branch`) is, for the diff editor. */
  const changeTargetOf = (id: string): ChangeTarget | undefined => {
    const b = /^branch:(.+)#(.+)$/.exec(id);
    if (b) return { repo: b[1]!, branch: b[2]! };
    const row = (prActions.listing?.groups ?? []).flatMap((g) => g.rows).find((r) => `${r.repo}#${r.number}` === id);
    return row ? { repo: row.repo, branch: row.headRef, number: row.number, headSha: row.headSha } : undefined;
  };
  /** each PR of a ticket's group, as listed, its live status once read, and one timeline of everything that happened on them. */
  const diffFocusOf = (item: QueueItem, rec?: WorkRecord): { diffFiles?: { pr: string; repo: string; path: string; added: number; removed: number }[]; diffLoading?: boolean } => {
    if (item.kind === 'branch') {
      const b = branchOf(item);
      if (!b?.files?.length) return {};
      const id = `branch:${b.repo}#${b.branch}`;
      diffFiles.set(id, b.files.map((f) => ({ path: f.path, added: f.added, removed: f.removed, patch: `--- a/${f.path}\n+++ b/${f.path}\n${f.patch}` })));
      return { diffFiles: b.files.map((f) => ({ pr: id, repo: b.repo, path: f.path, added: f.added, removed: f.removed })) };
    }
    const rows = shownPrs(item);
    const files = rows.flatMap((r) => (diffFiles.get(`${r.repo}#${r.number}`) ?? []).map((f) => ({ pr: `${r.repo}#${r.number}`, repo: r.repo, path: f.path, added: f.added, removed: f.removed })));
    const loading = rows.some((r) => diffReading.has(`${r.repo}#${r.number}`));
    // With no pull request yet, the
    // run's own worktree change, each file opening in the diff editor against where the branch left the default branch
    if (!files.length && !rows.length && rec?.kind === 'run' && rec.worktrees?.length) {
      readWorktreeDiff(rec);
      const got = worktreeDiffs.get(rec.id);
      const wt = (got?.repos ?? []).flatMap((r) => r.files.map((f) => ({ pr: `wt:${r.repo}#worktree`, repo: r.repo, path: f.path, added: f.added, removed: f.removed })));
      return { ...(wt.length ? { diffFiles: wt } : {}), ...(!got && worktreeReading.has(rec.id) ? { diffLoading: true } : {}) };
    }
    return { ...(files.length ? { diffFiles: files } : {}), ...(loading ? { diffLoading: true } : {}) };
  };
  const groupFocusData = (item: QueueItem): { groupRows: PrRow[]; groupStatus: Record<string, PrStatus>; groupTimeline: TimelineEvent[] } => {
    const groupRows: PrRow[] = [];
    const groupStatus: Record<string, PrStatus> = {};
    const groupTimeline: TimelineEvent[] = [];
    const ms = (iso: string | undefined): number | undefined => {
      const t = iso ? Date.parse(iso) : NaN;
      return Number.isFinite(t) ? t : undefined;
    };
    for (const c of item.children ?? []) {
      const row = prRowOf(c);
      if (!row) continue;
      groupRows.push(row);
      const id = `${row.repo}#${row.number}`;
      const st = prStatus.get(id);
      if (st) groupStatus[id] = st;
      const name = shortPrRef(row.repo, row.number);
      const opened = ms(row.createdAt);
      if (opened !== undefined) groupTimeline.push({ at: opened, text: `${name} opened by ${row.author}` });
      const commit = ms(row.lastCommitAt);
      if (commit !== undefined) groupTimeline.push({ at: commit, text: `${name}: last commit` });
      const mine = ms(row.myActivityAt);
      if (mine !== undefined) groupTimeline.push({ at: mine, text: `${name}: your review`, tone: 'green' });
      for (const action of ['review', 'recheck'] as const) {
        for (const m of prActions.milestonesOf(row.repo, row.number, action) ?? []) groupTimeline.push({ text: `${name}: ${m.note ? `${m.label}: ${m.note}` : m.label}`, tone: m.state === 'failed' ? 'red' : m.state === 'done' ? 'green' : m.state === 'running' ? 'blue' : 'grey' });
      }
      // A draft or re-check made on this PR on its own (a row of its own before it joined the ticket's review).
      for (const r of ledger.list().filter((x) => x.kind === 'agent' && x.number === row.number && x.repo !== undefined && sameRepo(x.repo, row.repo))) {
        for (const line of (r.log ?? '').split('\n').filter(Boolean).slice(-6)) {
          const ev = logEvent(line, r.updatedAt);
          groupTimeline.push({ ...ev, text: `${name}: ${ev.text}` });
        }
        if (r.result) groupTimeline.push({ at: r.updatedAt, text: `${name}: ${r.result}` });
      }
    }
    return { groupRows, groupStatus, groupTimeline };
  };

  let modeCache: 'dev' | 'po' | undefined;

  // ---- the PO surface (po/cockpit). In PO mode it draws the tracker column and the right column and answers the clicks; this file only routes. ----
  let poSurface: PoSurface | undefined;
  const po = (): PoSurface | undefined => {
    if (modeCache !== 'po') return undefined;
    poSurface ??= createPoCockpit(context, {
      changed: () => schedule(),
      trace,
      // The ITSM records the account follows, for the boards they are mapped to (jobs.po.itsm)
      itsm: () => queue.items.filter((i) => i.group === 'itsm' && i.itsm).map((i) => ({ id: i.id, number: i.itsm!.number, title: i.title, state: i.state, ...(i.itsm!.group ? { group: i.itsm!.group } : {}), needsYou: !!i.itsm!.need })),
    });
    return poSurface;
  };

  /** PO mode: opens the PO autonomy page (the "Autonomous n of 6" chip, the Configuration row). False outside PO mode. */
  const openPoAutonomy = (): boolean => {
    const p = po();
    if (!p) return false;
    config = false;
    p.openAutonomy();
    schedule({ resetScroll: true });
    return true;
  };

  // ---- drawing ---------------------------------------------------------------------------------------------------------------
  /** What the Configuration sheet's pills say: how many settings the person changed, whether Expose is on (and live), the build. */
  const configInfo = (): ConfigInfo => {
    let changed = 0;
    try {
      const all = vscode.workspace.getConfiguration();
      changed = buildDefs(context.extension.packageJSON?.contributes?.configuration).filter((d) => all.inspect(d.key)?.globalValue !== undefined).length;
    } catch {
      // the pill is a convenience
    }
    return { changed, expose: isExposedNow() ? (isLiveNow() ? 'live' : 'on') : 'off', version: EXTENSION_VERSION, ...(modeCache === 'po' ? { poAutonomy: true } : {}) };
  };

  // ---- notifications on the cockpit -------------------------------------------------------------------------------------
  const entriesNow = (): readonly NotifyEntry[] => notifyService()?.list() ?? [];
  /** The queue as it is drawn (a ticket's PRs as one collapsed item), which is what a notification's item is looked up in. */
  /** The ITSM items the PO column draws, narrowed by the command box's text like the rest of its rows. */
  const itsmMatching = (q: string): QueueItem[] => {
    const text = q.trim().toLowerCase();
    return queue.items.filter((i) => i.group === 'itsm' && (!text || `${i.key} ${i.title} ${i.state} ${i.meta}`.toLowerCase().includes(text)));
  };
  /** An ITSM item that has no Jira counterpart: nothing but the ITSM focus (B2b) can show it. */
  const bareItsm = (i: QueueItem): boolean => i.group === 'itsm' && !i.itsm?.jiraKey;
  const drawnItems = (): QueueItem[] => groupByTicket(queue.items, prKeys());
  /** The items a notification is matched to: the tracker's rows in PO mode, the queue's in Dev. */
  const trayItems = (): QueueItem[] => po()?.trayItems() ?? drawnItems();
  const notifyState = (): Partial<CockpitViewState> => {
    const list = entriesNow();
    const out: Partial<CockpitViewState> = { unread: unreadCounts(list) };
    const now = Date.now();
    if (whole) {
      const digest = digestOf(list, awaySince, now);
      out.nview = { model: notifyWholeOf(list, drawnItems(), { filter: nFilter, query: nQuery, ...(nSelected ? { selected: nSelected } : {}) }, now), ...(digest ? { digest } : {}), historyDays: readNotifySettings().historyDays };
    }
    if (trayOpen) out.tray = trayOf(list, trayItems(), now, po() ? 'po' : 'dev');
    if (notifFocus && whole) out.notifFocus = notifFocus;
    return out;
  };
  /** The cockpit is in front of the person: visible, its panel the active one, the window focused. No toast then (the bell and the row dot are enough). */
  const inFront = (): boolean => !!panel && panel.visible && panel.active && vscode.window.state.focused;
  /** Remembers when the person last had the cockpit in front of them (at most once a minute while they do). */
  const stampActive = (force = false): void => {
    const t = Date.now();
    if (!force && t - stampedAt < 60_000) return;
    stampedAt = t;
    void context.globalState.update(AWAY_KEY, t);
  };
  /** The cockpit just came in front again: if it was away long enough, "Since you were away" counts from when it left. */
  const noteReturned = (): void => {
    const was = context.globalState.get<number>(AWAY_KEY);
    if (was !== undefined && Date.now() - was >= AWAY_MIN_MS && awaySince === undefined) awaySince = was;
    stampActive(true);
  };

  // ---- several rows at once, and the right-click menu (rowMenu.ts) ------------------------------------------------------
  /** The Dev queue's rows as drawn, top to bottom (the filter tab, the query, the open groups). */
  const drawnOrder = (): string[] => drawnRowIds(visibleQueue(queue, { filter, query, showIgnored, prKeys: prKeys() }).sections, expanded);
  /** A refresh or a filter change keeps only the selected rows still drawn; one left is a plain selection again. */
  const pruneSelection = (): void => {
    if (multi.length < 2) return;
    const kept = keepVisible(multi, drawnOrder());
    if (kept.length > 1) multi = kept;
    else {
      multi = [];
      if (kept[0]) selected = kept[0];
    }
  };
  const nameOf = (i: QueueItem): string => (i.kind === 'adhoc' ? i.title : i.kind === 'pr' ? `PR ${i.key}` : i.key);
  const setItems = (): QueueItem[] => multi.map((id) => itemById(id)).filter((i): i is QueueItem => i !== undefined);
  const setFocus = (): SetFocusModel => {
    const items = setItems();
    return {
      items: items.map((i) => ({ id: i.id, name: nameOf(i), title: i.title, state: i.state, tone: i.tone })),
      common: commonActions(items.map((i) => buildFocusFor(i, undefined, modeCache))),
      ...(bulkNote ? { note: bulkNote } : {}),
      ...(bulkBusy ? { busy: bulkBusy } : {}),
      ...(process.platform === 'darwin' ? { mac: true } : {}),
    };
  };
  /** The tickets' stories, one read at a time: a story-first ticket's Start control is part of what it offers. */
  const loadSet = async (): Promise<void> => {
    for (const i of setItems()) {
      const key = effective(i).ref.key;
      if (key) await ensureStory(key);
    }
  };
  /** Ctrl/Cmd-click (`toggle`) and Shift-click (`range`) on a queue row. */
  const pickRows = async (id: string | undefined, how: 'toggle' | 'range'): Promise<void> => {
    if (!id) return;
    const order = drawnOrder();
    const from = anchor ?? selected;
    const next = nextSelection({ ids: multi.length > 1 ? multi : selected && order.includes(selected) ? [selected] : [], ...(from ? { anchor: from } : {}) }, id, how, order);
    if (next.ids.length < 2) {
      await select(next.ids[0]);
      anchor = next.anchor;
      return;
    }
    config = false;
    notifFocus = undefined;
    multi = next.ids;
    anchor = next.anchor;
    bulkNote = undefined;
    schedule();
    await loadSet();
  };
  /** A right-click (or Shift+F10) on a row: a row outside the selection is selected first, as a plain click would (without opening its chat). */
  const openRowMenu = async (id: string | undefined, x: number, y: number, seq: unknown): Promise<void> => {
    const it = itemById(id);
    if (!it || !panel) return;
    let html: string;
    if (multi.length > 1 && multi.includes(it.id)) {
      await loadSet();
      const items = setItems();
      html = renderSetMenu(items.length, commonActions(items.map((i) => buildFocusFor(i, undefined, modeCache))));
    } else {
      if (selected !== it.id || multi.length > 1) await select(it.id);
      const key = effective(it).ref.key;
      if (key) await ensureStory(key);
      html = renderRowMenu(buildFocusFor(it, tab, modeCache));
      draw(); // the page has the row selected before the menu opens over it
    }
    void panel?.webview.postMessage({ type: 'row-menu', html, x, y, seq });
  };
  /** The Start control's click (the one handler of the 'start-click' message). `reread`: read the board after it (a bulk run reads it once, at the end). */
  const startClickAct = async (it: QueueItem | undefined, phase: StartPhase, reread = true): Promise<ClickOutcome | undefined> => {
    if (it && bareItsm(it)) {
      const run = itsmHost.startClick(it, phase).then((out) => (out.status === 'error' ? say(out.message) : void itsmRefresh.trigger('manual')));
      schedule();
      await run;
      return undefined;
    }
    if (!it?.ref.key || !CLICKABLE.has(phase)) return undefined;
    const run = start.click(it.ref.key, phase).then((out) => {
      if (out.status === 'error') say(out.message);
      else if (reread) void readBoard().then(() => schedule(), () => schedule());
      return out;
    });
    schedule();
    return run;
  };
  let bulkRunning = false;

  /** The work an item's launch stands for: its ticket (a run), or its review's key (a ticket's pull requests are reviewed together, once). */
  const launchKeyOf = (it: QueueItem, family: LaunchFamily): string => {
    const item = effective(it);
    const pr = prRowOf(item);
    if (family === 'review' && item.kind === 'pr' && pr) return (ticketKeyOfPr(pr.title, pr.headRef) ?? `PR-${pr.number}`).toUpperCase();
    return (item.ref.key ?? item.id).toUpperCase();
  };
  /** One item's own action, through the same path as its one click (rowMenu.ts LAUNCH_ACTS). */
  const launchOne = async (it: QueueItem, a: { key: string; phase?: string }): Promise<{ ok: boolean; reason?: string }> => {
    const key = effective(it).ref.key;
    switch (a.key) {
      case 'start-click:start':
      case 'start-click:continue': {
        const r = await startClickAct(it, a.phase as StartPhase, false);
        return r?.status === 'started' ? { ok: true } : { ok: false, reason: r?.status === 'error' ? r.message : r?.status === 'ignored' ? r.reason : 'it did not start' };
      }
      case 'run-resume':
        return key ? dispatchStart(key) : { ok: false, reason: 'it has no ticket' };
      case 'group-resume':
        return key ? resumeGroup(key).run : { ok: false, reason: 'it has no ticket' };
      case 'pr-review':
        return reviewPr(it);
      case 'group-review':
        return reviewGroup(it);
      default:
        return { ok: false, reason: 'no longer offered for it' };
    }
  };
  /**
   * Start (N) / Review (N). ONE confirmation for the whole set (every item with its estimate, the summed total), then every item launched at
   * once through its own single-item path, none waiting for another and no cap; a failed launch is that item's and the others go on. Each run then
   * asks its own questions inside itself, as one started alone would.
   */
  const runLaunch = async (family: LaunchFamily, word: string, items: QueueItem[]): Promise<void> => {
    const seen = new Map<string, { item: QueueItem; names: string[] }>();
    for (const i of items) {
      const k = launchKeyOf(i, family);
      const had = seen.get(k);
      if (had) had.names.push(nameOf(i));
      else seen.set(k, { item: i, names: [nameOf(i)] });
    }
    const groups = [...seen.entries()].map(([k, g]) => ({ ...g, key: k, name: g.names.length > 1 ? `${k} (${g.names.join(', ')})` : g.names[0]! }));
    const hub = getBudgetHub();
    const rows: LaunchRow[] = groups.map((g) => {
      const pr = prRowOf(effective(g.item));
      const kind = family === 'review' ? 'review' : 'start';
      const usd = hub?.estimate(kind, scopeOf(kind, g.key, pr?.repo), g.key).estimateUsd;
      return { name: g.name, title: g.item.title, ...(usd !== undefined ? { usd } : {}) };
    });
    const c = launchConfirm(family, word, rows, hub?.remaining());
    if (!(await askYes(c.title, c.detail, c.yes))) {
      bulkNote = 'Nothing was started.';
      schedule();
      return;
    }
    bulkRunning = true;
    bulkNote = undefined;
    bulkBusy = `${word}: launching ${groups.length}, each on its own…`;
    schedule();
    const launch = async (g: (typeof groups)[number]): Promise<{ ok: boolean; reason?: string }> => {
      const now = itemById(g.item.id);
      if (!now) return { ok: false, reason: 'no longer in the queue' };
      const a = launchActionOf(buildFocusFor(now, undefined, modeCache), family);
      if (!a) return { ok: false, reason: 'no longer offered for it' };
      return launchOne(now, a);
    };
    // Each start assigns and moves its ticket in Jira, so Start (N) goes one ticket per turn of the pacer, all
    // shown Queued at once; Review (N) writes nothing to Jira and launches at once
    if (family === 'start') bulkBusy = `${word}: ${groups.length} queued, one every ${Math.round(tunable('jira.massActionGapSeconds'))} s so Jira never rate-limits…`;
    schedule();
    const out =
      family === 'start'
        ? (await jiraPacer().all(groups, (g) => g.key, launch)).map((r, n) => ({ name: groups[n]!.name, ok: r.ok, ...(r.reason ? { reason: r.reason } : {}) }))
        : await launchAll(groups, (g) => g.name, launch);
    bulkRunning = false;
    bulkBusy = undefined;
    message = undefined;
    const line = launchSummary(family, out);
    bulkNote = line;
    void readBoard().then(() => schedule(), () => schedule());
    if (keepVisible(multi, drawnOrder()).length < 2) void vscode.window.showInformationMessage(`J.O.B.S: ${line}`);
    schedule();
  };

  /** The bulk acts that write to Jira: they go through the pacer (jira/pacer.ts), one ticket per turn, all shown Queued meanwhile. */
  const PACED_BULK: ReadonlySet<string> = new Set(['start-click:assign', 'mark-refined']);
  const pacedBulk = async (items: QueueItem[], one: (it: QueueItem) => Promise<{ ok: boolean; reason?: string }>, label: string): Promise<BulkOutcome[]> => {
    bulkBusy = `${label}: ${items.length} queued, one every ${Math.round(tunable('jira.massActionGapSeconds'))} s so Jira never rate-limits…`;
    schedule();
    const res = await jiraPacer().all(items, (i) => (effective(i).ref.key ?? i.key).toUpperCase(), one);
    return items.map((it, n) => ({ name: nameOf(it), ok: res[n]!.ok, ...(res[n]!.reason ? { reason: res[n]!.reason } : {}) }));
  };

  /** An action of the selection's menu or Focus pane: the existing handler once per row, one after another, then one summary line (rowMenu.ts BULK_ACTS). */
  const runBulkAct = async (key: string | undefined): Promise<void> => {
    if (!key || bulkRunning || multi.length < 2) return;
    const items = setItems();
    const offered = commonActions(items.map((i) => buildFocusFor(i, undefined, modeCache))).bulk.find((a) => a.key === key);
    if (!offered) {
      bulkNote = 'That action is no longer offered for all of them.';
      schedule();
      return;
    }
    const family = familyOf(key);
    if (family) return runLaunch(family, offered.label.replace(/ \(\d+\)$/, ''), items);
    if (key === 'copy-key') {
      await vscode.env.clipboard.writeText(items.map((i) => i.key).join(' '));
      bulkNote = bulkSummary(key, items.map((i) => ({ name: nameOf(i), ok: true })));
      schedule();
      return;
    }
    bulkRunning = true;
    bulkNote = undefined;
    const label = offered.label.replace(/ \(\d+\)$/, '');
    const keep = { selected, follow, tab };
    const runOne = async (it: QueueItem): Promise<{ ok: boolean; reason?: string }> => {
      const now = itemById(it.id);
      if (!now) return { ok: false, reason: 'no longer in the queue' };
      const a = menuActionsOf(buildFocusFor(now, undefined, modeCache)).find((x) => x.key === key);
      if (!a || a.disabled) return { ok: false, reason: 'no longer offered for it' };
      // The handlers act on the selected item: each row is it while its turn runs.
      selected = now.id;
      tab = undefined;
      message = undefined;
      try {
        if (a.id === 'start-click') {
          const r = await startClickAct(now, a.phase as StartPhase, false);
          return r?.status === 'error' ? { ok: false, reason: r.message } : r?.status === 'ignored' ? { ok: false, reason: r.reason } : { ok: true };
        }
        return saidOutcome(await hearOne(() => act(a.id, a.data)));
      } finally {
        // back to what the page shows, unless the person picked something else meanwhile
        if (selected === now.id) ({ selected, follow, tab } = keep);
        message = undefined;
        busy = undefined;
      }
    };
    // The rows that write to Jira wait their turn in the pacer, all shown
    // Queued at once; the others run one after another as before
    const out = PACED_BULK.has(key)
      ? await pacedBulk(items, runOne, label)
      : await runBulk(items, nameOf, runOne, (n, total) => {
          bulkBusy = `${label}: ${n + 1} of ${total}…`;
          schedule();
        });
    bulkRunning = false;
    bulkBusy = undefined;
    if (key === 'start-click:assign') rereadBoardWhenIdle(0);
    const line = bulkSummary(key, out);
    bulkNote = line;
    // The rows done may have left the queue (a cleared agent row): the line still reaches the person.
    if (keepVisible(multi, drawnOrder()).length < 2) void vscode.window.showInformationMessage(`J.O.B.S: ${line}`);
    schedule();
  };

  const viewState = (): CockpitViewState => {
    pruneSelection();
    const set = multi.length > 1 && !config && !whole && !po() ? setFocus() : undefined;
    let item = itemById(selected);
    if (!item && follow) {
      const f = follow;
      item = queue.items.find((i) => (i.kind === 'pr' || i.kind === 'agent') && i.ref.number === f.number && i.ref.repo !== undefined && sameRepo(i.ref.repo, f.repo));
      if (item) selected = item.id;
    }
    return {
      queue,
      filter,
      query,
      showIgnored,
      ...(selected ? { selected } : {}),
      ...(multi.length > 1 ? { picked: multi } : {}),
      ...(set ? { set } : {}),
      ...(item && !config && !set ? { focus: buildFocusFor(item, tab, modeCache) } : {}),
      config,
      ...(config ? { configInfo: configInfo() } : {}),
      // The bell counts ITEMS with something unread (a ticket's notifications are one), the number the tray's header says.
      top: { ...top, ...(top.mode ? { flow: { on: flow.shown(), ...flow.open() } } : {}), config, tray: trayOpen, unread: trayOf(entriesNow(), trayItems(), Date.now()).items, ...(bannerNow() ? { modelBanner: bannerNow()! } : {}) },
      prsRefresh: prsRefresh.state,
      ticketsRefresh: ticketsRefresh.state,
      ...(itsmFeed.snapshot || itsmRefresh.state.failed ? { itsmRefresh: itsmRefresh.state } : {}),
      ...((b) => (b ? { budget: b } : {}))(getBudgetHub()?.bar(vscode.workspace.getConfiguration('jobs.budget').get<string>('show') === 'money' ? 'money' : 'percent')),
      ...(staleLogins().length ? { staleLogins: staleLogins() } : {}),
      now: Date.now(),
      ...(errors.length ? { errors: [...errors] } : {}),
      prKeys: prKeys(),
      expanded: [...expanded],
      ...notifyState(),
    };
  };

  /** Flow mode's page, or undefined when it is not what the cockpit shows (another mode, Configuration, the notifications). */
  const flowPage = (s: CockpitViewState): string | undefined => {
    if (!flow.shown() || s.config || s.nview) return undefined;
    if (flowsPage.open) return flowsPage.html();
    const all = flow.all;
    return all && all === s.selected ? flowItemPage(renderFocusRegion(s), itemById(all)?.key ?? '') : renderFlow(flow.page()) + flowsPage.over();
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Redraws soon: many triggers (a refresh state, a ledger change, a click) arrive together and make one paint. */
  function schedule(opts: { resetScroll?: boolean } = {}): void {
    if (!panel) return;
    if (opts.resetScroll) resetNext = true;
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      draw();
    }, 60);
  }
  let resetNext = false;

  function draw(): void {
    if (!panel) return;
    try {
      rebuildQueue();
    } catch (err) {
      errors.splice(0, errors.length, `The queue could not be built: ${msg(err)}`);
    }
    const s = viewState();
    // S1: in PO mode the two columns are the PO surface's (the notifications view and the Configuration sheet stay the shared ones).
    const p = po();
    const poQueue = p && !s.nview ? p.queueHtml(unreadByKey(s.unread), (q) => renderItsmSection(itsmMatching(q), s.selected, s.unread)) : undefined;
    const poOwns = poFocusOwner(s.selected, queue.items) === 'po';
    const wide = !!p && !s.nview && !s.config && p.wide();
    // An ITSM record opened from a board is the shared focus; with the tracker column hidden it needs its own way back
    const poFocus = p && !s.nview && !s.config ? (poOwns ? p.focusHtml() : wide && s.selected ? itsmWithCrumb(renderFocusRegion(s), p.backLabel(), queue.items.find((i) => i.id === s.selected)?.key ?? '') : undefined) : undefined;
    const fl = flowPage(s);
    const next = { wide: wide || fl !== undefined, topLeft: renderTopLeft(s.top) + (s.top.flow?.on && !s.top.config ? renderFlowTabs(flowsPage.open) : ''), topRight: renderTopRight(s.top), banner: renderModelBanner(s.top), queue: poQueue ?? renderQueue(s), focus: asks.html() + flowsPage.asksHtml() + (fl ?? poFocus ?? (flow.offers() && !s.config && !s.nview && !s.set ? renderFlowOffer() : '') + renderFocusRegion(s)), config: s.config === true, tray: renderTrayHost(s), budget: renderBudgetBar(s.budget), nview: s.nview !== undefined };
    const patch: Record<string, unknown> = { type: 'view' };
    if (!last || next.topLeft !== last.topLeft) patch.topLeft = next.topLeft;
    if (!last || next.topRight !== last.topRight) patch.topRight = next.topRight;
    if (!last || next.banner !== last.banner) patch.banner = next.banner;
    if (!last || next.queue !== last.queue) patch.queue = next.queue;
    if (!last || next.focus !== last.focus) patch.focus = next.focus;
    if (!last || next.config !== last.config) patch.config = next.config;
    if (!last || next.tray !== last.tray) patch.tray = next.tray;
    if (!last || next.budget !== last.budget) patch.budget = next.budget;
    if (!last || next.nview !== last.nview) patch.nview = next.nview;
    if (!last || next.wide !== last.wide) patch.wide = next.wide;
    if (resetNext) {
      patch.resetScroll = true;
      resetNext = false;
    }
    last = next;
    if (Object.keys(patch).length > 1) void panel.webview.postMessage(patch);
  }

  // ---- the top bar --------------------------------------------------------------------------------------------------------------
  async function readTop(): Promise<void> {
    sampleChats();
    let control: ControlState = { kind: 'unavailable' };
    try {
      control = await sources.readControl();
    } catch {
      // stays unavailable
    }
    const m = await mode();
    modeCache = m;
    const down = sources.degraded()?.state().down ?? [];
    let ctx: TopBar['context'];
    let credits: string | undefined;
    let creditsNum: TopBar['creditsNum'];
    try {
      const ms = activeSession();
      if (ms) {
        const r = contextReadout(ms);
        ctx = { text: contextText(r), near: readoutTone(r, tunable('context.nearCapPct')) === 'decide', used: r.contextTokens, ...(r.capTokens ? { cap: r.capTokens } : {}) };
        credits = r.creditsAvailable ? `${r.creditsToday ?? 0}${r.creditsCapDay ? ` of ${r.creditsCapDay}` : ''} credits today` : undefined;
        if (r.creditsAvailable) creditsNum = { used: r.creditsToday ?? 0, ...(r.creditsCapDay ? { cap: r.creditsCapDay } : {}) };
      }
      if (!credits) {
        const c = creditsSummary();
        credits = describeCredits(c).replace(/^Credits: /, '').replace(/\..*$/, '');
        creditsNum = { used: c.usedToday, ...(c.capDay ? { cap: c.capDay } : {}) };
      }
    } catch {
      // the readout is a convenience
    }
    top = {
      ...(m ? { mode: m } : {}),
      sidecar: down.includes('sidecar') ? 'down' : control.kind === 'known' ? 'up' : 'unknown',
      ...(control.kind === 'known' ? { stopped: control.stopped, running: control.runningCount, ...(control.stopped && stopReason() ? { stoppedBy: stopReason()! } : {}) } : {}),
      autonomous: isAutonomous() && suspendedReason() === undefined,
      // The confirmed switches (autonomy/state.ts; all 0 while the kill switch is engaged), not the raw settings: an unconfirmed one is put back.
      ...(m === 'po'
        ? { autonomousCount: poAutonomousCount(control.kind === 'known' && control.stopped === true), autonomousTotal: PO_SWITCHES.length }
        : { autonomousCount: autonomyCount((k) => skipState()[k]) }),
      ...(credits ? { credits } : {}),
      ...(creditsNum ? { creditsNum } : {}),
      ...(ctx ? { context: ctx } : {}),
      unread: top.unread,
      version: EXTENSION_VERSION,
    };
    if (inFront()) stampActive();
    schedule();
  }

  // ---- the start control ------------------------------------------------------------------------------------------------------------
  const lifeOf = () => {
    const l = lifecycleNow();
    if (!l) throw new Error('The ticket lifecycle is not ready yet.');
    return l;
  };
  let loginName: string | undefined;
  const jiraTurn = jiraTurns();
  const start: StartControl = new StartControl({
    jira: {
      assign: (k, u, w) => jiraWrites(shared.jira).assign(k, u, w),
      unassign: (k, w) => jiraWrites(shared.jira).unassign(k, w),
      issueStatus: async (k) => readIssue(await shared.jira.issue(k, ['status'])).status,
      transitions: (k) => shared.jira.transitions(k),
      transition: (k, to, w) => jiraWrites(shared.jira).transition(k, to, w),
      assigneeOf: async (k) => assigneeNameOf(await shared.jira.issue(k, ['assignee'])),
    },
    // A takeover (the usual one, or of the whole ticket) also records that the ticket is the person's now (engaged.ts).
    takeover: { mark: (k, from, repos, branch) => (takeoverStore.mark(k, from, repos, branch), engaged.tookOver(k)), pending: (k) => takeoverStore.pending(k), done: (k) => takeoverStore.done(k) },
    // Start (N) starts many at once: their Jira steps go one at a time (a 429 waits and is tried again); the runs do not wait.
    life: { start: (k, runId) => jiraTurn(() => lifeOf().start(k, runId)) },
    me: async () => (loginName ??= (await shared.jira.myself()).name),
    // Click 2: the dev agent starts (the pipeline's own approvals still apply) and `Dev - KEY` opens beside the cockpit.
    startDev: async (key) => {
      // M-5: `Dev - KEY` opens beside the cockpit and the pipeline starts from INSIDE it (the dev pipeline tool); direct start is the fallback.
      await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'start', key }).then(undefined, (err: unknown) => trace(`[jobs-cockpit] the Dev chat for ${key} did not open: ${msg(err)}`));
    },
    toast: (text, undo) => {
      if (flowCarries) return; // Flow shows it on the ticket's line
      // Never modal: a toast with an Undo button, not awaited.
      void Promise.resolve(vscode.window.showInformationMessage(`J.O.B.S: ${text}`, ...(undo ? [undo.label] : []))).then((c) => {
        if (undo && c === undo.label) undo.run();
      });
    },
    trace,
    changed: () => {
      void readBoard().then(() => schedule(), () => schedule());
      schedule();
    },
  });

  setStartControl(start);

  // ---- the ITSM focus host (itsm/host.ts): consent cards, the one button (Assign to me, then Triage), the journal, "ITSM - <number>" -------------
  const itsmOpenPorts = {
    exec: (command: string, ...args: unknown[]) => Promise.resolve(vscode.commands.executeCommand(command, ...args)),
    commands: () => Promise.resolve(vscode.commands.getCommands(true)),
    clipboard: (text: string) => Promise.resolve(vscode.env.clipboard.writeText(text)),
    toast: (message: string) => void vscode.window.showWarningMessage(message),
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    trace,
  };
  const itsmHost: ItsmHost = new ItsmHost({
    client: () => vsCodeServiceNow(context, trace),
    liveGate: (req) => liveGateFor(req), // A lifecycle step J.O.B.S takes on its own is checked first
    snapshot: () => itsmFeed.snapshot,
    links: itsmLinks,
    activity: itsmActivity,
    // The chat switcher knows the chat by its title: a second Triage focuses it; the first one opens it (and its first J.O.B.S call records its session).
    focusChat: async (number) => {
      const sw = chatSwitcher();
      return sw ? (await sw.focus(itsmChatTitle(number), { focusOnly: true, target: 'chat-view' })).ok : false;
    },
    openChat: async (number, query) => {
      chatSwitcher()?.expect(itsmChatTitle(number));
      const out = await openItsmChat(itsmOpenPorts, { number, query });
      return out.ok ? { ok: true } : { ok: false, message: out.error ?? 'The chat could not be opened.' };
    },
    openUrl: (u) => openExternal(u),
    toast: (text, undo) => {
      void Promise.resolve(vscode.window.showInformationMessage(`J.O.B.S: ${text}`, ...(undo ? [undo.label] : []))).then((c) => {
        if (undo && c === undo.label) undo.run();
      });
    },
    say: (t) => say(t),
    // B4: the lifecycle's ports: Jira, the saved group > project mapping (asked once, saved), autonomy per step, the chat for "Other", the report's facts.
    lifecycle: {
      jira: () => (itsmCfg().get<boolean>('enabled') === false ? undefined : vsCodeJira(context, trace)),
      jiraLife: () => lifecycleNow(),
      mapping: () => mappingFromSetting(itsmCfg().get('mapping')),
      askProject: async (group) => {
        const a = await askPerson({ kind: 'input', title: `Which Jira project do the defects of ${group} go to?`, detail: 'The project key, like ABC. J.O.B.S asks once and saves it as the mapping for this group.', placeholder: 'ABC', pattern: '^[A-Za-z][A-Za-z0-9]{1,9}$', invalid: 'A Jira project key like ABC' });
        return a.ok ? a.value : undefined;
      },
      saveMapping: async (group, project) => {
        const now = mappingFromSetting(itsmCfg().get('mapping'));
        await itsmCfg().update('mapping', { ...now, [group]: { project, repos: now[group]?.repos ?? [] } }, vscode.ConfigurationTarget.Global);
      },
      defectIssueType: () => itsmCfg().get<string>('defectIssueType'),
      autonomous: (step) => (itsmCfg().get<string[]>('autonomous') ?? []).includes(step),
      sendToChat: async (number, text) => {
        // The chat of the ticket takes the text as its next message; a ticket with no chat yet gets one, with the context first.
        const sw = chatSwitcher();
        const focused = sw ? (await sw.focus(itsmChatTitle(number), { focusOnly: true, target: 'chat-view' })).ok : false;
        if (focused) {
          await Promise.resolve(vscode.commands.executeCommand('workbench.action.chat.open', { mode: ITSM_AGENT, query: text }));
          return { ok: true };
        }
        return itsmHost.triage({ number, table: itsmHost.recordOf(number)?.table ?? 'task', sysId: itsmHost.recordOf(number)?.sysId ?? '' }).then((o) => (o.ok ? { ok: true } : o));
      },
      facts: async (key) => {
        const rec = ledger.list().filter((r) => r.kind === 'run' && r.key?.toUpperCase() === key.toUpperCase()).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0))[0];
        const tests = (rec?.progress ?? []).filter((x) => ['validation', 'tests', 'checks'].includes(x.step)).flatMap((x) => x.phases.filter((ph) => ph.status === 'done').map((ph) => `${x.step[0]!.toUpperCase()}${x.step.slice(1)}: ${ph.label}${ph.repo ? ` (${ph.repo})` : ''} passed`));
        return tests.length ? { tests } : {};
      },
    },
    // PO mode is read-only on ITSM; a PO may Create story from an open ticket (a PO draft, nothing in Jira until dispatched).
    readOnly: () => modeCache === 'po',
    storyDraft: (number) => {
      const d = poTickets()?.service.byItsm(number);
      return d && d.status !== 'created' ? d.id : undefined;
    },
    story: async (req) => {
      const p = po();
      if (!p) return { ok: false, message: 'Create story is a PO-mode action. Switch to PO mode first.' };
      const out = 'jira' in req ? p.openStory(req.jira) : await p.storyFromItsm(req.seed);
      // the draft (or the story) is the PO surface's focus now, not the ITSM item's
      if (out.ok) {
        selected = undefined;
        schedule({ resetScroll: true });
      }
      return out;
    },
    refresh: () => void itsmRefresh.trigger('manual'),
    changed: () => schedule(),
    trace,
    now: Date.now,
  });
  // A draft made from an ITSM ticket that became a Jira story links the two (itsm/links.ts), so the ITSM item shows its Jira counterpart.
  const syncItsmStories = (): void => {
    const drafts = poTickets()?.store.all();
    if (drafts && syncStoryLinks(drafts, itsmLinks).length) schedule();
  };
  context.subscriptions.push({ dispose: onPoTicketChange(syncItsmStories) });
  syncItsmStories();
  setItsmLifecycleHooks({ milestone: (k, kind, pr) => itsmHost.lifecycle.milestone(k, kind, pr), merged: (k, pr) => itsmHost.lifecycle.onMerged(k, pr) });
  // The ITSM tools (J.O.B.S Dev's, 2.4.3) reach ServiceNow through this host: the same context by code and the same verified writes as the buttons.
  setItsmToolPorts({ read: (n) => itsmHost.readContext(n), write: (k, n, i) => itsmHost.writeConfirmed(k, n, i), triageResult: (n, r) => itsmHost.lifecycle.recordTriage(n, r), create: (r) => itsmHost.createRecord(r) });

  // the agent's decision of a choice (which repository): the cockpit's "Go with agent recommendation" and, with
  // jobs.autonomous.skip.decisions on, the approval port. The light model reads the ticket, the question and the evidence (up to 3 tries).
  const roleAsk = sidecarRoleAsk(sidecar, { storagePath, budget: () => vsCodeBudgetSettings.read() });
  const decideForCockpit = async (q: ChoiceQuestion): Promise<AgentDecision> => {
    const ticket = q.key && TICKET_KEY_RE.test(q.key) ? await shared.jira.issue(q.key, ['summary', 'description']).then((i) => readIssue(i), () => undefined) : undefined;
    return decideChoice(roleAsk, { ...q, ...(ticket ? { ticket: { title: ticket.summary, description: ticket.description } } : {}) }, { trace });
  };
  setChoiceDecider(decideForCockpit);
  context.subscriptions.push({ dispose: () => setChoiceDecider(undefined) });
  /** The pipeline question an item waits on: the oldest pending gate of its ticket. */
  const oldestGate = (k: string) => [...gateRegistry().pendingFor(k)].sort((a, b) => a.openedAt - b.openedAt)[0];
  /** The question the card SHOWS: a live-action card shows the oldest live gate, every other card the oldest pipeline gate. The buttons carry its ids; a click answers that gate only. */
  const shownGate = (k: string, rec: Pick<WorkRecord, 'gate' | 'stage'> | undefined) => {
    const wantLive = !!rec && gateStepOf(rec) === 'live';
    return [...gateRegistry().pendingFor(k)].sort((a, b) => a.openedAt - b.openedAt).find((g) => (g.step === 'live') === wantLive);
  };

  /** An agent's own question on an item with no ticket key (ad-hoc work, a pull request's agent): found by the record it was put on. */
  const askGateOf = (recordId: string) => [...gateRegistry().pending()].filter((g) => g.step === 'ask' && g.ask?.recordId === recordId).sort((a, b) => a.openedAt - b.openedAt)[0];

  /** B7b (13.6): Attach PR. The pull request is found by its IDs in the listing J.O.B.S already holds; a Jira link goes through the one write funnel, after a yes. */
  const attachPrAct = async (input: AttachPrInput): Promise<AttachPrResult> => {
    const rows = (prActions.listing?.groups ?? []).flatMap((g) => g.rows);
    return attachPr(input, {
      ledger,
      lookup: (repo, number) => {
        const r = rows.find((x) => x.repo === repo && x.number === number);
        return r ? { url: r.url, title: r.title, mine: r.mine, state: 'open' as const } : undefined;
      },
      jiraComment: (k, t) => jiraWrites(shared.jira).comment(k, t, { runId: `attach-${Date.now()}` }),
      consent: async (t) => askYes('Attach PR: write this in Jira?', t, 'Write it'),
      trace,
    });
  };

  // ---- actions ------------------------------------------------------------------------------------------------------------------------
  /** A move of Flow's keeper is being carried out: nothing takes the focus, nothing pops up (the person did not press anything). */
  let flowCarries = 0; // how many of Flow's moves are under way
  const say = (text: string | undefined): void => {
    message = text;
    heard(text);
    schedule();
  };
  /**
   */
  const createItsmTicket = async (jira?: string): Promise<void> => {
    if (modeCache === 'po') return say('Creating an ITSM ticket is a Dev-mode action: PO mode only reads ITSM. Switch to Dev mode first.');
    const kind = await askPick(
      'J.O.B.S: Create an ITSM ticket (1 of 5): what kind?',
      [
        { label: 'Incident', table: 'incident', description: 'something is broken or degraded' },
        { label: 'Problem', table: 'problem', description: 'the cause behind one or more incidents' },
        { label: 'Catalog task', table: 'sc_task', description: 'a piece of fulfilment work' },
      ].map((k) => ({ label: k.label, description: k.description, value: k })),
      { placeholder: 'Nothing is created until you confirm at the end.' },
    );
    if (!kind) return;
    const short = await askText('J.O.B.S: Create an ITSM ticket (2 of 5): short description', { prompt: 'The one line the ticket is listed by.', validate: (v) => (!v.trim() ? 'Needs a short description.' : v.trim().length > 160 ? 'Keep it to 160 characters; the rest goes in the description.' : undefined) });
    if (!short?.trim()) return;
    const description = await askText('J.O.B.S: Create an ITSM ticket (3 of 5): description', { prompt: 'Optional: what happens, since when, who is affected. Empty: the short description is used.' });
    if (description === undefined) return;
    const group = await askText('J.O.B.S: Create an ITSM ticket (4 of 5): assignment group', { prompt: 'Optional: the group name as ServiceNow shows it. Empty: the instance decides.' });
    if (group === undefined) return;
    const link = await askText('J.O.B.S: Create an ITSM ticket (5 of 5): Jira ticket', { prompt: 'Optional: the Jira key it belongs to; J.O.B.S links the two.', value: jira ?? '', validate: (v) => (!v.trim() || /^[A-Z][A-Z0-9_]+-\d+$/i.test(v.trim()) ? undefined : 'A Jira key like ABC-123, or empty.') });
    if (link === undefined) return;
    const summary = [`${kind.label}: ${short.trim()}`, description.trim() ? `Description: ${description.trim()}` : '', `Assignment group: ${group.trim() || 'the instance default'}`, link.trim() ? `Linked to ${link.trim().toUpperCase()}` : ''].filter(Boolean).join('\n');
    const yes = await askButtons(`Create this ${kind.label.toLowerCase()} in ServiceNow?`, ['Create'], { detail: `${summary}\n\nIt lands in the group's queue, marked as written by J.O.B.S. J.O.B.S cannot delete it.` });
    if (yes !== 'Create') return say('Nothing was created.');
    await withBusy('Creating the ticket in ServiceNow...', async () => {
      const out = await itsmHost.createRecord({ table: kind.table, shortDescription: short, ...(description.trim() ? { description } : {}), ...(group.trim() ? { group } : {}), ...(link.trim() ? { jira: link } : {}) });
      if (!out.ok) return out.message;
      if (out.url)
        void vscode.window.showInformationMessage(out.message.replace(` ${out.url}`, ''), 'Open in ServiceNow').then((pick) => {
          if (pick) void vscode.env.openExternal(vscode.Uri.parse(out.url));
        });
      return out.message.replace(` ${out.url}`, '');
    });
  };

  const withBusy = async (label: string, task: () => Promise<string | undefined>): Promise<void> => {
    busy = label;
    message = undefined;
    heard(undefined);
    schedule();
    try {
      const said = await task();
      if (said) heard((message = said));
    } catch (err) {
      heard((message = `Failed: ${msg(err)}`));
    }
    busy = undefined;
    schedule();
  };

  // One read per story at a time (a right-click, a selection and the click itself can all ask for the same one)
  const storyReads = new Map<string, Promise<void>>();
  const ensureStory = async (key: string, force = false): Promise<void> => {
    const rt = acceptanceRuntime();
    if (!rt) return;
    if (!force && stories.has(key)) return;
    if (!force && storyReads.has(key)) return storyReads.get(key);
    const read = (async (): Promise<void> => {
      try {
        stories.set(key, await rt.story(key));
      } catch (err) {
        trace(`[jobs-cockpit] the story of ${key} could not be built: ${msg(err)}`);
      }
      schedule();
    })();
    storyReads.set(key, read);
    try {
      await read;
    } finally {
      if (storyReads.get(key) === read) storyReads.delete(key);
    }
  };

  /** The pull requests the focus shows: the selected PR, or every PR of a selected group. */
  const shownPrs = (item: QueueItem | undefined): PrRow[] => {
    if (!item) return [];
    if (item.kind === 'prgroup') return groupPrs(item).map((c) => prRowOf(c)).filter((r): r is PrRow => r !== undefined);
    const one = prRowOf(item);
    return one ? [one] : [];
  };
  const readDiffs = async (rows: PrRow[], again = false): Promise<void> => {
    const todo = rows.filter((r) => (again || !diffFiles.has(`${r.repo}#${r.number}`)) && !diffReading.has(`${r.repo}#${r.number}`));
    if (todo.length === 0) return;
    for (const r of todo) diffReading.add(`${r.repo}#${r.number}`);
    schedule();
    await Promise.all(
      todo.map(async (r) => {
        const id = `${r.repo}#${r.number}`;
        try {
          diffFiles.set(id, parseDiffFiles(await shared.gh.prDiff(r.repo, r.number)));
        } catch (err) {
          trace(`[jobs-cockpit] the diff of ${id} could not be read: ${msg(err)}`);
        } finally {
          diffReading.delete(id);
        }
      }),
    );
    schedule();
  };
  /** After a refresh of the pull requests: the shown PRs' live status, and their files when the Diff tab is open. No busy notice: it is background. */
  const refreshShown = async (): Promise<void> => {
    const rows = shownPrs(itemById(selected));
    if (rows.length === 0) return;
    await Promise.all(rows.map(async (r) => prStatus.set(`${r.repo}#${r.number}`, await prActions.status(r.repo, r.number)))).catch(() => undefined);
    if (tab === 'diff') await readDiffs(rows, true);
    else for (const r of rows) diffFiles.delete(`${r.repo}#${r.number}`);
    schedule();
  };

  const loadFocusData = async (item: QueueItem): Promise<void> => {
    modeCache = await mode();
    const key = item.ref.key ?? ticketKeyOfPr(prRowOf(item)?.title ?? '', prRowOf(item)?.headRef ?? '');
    if (key) await ensureStory(key);
    const pr = prRowOf(item);
    if (pr) {
      const id = `${pr.repo}#${pr.number}`;
      if (!prStatus.has(id)) void prActions.status(pr.repo, pr.number).then((s) => (prStatus.set(id, s), schedule()), () => undefined);
    }
    schedule();
  };

  const select = async (id: string | undefined, opts: { fromPage?: boolean; keepNotifFocus?: boolean } = {}): Promise<void> => {
    config = false;
    // Caveat 5: a click on a ticket's PR group opens it (or closes it, when it was open and selected) and shows the group.
    if ((id?.startsWith(PR_GROUP_PREFIX) || (id?.startsWith('itsm:') && itemById(id)?.kind === 'prgroup')) && opts.fromPage) {
      if (expanded.has(id) && selected === id) expanded.delete(id);
      else expanded.add(id);
    }
    for (const k of [...held.keys()]) if (k !== id) (held.delete(k), mergeCtl.clear(k));
    follow = undefined;
    selected = id;
    multi = [];
    anchor = id;
    bulkNote = undefined;
    tab = undefined;
    busy = undefined;
    message = undefined;
    const item = itemById(id);
    if (!opts.keepNotifFocus) notifFocus = undefined;
    schedule({ resetScroll: true });
    if (!item) return;
    // Focusing an item reads its notifications (its row, its collapsed item, a PR inside it).
    const unreadHere = unreadIdsFor(item, entriesNow());
    if (unreadHere.length) notifyService()?.markRead(unreadHere);
    const pr = prRowOf(item);
    if (pr) prActions.markSeen(pr.repo, pr.number);
    // B2b: an ITSM ticket's description and journal are read for its focus; a bare one has no Jira ticket, no story to load and no chat to open on a click.
    if (item.itsm) void itsmHost.loadDetail(item.itsm.number);
    if (bareItsm(item)) return;
    void loadFocusData(item);
    // Click = focus + its chat: the item's own chat comes up in Copilot Chat; when none is recorded yet a plain click creates it, once (the
    // switcher's per-title lock and its pending-creation guard make a fast double click safe), and its Uri is remembered at its first turn.
    const chat = chatTargetOf(item);
    // Caveat 3: a click shows the item; its chat opens (and is created with its job) on a click only when autonomy allows it. Buttons always work.
    if (opts.fromPage && chat && opensOnClick(skipState().openOnClick, top.stopped)) void vscode.commands.executeCommand('jobs.openItemChat', chat).then(undefined, () => undefined);
  };

  /** Which chat an item has: a ticket its Dev (or PO) chat, a pull request its Review chat, ad-hoc work its own. */
  const chatTargetOf = (item: QueueItem, opts: { review?: boolean } = {}): ChatTarget | undefined => {
    const pr = prRowOf(item);
    return chatTargetPure(item, { mode: modeCache === 'po' ? 'po' : 'dev', ...(pr ? { pr: { title: pr.title, headRef: pr.headRef, mine: isMinePr(pr) } } : {}), ...(ownGroup(item) ? { ownTicket: true } : {}), ...(opts.review ? { review: true } : {}) });
  };

  const planDrafting = new Set<string>();
  const plans = new Map<string, string>();
  const addressing = new Map<string, { id: string; head: string; plan: string; withYou?: boolean }>();
  /** failing pipelines the agent is fixing in the Dev chat, by `repo#n`: the head it started from (its push ends the run). */
  const fixing = new Map<string, { id: string; head: string }>();
  const addressKey = (pr: PrRow): string => ticketKeyOfPr(pr.title, pr.headRef) ?? `PR-${pr.number}`;
  const addressOf = (pr: PrRow): { phase: 'drafting' | 'plan' | 'running'; plan?: string; chat: string; withYou?: boolean } | undefined => {
    const k = `${pr.repo}#${pr.number}`;
    const chat = `Dev - ${addressKey(pr)}`;
    if (planDrafting.has(k)) return { phase: 'drafting', chat };
    const run = addressing.get(k);
    // The job ended in the ledger (its commits reached the pull request): the card no longer says Addressing
    const rec = run ? ledger.list().find((r) => r.id === run.id) : undefined;
    if (run && (!rec || rec.status !== 'running' || rec.responded || rec.finished)) addressing.delete(k);
    else if (run) return { phase: 'running', plan: run.plan, chat, ...(run.withYou ? { withYou: true } : {}) };
    const plan = plans.get(k);
    return plan !== undefined ? { phase: 'plan', plan, chat } : undefined;
  };
  const draftAddressPlan = (item: QueueItem): void => {
    const pr = prRowOf(item);
    if (!pr) return;
    const k = `${pr.repo}#${pr.number}`;
    const name = shortPrRef(pr.repo, pr.number);
    if (planDrafting.has(k)) return say(`The plan for ${name} is being drafted already.`);
    const ref = parseRepoRef(pr.repo);
    if (!ref) return say(`${pr.repo} is not a repository J.O.B.S can read.`);
    planDrafting.add(k);
    plans.delete(k);
    follow = { repo: pr.repo, number: pr.number };
    const id = ledger.dispatch('address', { repo: pr.repo, number: pr.number }, pr.title);
    say(`Drafting the plan for the comments on ${name} in the background. Nothing is changed or posted.`);
    void (async () => {
      const api = shared.gh.api(await shared.gh.hostFor(pr.repo));
      const base = `repos/${ref.owner}/${ref.repo}/pulls/${pr.number}`;
      const [inline, reviews] = await Promise.all([api.get(`${base}/comments?per_page=100`), api.get(`${base}/reviews?per_page=100`)]);
      const me = prActions.listing?.me ?? '';
      const arr = (b: unknown): unknown[] => (Array.isArray(b) ? b : []);
      const threads = openThreads(arr(inline.body), me);
      const notes = reviewNotes(arr(reviews.body), me);
      if (!threads.length && !notes.length) return { ok: false, text: 'No review comment is waiting on you on this pull request.' };
      // The intent behind the change goes with the pull request, so a comment against the person's own decision is planned as a Reply with their reason
      const tk = ticketKeyOfPr(pr.title, pr.headRef);
      const ask = (code: boolean) => roleAsk.ask('address-plan', { PR_BLOCK: `${prBlock(pr)}${tk ? `\n\n${intentBlock(tk, readPersonDecisions(tk))}` : ''}`, COMMENTS_BLOCK: commentsBlock(threads, notes, code) });
      let answer = await ask(true);
      if (!answer.ok && answer.status === 'blocked') answer = await ask(false); // A line of the code looks like a secret: the comments go without it
      return answer.ok ? { ok: true, text: answer.text.trim() } : { ok: false, text: answer.message };
    })().then(
      (out) => {
        const trusted = out.ok && skipState().planning;
        if (out.ok && !trusted) plans.set(k, out.text);
        ledger.finishDispatch(id, out.ok ? (trusted ? 'The comments are read; the Dev chat checks each one against the code and decides.' : 'The plan is ready: edit it and approve it here; it then runs in the Dev chat.') : `No plan: ${out.text}`, out.ok);
        if (!out.ok) say(`No plan for ${name}: ${out.text}`);
        if (trusted) {
          const fk = ticketKeyOfPr(pr.title, pr.headRef);
          void (fk ? recordFollowUpPlan(new FileRunMemory(storagePath), fk, out.text).catch(() => undefined) : Promise.resolve())
            .then(() => sendAddress(item, out.text, true))
            .catch((err: unknown) => say(`The plan for ${name} could not be sent to its Dev chat: ${msg(err)}`));
        }
      },
      (err: unknown) => {
        ledger.finishDispatch(id, msg(err), false);
        say(`The plan for ${name} could not be drafted: ${msg(err)}`);
      },
    ).finally(() => {
      planDrafting.delete(k);
      schedule();
    });
    schedule();
  };
  /** Sends the comments job to the Dev chat: with the approved plan (the cockpit stays in front), or without one (the chat, with the person). */
  /** `first`: nobody approved this plan (Planning is trusted). It is where the chat starts: what it finds in the code decides. */
  const sendAddress = async (item: QueueItem, plan?: string, first = false): Promise<void> => {
    const pr = prRowOf(item);
    if (!pr) return;
    const k = `${pr.repo}#${pr.number}`;
    const key = addressKey(pr);
    const tk = ticketKeyOfPr(pr.title, pr.headRef);
    const goal = addressGoal({ repo: pr.repo, number: pr.number, title: pr.title, headRef: pr.headRef, ...(pr.url ? { url: pr.url } : {}) }, plan, tk ? intentBlock(tk, readPersonDecisions(tk)) : undefined, first);
    follow = { repo: pr.repo, number: pr.number };
    const withYou = plan === undefined;
    const drafted = plans.get(k);
    const id = ledger.dispatch('address', { repo: pr.repo, number: pr.number }, pr.title, { head: pr.headSha, branch: pr.headRef, ...(withYou ? { withYou: true } : {}) });
    addressing.set(k, { id, head: pr.headSha, plan: plan ?? drafted ?? '', ...(withYou ? { withYou: true } : {}) });
    // The plan the person approved is what this job's push is reviewed against (ahead of the ticket's earlier pipeline plan); taken over in the chat, none
    void new JobPlans(storagePath).set(key, withYou || first ? '' : (plan ?? '')).catch((err: unknown) => trace(`[jobs-cockpit] the approved plan of ${key} was not kept: ${msg(err)}`));
    plans.delete(k);
    ledger.noteLog(id, withYou ? `you took it over in Dev - ${key}: you and the agent address the comments there` : first ? `each comment is checked against the code in Dev - ${key}` : `the approved plan runs in Dev - ${key}`);
    const out = (await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'address', key, goal })) as { status?: string; message?: string } | undefined;
    if (out?.status === 'held') return say(out.message ?? `Dev - ${key} already has this job.`);
    if (out?.status === 'error') {
      const run = addressing.get(k);
      if (run) (ledger.finishDispatch(run.id, out.message ?? 'the chat did not take it', false), addressing.delete(k));
      return say(out.message ?? 'The Dev chat did not take the job.');
    }
    // The approved plan works in the chat; the person stays on the cockpit.
    if (plan !== undefined && !flowCarries) panel?.reveal();
    say(plan !== undefined ? `The plan runs in Dev - ${key}. Open the chat any time: the whole context is there.` : `You took it over: Dev - ${key} has the comments, and the agent works with you there. This pull request is Running until your next push reaches it.`);
    schedule();
  };

  /** "Dispatch agent" on my pull request whose pipelines failed: the Dev chat fixes them; the row is Running ("Fixing") until the push. */
  /**
   * "only bump to Needs you when it's finished or fails, after which development needs to restart on top of what's been already
   * done as a way to fix the issues". A ticket J.O.B.S's pipeline delivered goes back to Development with its code kept: the failing checks and
   * GitHub's report of why are the follow-up plan and Development's task; Self-Review, Validation, Tests,
   * Checks, Docs and Commit & Push run again and the fix is pushed to the same pull request. False when the ticket has no pipeline run here.
   */
  const restartForChecks = async (pr: PrRow, key: string): Promise<boolean> => {
    const k = key.toUpperCase();
    if (!ticketKeyOfPr(pr.title, pr.headRef)) return false;
    const name = shortPrRef(pr.repo, pr.number);
    const ref = parseRepoRef(pr.repo);
    // The decisions live in fixChecksRestart.ts (worktree of the PR's repo AND branch, replace the question only after the old run ended,
    // CI text fenced + secret-scanned + capped), tested without vscode; the ports below are the panel's.
    const git = new NodeCommandRunner();
    return restartForChecksFlow(
      {
        worktrees: async () => (await new SetupState(storagePath, k).readAll()).worktrees,
        branchOf: async (wt) => {
          const r = await git.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: wt });
          return r.code === 0 ? r.stdout.trim() : undefined;
        },
        running: () => pipelineRuns.running().includes(k),
        waitEnded: async () => {
          for (let n = 0; n < 80 && pipelineRuns.running().includes(k); n++) await new Promise((r) => setTimeout(r, 250));
          return !pipelineRuns.running().includes(k);
        },
        replaceGate: (why) => void gateRegistry().replace(k, why),
        checkRuns: async () => {
          if (!ref || !pr.headSha) return undefined;
          const api = shared.gh.api(await shared.gh.hostFor(pr.repo));
          const slug = `${ref.owner}/${ref.repo}`;
          // A run started by hand on the head commit is not the pull request's to fix
          return prCheckRunsBody((await api.get(`repos/${slug}/commits/${pr.headSha}/check-runs?per_page=100`)).body, await readSuitesNotForThePr((path) => api.get(path), slug, pr.headSha));
        },
        scan: async (text) => (await sidecar.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true,
        recordPlan: (plan) => recordFollowUpPlan(new FileRunMemory(storagePath), k, plan),
        start: (task) => {
          follow = { repo: pr.repo, number: pr.number };
          void vscode.commands.executeCommand('jobs.devAgent', { ticketKey: k, pipeline: true, rewind: 'development', task });
        },
        say,
        trace,
        note: (line) => ledger.noteLine(k, line),
        withBusy: async (label, work) => {
          follow = { repo: pr.repo, number: pr.number };
          await withBusy(label, work);
        },
      },
      { repo: pr.repo, number: pr.number, title: pr.title, headRef: pr.headRef, failingChecks: pr.failingChecks },
      key,
      name,
    );
  };

  const sendFixChecks = async (item: QueueItem): Promise<void> => {
    const pr = prRowOf(item);
    if (!pr) return;
    const k = `${pr.repo}#${pr.number}`;
    const name = shortPrRef(pr.repo, pr.number);
    if (fixing.has(k) || ledger.get(ledger.agentId('fix', { repo: pr.repo, number: pr.number }))?.status === 'running') return say(`The agent is fixing the pipelines of ${name} already, in Dev - ${addressKey(pr)}.`);
    const key = addressKey(pr);
    if (await restartForChecks(pr, key)) return;
    const goal = checksGoal({ repo: pr.repo, number: pr.number, title: pr.title, headRef: pr.headRef, ...(pr.url ? { url: pr.url } : {}) }, pr.failingChecks);
    follow = { repo: pr.repo, number: pr.number };
    const id = ledger.dispatch('fix', { repo: pr.repo, number: pr.number }, pr.title, { head: pr.headSha, branch: pr.headRef });
    fixing.set(k, { id, head: pr.headSha });
    ledger.noteLog(id, `the failing pipelines (${pr.failingChecks.join(', ') || 'see the checks'}) go to Dev - ${key}`);
    schedule();
    const out = (await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'checks', key, goal })) as { status?: string; message?: string } | undefined;
    if (out?.status === 'held') return say(out.message ?? `Dev - ${key} already has this job.`);
    if (out?.status === 'error') {
      ledger.finishDispatch(id, out.message ?? 'the chat did not take it', false);
      fixing.delete(k);
      schedule();
      return say(out.message ?? 'The Dev chat did not take the job.');
    }
    if (!flowCarries) panel?.reveal();
    say(`The agent fixes the pipelines of ${name} in Dev - ${key}. Its push ends the run; the new pipelines decide the row.`);
  };

  /**
   * GitHub merges
   * the base into my pull request's branch; conflicts send the Dev chat's agent to resolve them (`sendConflicts`). Its push ends the agent's row.
   */
  /**
   * F2b (S3, S5): the one check both buttons pass first. The card's click carries the pull request and its head commit; a click on a row that
   * changed since (another PR selected, the head moved) says so and does nothing. Only my own pull request, never a protected head branch.
   */
  const checkedPr = (item: QueueItem, data: string | undefined): PrRow | undefined => {
    const pr = prRowOf(item);
    if (!pr) return void say('This pull request is not in the listing yet. Refresh and try again.');
    const checked = checkUpdateClick(data, { repo: pr.repo, number: pr.number, headSha: pr.headSha, headRef: pr.headRef, mine: isMinePr(pr) });
    if (!checked.ok) return void say(checked.message);
    return pr;
  };

  /** True when GitHub merged the base in. */
  const updateWithMain = async (item: QueueItem, data: string | undefined): Promise<boolean | void> => {
    const pr = checkedPr(item, data);
    if (!pr) return;
    if (modeCache === 'po') return say('Updating a pull request with its base is a Dev-mode action. Switch to Dev mode first.');
    const name = shortPrRef(pr.repo, pr.number);
    follow = { repo: pr.repo, number: pr.number };
    const click = updateClickFromUi({ repo: pr.repo, number: pr.number, headSha: pr.headSha, headRef: pr.headRef, own: isMinePr(pr) }, Date.now());
    const out = await shared.gh.updateBranch(click);
    trace(`[jobs-cockpit] update ${pr.repo}#${pr.number} with its base: ${out.ok ? 'done' : out.conflicts ? `conflicts (GitHub said: ${out.reason})` : `failed (${out.reason})`}`);
    if (out.ok) {
      prStatus.delete(`${pr.repo}#${pr.number}`);
      say(`${name} is updated with its base: GitHub merged it in. Its pipelines run again on the result.`);
      rebuildQueue();
      void prsRefresh.trigger('manual');
      schedule();
      return true;
    }
    // 18.1: only GitHub's own answer that the base conflicts sends an agent (after one question). Any other failure is said here and dispatches nothing.
    if (out.conflicts) return sendConflicts(pr, 'GitHub could not update it by itself: the base conflicts with the branch.', flowCarries > 0);
    say(`${name} could not be updated with its base: ${out.reason}`);
  };

  const sendConflicts = async (pr: PrRow, why?: string, asked = false): Promise<void> => {
    if (modeCache === 'po') return say('Resolving merge conflicts is a Dev-mode action. Switch to Dev mode first.');
    const name = shortPrRef(pr.repo, pr.number);
    const key = addressKey(pr);
    if (ledger.get(ledger.agentId('merge', { repo: pr.repo, number: pr.number }))?.status === 'running') return say(`The agent is resolving the conflicts of ${name} already, in Dev - ${key}.`);
    // 18.1: asked ONCE, before anything is sent. The agent merges, runs the checks and pushes the merge to the branch (never forced): the question says so.
    // In Flow mode the answer was given once, with the mode: the agent resolves what it can, and a person approves the result in the pull request.
    const yes = asked || await askYes(conflictsQuestion(undefined), `${name}: an agent merges the base into the branch in its own worktree, resolves each conflict keeping both sides, runs the checks and pushes the merge to ${pr.headRef} (never forced).`, 'Send it to the agent', key);
    if (!yes) return say(`Nothing was sent. ${name} still conflicts with its base.`);
    const goal = `Pull request ${pr.repo}#${pr.number} (${pr.title}), branch ${pr.headRef}${pr.url ? `, ${pr.url}` : ''}.${why ? `
${why}` : ''}`;
    follow = { repo: pr.repo, number: pr.number };
    const id = ledger.dispatch('merge', { repo: pr.repo, number: pr.number }, pr.title, { head: pr.headSha });
    ledger.noteLog(id, `the merge conflicts with the base go to Dev - ${key}`);
    schedule();
    const out = (await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'conflicts', key, goal })) as { status?: string; message?: string } | undefined;
    if (out?.status === 'held') return say(out.message ?? `Dev - ${key} already has this job.`);
    if (out?.status === 'error') {
      ledger.finishDispatch(id, out.message ?? 'the chat did not take it', false);
      schedule();
      return say(out.message ?? 'The Dev chat did not take the job.');
    }
    if (!flowCarries) panel?.reveal();
    say(`${why ? `${why} ` : ''}The agent resolves the conflicts of ${name} in Dev - ${key}. Its push ends the run; the pipelines run again on the result.`);
  };

  /**
   *Review dispatches the review chat's agent (the in-depth review:
   * the checked-out code, the ticket, its criteria, every PR of the ticket) and brings the cockpit back to the front: the PR's card reads In
   * review with Open the review chat, and the verdict comes back here. The quick one-call draft is only the fallback when no chat can take the
   * job (`jobs.dispatchInChat` falls back to it by itself).
   */
  const reviewInBackground = async (item: QueueItem): Promise<void> => {
    const pr = prRowOf(item);
    if (!pr) return;
    follow = { repo: pr.repo, number: pr.number };
    await withBusy('Starting the in-depth review in the background. Nothing is asked or posted.', async () => (await reviewPr(item)).said);
  };
  /** The review of one pull request (its Review button; also each of Review (N)). */
  const reviewPr = async (item: QueueItem): Promise<{ ok: boolean; reason?: string; said?: string }> => {
    const pr = prRowOf(item);
    if (!pr) return { ok: false, reason: 'it is not in the listing yet' };
    const out = await prActions.dispatchReview(pr.repo, pr.number);
    const said = out.status === 'unified' ? `${out.message ?? 'The review runs in its chat.'} Open the chat from this card any time. Its verdict shows here.` : (out.message ?? 'The review is drafted: accept or edit its verdict here.');
    return ['unified', 'background', 'draft_ready', 'posted'].includes(out.status) ? { ok: true, said } : { ok: false, reason: out.message ?? out.status, said };
  };
  /** The pull requests of a ticket's group that still need a review (Review all / Review remaining; also each of Review (N)). */
  const groupReviewCands = (item: QueueItem): { repo: string; number: number; title: string; headRef: string; url?: string }[] =>
    groupWork(item)
      .toReview.map((c) => prRowOf(c))
      .filter((r): r is PrRow => r !== undefined)
      .map((r) => ({ repo: r.repo, number: r.number, title: r.title, headRef: r.headRef, ...(r.url ? { url: r.url } : {}) }));
  const reviewGroup = async (item: QueueItem): Promise<{ ok: boolean; reason?: string; said?: string }> => {
    const cands = groupReviewCands(item);
    if (!cands.length || !item.ref.key) return { ok: false, reason: 'None of these pull requests needs a review, or none is in the listing yet. Refresh and try again.' };
    return { ok: true, said: (await prActions.dispatchUnified(item.ref.key, cands)).message };
  };
  /** The Dev chat of a ticket runs (or goes on with) its pipeline: Resume the run, Resume a ticket of mine (also each of Start (N)). */
  const dispatchStart = async (key: string): Promise<{ ok: boolean; reason?: string }> => {
    try {
      const out = (await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'start', key })) as { status?: string; message?: string } | undefined;
      if (out?.status === 'held') return { ok: false, reason: out.message ?? `Dev - ${key} already has this job.` };
      return out?.status === 'error' ? { ok: false, reason: out.message ?? `The Dev chat for ${key} did not open` } : { ok: true };
    } catch (err) {
      return { ok: false, reason: `The Dev chat for ${key} did not open: ${msg(err)}` };
    }
  };
  /** the person's own ticket, partly in pull requests: the run checks out and pulls its branches in every repository first. */
  const resumeGroup = (key: string): { repos: string[]; run: Promise<{ ok: boolean; reason?: string }> } => {
    const repos = reposOfTicket(key.toUpperCase());
    takeoverStore.mark(key, board?.me ?? null, repos);
    return { repos, run: dispatchStart(key) };
  };

  /**
   * Stop on ONE row: the pipeline run of its ticket, or its in-depth review, and nothing else (control/itemStops.ts): the run's open questions
   * are closed, it asks and applies nothing more, its model calls are refused, and it ends Stopped (Resume runs it again). Stop all stays the kill switch.
   */
  const stopOne = (whole: QueueItem): string => {
    const item = effective(whole);
    const key = item.ref.key?.toUpperCase();
    const pr = prRowOf(item);
    const linked = pr ? ticketKeyOfPr(pr.title, pr.headRef)?.toUpperCase() : undefined;
    const reviewRec = ledger.list().find((r) => r.kind === 'agent' && r.agent === 'review' && r.status === 'running' && (r.id === item.id || (pr && r.repo === pr.repo && r.number === pr.number) || (!!r.key && (r.key.toUpperCase() === key || r.key.toUpperCase() === linked))));
    const reviewKey = reviewRec?.key ?? (linked && ledger.openReview(linked) ? linked : undefined) ?? (item.kind === 'prgroup' ? key : undefined);
    const why = 'Stopped by you';
    // F1 (B-02): Stop on a review-only row (a pull request, a PR group) stops the review and never the pipeline run of the same ticket
    const reviewRow = !!pr || item.kind === 'prgroup';
    const run = !reviewRow && !!key && pipelineRuns.running().includes(key);
    if (run) {
      // Its running commands end now too (devagent/pipeline/runStop.ts), not when the step reaches its next question
      stopRun(key!, why, gateRegistry());
    }
    const review = !!reviewKey && deepReviewHub()?.stop(reviewKey, why) === true;
    if (run || review) return `Stopping ${run ? `the run of ${key}` : `the review of ${reviewKey}`} at its next step. The other runs go on.`;
    const stale = key ? ledger.list().find((r) => r.kind === 'run' && r.key?.toUpperCase() === key && (r.status === 'running' || r.status === 'waiting') && r.gate !== 'stopped') : undefined;
    if (stale && key) {
      ledger.stopped(key, 'Stopped by you. Its run was no longer going in this window (a reload ends it). Resume runs it again from where it is.');
      return `${key} is marked stopped: its run was no longer going in this window.`;
    }
    return 'Nothing was stopped: nothing of this item is running in this window.';
  };

  /**
   * Open the review chat of a ticket J.O.B.S reviews (or reviewed) in depth in the background: the `Review - KEY` chat, made if needed,
   * with the handoff AND the review's state so far in its first message, so the person continues there. Its agent follows the same review
   * (jobsReviewDraft never starts a second one). Already loaded once: the chat is only shown. False when there is no such review.
   */
  const openDeepReviewChat = async (key: string): Promise<boolean> => {
    const hub = deepReviewHub();
    const st = hub?.state(key);
    if (!hub || !st) return false;
    if (st.chatLoaded) {
      const shown = (await vscode.commands.executeCommand('jobs.openItemChat', { role: 'review', key, focusOnly: true, beside: true })) as { ok?: boolean } | undefined;
      if (shown?.ok) return true;
    }
    const goal = unifiedGoal(st.prs.map((p) => ({ repo: p.repo, number: p.number, title: p.title ?? '', headRef: '' })));
    const out = (await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'review', key, goal, chat: true, show: true, state: chatText(st, undefined, 6_000) })) as { status?: string; message?: string } | undefined;
    if (out?.status === 'error' || out?.status === 'held') say(out.message ?? 'The review chat could not be opened.');
    if (out?.status !== 'error') hub.markChatLoaded(key);
    return true;
  };

  /** Caveat 1: post the drafted review (or re-check) with the person's verdict. A post clears its "Review ready" rows itself (`onPosted`). */
  /**
   */
  const postWithVerdict = async (item: QueueItem, verdict: 'approve' | 'request-changes', text?: string): Promise<void> => {
    const pr = prRowOf(item);
    if (!pr || !prActions.pendingPost(pr.repo, pr.number)) return say('There is no drafted review to post on this pull request. Draft one first.');
    follow = { repo: pr.repo, number: pr.number };
    const bare = text !== undefined && !text.trim();
    if (bare && verdict === 'request-changes') return say('Request Changes needs a comment: write what should change, then press it again.');
    await withBusy(verdict === 'approve' ? 'Posting the approval.' : 'Posting the request for changes.', async () => {
      if (text !== undefined && !bare) {
        const used = await prActions.useText(pr.repo, pr.number, text.slice(0, 60_000));
        if (used.status !== 'ok') return `Not posted: ${used.message ?? 'the edited text could not be used'}`;
      }
      // The card's own button is the consent: posted as clicked, not asked again.
      const out = await prActions.approveAndPost(pr.repo, pr.number, verdict, { by: 'person', onCard: true, ...(bare ? { bare: true } : {}) });
      const posted = out.status === 'posted' ? (out.verdict ?? verdict) : undefined;
      return posted ? (posted === 'approve' ? 'Posted: approved.' : 'Posted: changes requested.') : 'message' in out ? `Not posted: ${out.message}` : 'Not posted.';
    });
  };

  const dispatchPr = async (item: QueueItem, agent: 'review' | 'check'): Promise<void> => {
    const pr = prRowOf(item);
    if (!pr) return;
    if (agent === 'review') {
      // M-6: one task chat (`Review - KEY`) over all the ticket's PRs, one ledger row for the ticket; `Review - PR-n` when no key resolves.
      await withBusy('Starting the in-depth review in the background. Nothing is asked or posted.', async () => (await prActions.dispatchReview(pr.repo, pr.number)).message ?? 'The review runs in the background.');
      return;
    }
    const id = ledger.dispatch(agent, { repo: pr.repo, number: pr.number }, pr.title);
    await withBusy('Re-checking the earlier comments. Nothing is posted.', async () => {
      try {
        const out = await prActions.draftRecheck(pr.repo, pr.number);
        const ok = out.status === 'draft_ready';
        ledger.finishDispatch(id, ok ? 'The re-check is drafted. Nothing is posted until you approve.' : 'No draft was made: see the Activity tab.', ok);
        return ok ? 'The draft is ready. Nothing is posted until you approve.' : 'No draft was made: see the milestones.';
      } catch (err) {
        ledger.finishDispatch(id, msg(err), false);
        throw err;
      }
    });
  };

  // Refine runs in the ticket's own chat, in the background (PO: PO - KEY; Dev: the technical refinement in Dev - KEY).
  const refineIn = async (item: QueueItem, kind: 'refine' | 'tech-refine'): Promise<void> => {
    const key = item.ref.key;
    if (!key) return;
    const id = ledger.dispatch('refine', { key }, item.title);
    await withBusy(kind === 'tech-refine' ? 'Dispatching the technical refinement to its Dev chat. Nothing is written to Jira until you approve.' : 'Dispatching the refinement to its PO chat. Nothing is written to Jira until you approve.', async () => {
      try {
        const out = (await vscode.commands.executeCommand('jobs.dispatchInChat', { kind, key })) as { status?: string; message?: string } | undefined;
        const ok = out?.status !== 'error' && out?.status !== 'cancelled';
        ledger.finishDispatch(id, out?.message ?? 'The refinement is ready to read.', ok);
        return out?.message;
      } catch (err) {
        ledger.finishDispatch(id, msg(err), false);
        throw err;
      }
    });
    await ensureStory(key, true);
  };

  const runDoubleCheck = async (key: string, force: boolean): Promise<void> => {
    const rt = acceptanceRuntime();
    if (!rt) {
      say('The acceptance runtime is not ready yet. Open the Tickets page once and try again.');
      return;
    }
    dcRunning.add(key);
    message = undefined;
    schedule();
    try {
      const result = await rt.doubleCheck(key, force ? { force: true } : {});
      doubleChecks.set(key, result);
      stories.set(key, await rt.story(key, { doubleCheck: result }));
    } catch (err) {
      say(`The double-check could not run: ${msg(err)}. You can still start.`);
    }
    dcRunning.delete(key);
    schedule();
  };

  const openExternal = (url: string | undefined): void => {
    if (url && /^https?:\/\//.test(url)) void vscode.env.openExternal(vscode.Uri.parse(url));
  };

  const openDiff = async (item: QueueItem): Promise<void> => {
    const pr = prRowOf(item);
    if (!pr) return;
    // One change opens at a time
    if (diffOpening) return say('A change is already being opened. It opens in a moment.');
    const id = `${pr.repo}#${pr.number}`;
    diffOpening = { key: `${id}|*`, text: 'Reading the changed files' };
    await withBusy('Opening the changes', async () => {
      if (!diffFiles.has(id)) diffFiles.set(id, parseDiffFiles(await shared.gh.prDiff(pr.repo, pr.number)));
      const files = (diffFiles.get(id) ?? []).map((f) => f.path);
      diffLines.set(id, files.slice(0, 40));
      // Every file of the pull request in VS Code's changes editor, each one as before and after; the branch gets a worktree here first
      const target = changeTargetOf(id)!;
      const out = await openingChange(`${id}|*`, target, (stage) => openAllChanges(diffPorts, target, files, stage), true);
      return out.why ? `Opened from GitHub, read only: ${out.why}.` : undefined;
    }).finally(() => {
      diffOpening = undefined;
      schedule();
    });
  };

  // ---- Flow mode (flow/host.ts) ------------------------------------------------------------------------------------------
  /** The merge a person pressed (the focus card's button, or Flow's): the one place a MergeClick is made from the page's own head commit. */
  const mergeShown = async (it: QueueItem, row: PrRow, headSha: string): Promise<{ status: 'merged' | 'refused' | 'failed'; message: string }> => {
    const out = await mergeCtl.merge(mergeClickFromUi({ repo: row.repo, number: row.number, headSha }, Date.now()), row);
    if (out.status !== 'merged') return out;
    held.set(it.id, { item: it, row });
    const key = prTicketKey(row.title, row.headRef);
    worktreeCleanup.afterMerge(key);
    // The run's proof, offered once for the Jira ticket
    if (key) void testingHost()?.offerProof(key, shared.jira);
    void prsRefresh.trigger('manual');
    return out;
  };
  /**
   * One move of Flow's keeper, through the function behind the button a person would have pressed. Those functions say what came of it in words, so the
   * move went when the work it starts is really there (the run, the agent's record), and else the words are the reason.
   */
  /** The Jira move that waits on an item: its own row, or the pull request it is shown on. */
  const flowOrder = (it: QueueItem): string | undefined => it.lifecycleId ?? (it.kind === 'decision' && lifecycleNow()?.items().some((o) => o.id === it.id) ? it.id : undefined);
  const flowCarry = async (m: Move): Promise<Carried> => {
    rebuildQueue();
    const item = (m.itemId ? itemById(m.itemId) : undefined) ?? queue.items.find((i) => i.ref.key?.toUpperCase() === m.key);
    if (!item) return { ok: false, why: 'it left the queue' };
    const before = message;
    message = undefined;
    flowCarries++;
    try {
      if (m.do === 'start') {
        if (m.free) {
          const a = await startClickAct(item, 'assign', false);
          if (a?.status !== 'assigned') return { ok: false, why: a?.status === 'error' ? a.message : 'it could not be assigned to you' };
        }
        const phase = startView(item)?.phase;
        if (phase !== 'start' && phase !== 'continue') return { ok: false, why: 'the ticket is not one that can be started now' };
        const r = await startClickAct(item, phase, false);
        rereadBoardWhenIdle(0);
        return r?.status === 'started' ? { ok: true } : { ok: false, why: r?.status === 'error' ? r.message : 'it did not start' };
      }
      if (m.do === 'flow') {
        const no = await flowsDesk()?.runner.startOn(m.flow, m.given);
        return no ? { ok: false, why: no } : { ok: true };
      }
      if (m.do === 'refine') {
        await refineIn(item, 'tech-refine');
        const r = ledger.get(ledger.agentId('refine', { key: m.key }));
        return r?.status === 'running' || r?.refine?.outcome === 'posted' ? { ok: true } : { ok: false, why: r?.result ?? 'its chat did not take it' };
      }
      if (m.do === 'resume') {
        const r = await dispatchStart(m.key);
        return r.ok ? { ok: true } : { ok: false, why: r.reason ?? 'its chat did not take it' };
      }
      if (m.do === 'order') {
        const life = lifecycleNow();
        const id = flowOrder(item);
        if (!life || !id) return { ok: false, why: 'Jira is not connected' };
        const out = await life.carry(id, `flow-${Date.now()}`);
        rereadBoardWhenIdle(0);
        return out.status === 'error' || out.status === 'unknown' ? { ok: false, why: out.message } : { ok: true };
      }
      const pr = prRowOf(item);
      if (!pr) return { ok: false, why: 'its pull request is not in the list' };
      const at = { repo: pr.repo, number: pr.number };
      const agentRuns = (): boolean => (['address', 'fix', 'merge'] as const).some((a) => ledger.get(ledger.agentId(a, at))?.status === 'running') || pipelineRuns.running().includes(m.key);
      if (m.do === 'review') {
        const out = await prActions.dispatchReview(pr.repo, pr.number);
        return out.status === 'error' ? { ok: false, why: out.message ?? 'the review did not start' } : { ok: true };
      }
      if (m.do === 'fix') await sendFixChecks(item);
      else if (m.do === 'address') draftAddressPlan(item);
      else if (m.do === 'conflicts') await sendConflicts(pr, undefined, true);
      else {
        const out = await updateWithMain(item, `${pr.repo}#${pr.number}@${pr.headSha}`);
        if (out) return { ok: true };
      }
      return agentRuns() ? { ok: true } : { ok: false, why: message ?? 'no agent took it' };
    } finally {
      flowCarries--;
      message = before;
      schedule();
    }
  };
  // What a flow asks for is done by these same functions, and the queue says how it stands (flow/work.ts)
  const flowItem = (a: { ticket?: string; pr?: string }): QueueItem | undefined => {
    const all = queue.items.flatMap((it) => [it, ...(it.children ?? [])]);
    const pr = a.pr?.toLowerCase();
    return (pr ? all.find((it) => it.ref.repo && it.ref.number !== undefined && `${it.ref.repo}#${it.ref.number}`.toLowerCase() === pr) : undefined) ?? (pr ? undefined : (all.find((it) => it.kind === 'run' && it.ref.key?.toUpperCase() === a.ticket?.toUpperCase()) ?? all.find((it) => it.ref.key?.toUpperCase() === a.ticket?.toUpperCase())));
  };
  const flowShelf = new FlowShelf(storagePath);
  const flowTicket = (key: string): TicketInput | undefined => queueTickets.find((x) => x.key.toUpperCase() === key.toUpperCase());
  const flowWork = workPort({
    item: flowItem,
    free: (key) => flowTicket(key)?.assignee === null,
    carry: (m) => flowCarry(m),
    round: (m) => flow.began(m),
    seen: (kind, a) => {
      const [repo, number] = (a.pr ?? '').split('#');
      const r = kind === 'dev' ? ledger.list().find((x) => x.kind === 'run' && x.key?.toUpperCase() === a.ticket?.toUpperCase()) : ledger.get(ledger.agentId(kind, kind === 'refine' ? { key: a.ticket!.toUpperCase() } : { repo: repo!, number: Number(number) }));
      if (!r) return undefined;
      const failed = r.refine?.outcome === 'failed';
      return { status: failed ? 'failed' : r.status, startedAt: r.startedAt, updatedAt: r.updatedAt, ...(r.result ? { why: r.result } : {}) };
    },
    assign: async (subject, id) => {
      await flowShelf.worksOn(subject, id);
      flowWorking = await flowShelf.working();
    },
    mergedAt: (key) => flow.mergedAt(key),
    open: (key) => (flowFresh(prsRefresh) ? queue.items.flatMap((it) => [it, ...(it.children ?? [])]).some((it) => it.kind === 'pr' && (it.ref.key ?? ticketKeyOfPr(prRowOf(it)?.title ?? '', prRowOf(it)?.headRef ?? ''))?.toUpperCase() === key) : undefined),
    credits: (key) => creditsOfItem([key], [], key)?.credits,
    now: Date.now,
  });
  let flowWorking: Record<string, string> = {};
  ticketChanges = new TicketChanges(joinPath(storagePath, 'flows', 'seen', 'boards.json'), async (ev) => flowsDesk()?.runner.onEvent(ev));
  void flowShelf.working().then((w) => void (flowWorking = w));
  flowsWorkWith({
    work: flowWork,
    facts: (a) => {
      const q = flowQueue();
      const it = flowItem({ ...(typeof a['ticket'] === 'string' ? { ticket: a['ticket'] } : {}), ...(typeof a['pr'] === 'string' ? { pr: a['pr'] } : {}) });
      return q && it ? factsOf(it, q) : undefined;
    },
    place: (work, a) => (work === 'line.dev' && typeof a['ticket'] === 'string' && flow.working() && flow.room(a['ticket']) <= 0 ? `${flow.settings().atOnce} tickets are under way. This one begins when there is room.` : undefined),
  });
  // what the pages of Flow show of the queue, and who did it last; built once per look, since both pages ask for it several times
  const flowClock = new StepClock();
  let flowSeen: { at: number; world: World } | undefined;
  let flowNames: Pick<World['options'], 'agents' | 'models' | 'settings'> = { agents: [], models: [] };
  const readFlowNames = (): void => {
    const roster = buildPlanRoster();
    void Promise.all([roster.agents(), roster.models()]).then(([agents, models]) => (flowNames = { agents: [...agents], models: models.filter((m) => /\s/.test(m)), settings: inSettings(resolveSlots({ all: parseAllPicks(vscode.workspace.getConfiguration('jobs.agents').get('slots')), map: { version: 1, repos: {} }, agents, models })) }), (err: unknown) => trace(`[jobs-flows] the agents and models could not be read: ${msg(err)}`));
  };
  readFlowNames();
  const flowRowPorts: RowPorts = {
    sub: (key, repo) => {
      const t = flowTicket(key);
      return [t?.issuetype, t?.priority, (repo ?? '').split('/').pop()].filter((x): x is string => !!x);
    },
    since: (key, place) => flowClock.see(key, place, Date.now()),
    credits: (key) => creditsOfItem([key], [], key)?.credits,
  };
  const flowWorld = (): World | undefined => {
    if (flowSeen && Date.now() - flowSeen.at < 1000) return flowSeen.world;
    const i = flow.knows();
    if (!i) return undefined;
    flowSeen = { at: Date.now(), world: { things: thingsOf(i), rows: rowsOf(flow.view(), flowsPage.keptRuns, flowRowPorts), options: { ...flowNames, ...seenIn(i) } } };
    return flowSeen.world;
  };
  const flowStories = new Set<string>();
  const flowFresh = (r: RefreshController): boolean => !r.state.fromCache && r.state.lastUpdated !== undefined && Date.now() - r.state.lastUpdated < FLOW_FRESH_MS;
  // The flows page, one click inside Flow. Its questions stand above everything, in every mode: a flow that waits must be seen
  const flowsPage: FlowsPage = new FlowsPage({
    desk: flowsDesk,
    world: () => (flow.shown() ? flowWorld() : undefined),
    handed: (key, tags, id) => flow.handed(key, tags, id),
    chat: async (id) => void (await vscode.commands.executeCommand('jobs.flowInChat', id)),
    copy: async (t) => void (await vscode.env.clipboard.writeText(t)),
    saveAs: async (name, t) => {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri;
      const to = await vscode.window.showSaveDialog({ ...(root ? { defaultUri: vscode.Uri.joinPath(root, name) } : {}), filters: { 'J.O.B.S flow': ['json'] }, title: 'Save the flow' });
      if (!to) return undefined;
      await vscode.workspace.fs.writeFile(to, Buffer.from(t, 'utf8'));
      return to.fsPath;
    },
    choose: async () => {
      const from = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'J.O.B.S flow': ['json'] }, title: 'Bring in a flow' });
      return from?.[0] ? Buffer.from(await vscode.workspace.fs.readFile(from[0])).toString('utf8') : undefined;
    },
    openFile: async (file) => void (await vscode.window.showTextDocument(vscode.Uri.file(file))),
    changed: () => schedule(),
    now: Date.now,
  });
  // the chat of J.O.B.S Flow reads the flows and shows its proposals here
  setFlowAgentPort({
    flows: () => flowsPage.seen(),
    notYet: () => flowsDesk()?.notYet ?? new Set(),
    options: () => flowsPage.options(),
    shown: () => flow.shown(),
    propose: async (f, says, fresh) => {
      const no = await flowsPage.propose(f, says, fresh);
      if (no) return no;
      selected = undefined;
      config = whole = false;
      if (!panel) await vscode.commands.executeCommand('jobs.openCockpit');
      schedule({ resetScroll: true });
      return undefined;
    },
  });
  // other windows and the clock move the runs too: looked at while the page is open, and more seldom for a question while it is not
  let flowsRead = 0;
  const flowsLook = setInterval(() => {
    if (!panel || Date.now() - flowsRead < (flowsPage.open ? 4000 : 20_000)) return;
    flowsRead = Date.now();
    const before = flowsPage.open ? flowsPage.html() + flowsPage.asksHtml() : flowsPage.asksHtml();
    void flowsPage.refresh().then(() => (flowsPage.open ? flowsPage.html() + flowsPage.asksHtml() : flowsPage.asksHtml()) !== before && schedule(), (err: unknown) => trace(`[jobs-flows] the page could not read the flows: ${msg(err)}`));
  }, 2000);
  context.subscriptions.push({ dispose: () => clearInterval(flowsLook) });
  const flowQueue = (): Omit<FlowInput, 'memory' | 'now' | 'settings'> | undefined => {
    if (!board || !prActions.listing) return undefined;
    return {
      items: queue.items,
      tickets: queueTickets,
      ...(board.me ? { me: selfMatcher({ ...(prActions.listing.me ? { github: prActions.listing.me } : {}), jira: board.me, aliases: selfAliases }) } : {}),
      mine: (i) => ((r) => r !== undefined && isMinePr(r))(prRowOf(i)),
      order: flowOrder,
      // its checks first: a change that does not build goes back to its author by itself, and a security finding is for a person
      reviews: (i) => ((r) => r !== undefined && !r.draft && (r.ci === 'passing' || r.ci === 'none'))(prRowOf(i)),
      delivered: (key) => {
        const r = ledger.list().find((x) => x.kind === 'run' && x.key?.toUpperCase() === key);
        return r?.status === 'done' && (r.stage === 'PR' || r.stage === 'Commit & Push') ? r.updatedAt : undefined;
      },
      answering: (i) => ((r) => r && answerStep(r))(i.ref.repo && i.ref.number !== undefined ? ledger.get(ledger.agentId('address', { repo: i.ref.repo, number: i.ref.number })) : undefined),
      answered: (i) => {
        const pr = prRowOf(i);
        const r = pr && ledger.get(ledger.agentId('address', { repo: pr.repo, number: pr.number }));
        return !!r && r.status === 'done' && answeredOnly(r) && r.head === pr.headSha && !(Date.parse(pr.feedbackAt ?? '') > r.updatedAt);
      },
      refines: (i) => i.kind === 'ticket' && !ledger.refineOf(i.ref.key ?? '') && !flowTicket(i.ref.key ?? '')?.chat,
      flowOf: (key) => flowWorking[key.toUpperCase()],
      keyOf: (i) => i.ref.key ?? ((r) => (r ? ticketKeyOfPr(r.title, r.headRef) : undefined))(prRowOf(i)),
    };
  };
  const flow: FlowHost = new FlowHost({
    store: new FileFlowStore(storagePath),
    get: (name) => vscode.workspace.getConfiguration('jobs.flow').get(name),
    set: async (name, value) => void (await vscode.workspace.getConfiguration('jobs.flow').update(name, value, vscode.ConfigurationTarget.Global)),
    skips: skipState,
    stopped: () => top.stopped === true || suspendedReason() !== undefined,
    dev: () => modeCache !== 'po' && isDevMode(currentMode()),
    queue: () => flowQueue(),
    flows: async () => {
      const own = (await flowsDesk()?.runner.onTags()) ?? [];
      const basics = await flowShelf.basics();
      flowWorking = await flowShelf.working();
      const hand = ((await flowsDesk()?.runner.byHand()) ?? []).map((r) => ({ key: startOf(r).subject!, place: !startOf(r).subject!.includes('#') && develops(r.flow, flowsPage.find) }));
      return { hand, own: own.map((f) => ({ id: f.id, name: f.flow.name, flow: f.flow, links: f.links })), off: basics.filter((b) => !b.on).map((b) => b.id as BasicId), more: basics.filter((b) => added(b.flow).length > 0).map((b) => b.id as BasicId) };
    },
    fresh: () => flowFresh(prsRefresh) && flowFresh(ticketsRefresh),
    read: () => (void prsRefresh.trigger('timer'), void ticketsRefresh.trigger('timer')),
    rebuild: rebuildQueue,
    carry: flowCarry,
    book: (v) => ({
      flows: flowsPage.flows.map((f) => ({ id: f.id, name: f.flow?.name ?? f.draft?.name ?? f.id, on: f.on, ...(f.flow?.limits.atOnce ? { atOnce: f.flow.limits.atOnce } : {}) })),
      find: flowsPage.find, rows: rowsOf(v, flowsPage.keptRuns, flowRowPorts), now: Date.now(),
      slow: pace().waits().map((w) => ({ name: SERVICE_NAME[w.service], until: paceClock(w.until), waits: w.what.length })),
    }),
    quiet: (s) => pace().quiet(s),
    asked: () => asks.count + flowsPage.asks,
    card: (id, label) => {
      const it = itemById(id);
      const m = it ? buildFocusFor(it, undefined, modeCache) : undefined;
      return m?.decision ? renderDecision({ ...m, decision: { ...m.decision, label } }) : undefined;
    },
    load: (id) => {
      const it = itemById(id);
      if (it) void loadFocusData(it);
    },
    point: (id) => void (selected = id),
    criteria: (key) => {
      const s = stories.get(key);
      if (!s && !flowStories.has(key)) {
        flowStories.add(key); // asked once: a ticket that cannot be read is not asked for at every redraw
        void ensureStory(key);
      }
      const on = s ? marks.marksFor(key, s.criteria.rows) : [];
      return s?.criteria.rows.map((r, n) => ({ text: r.text, done: on[n] ? on[n]!.state === 'met' : r.done === true }));
    },
    did: (l) => {
      const it = itemById(l.itemId);
      return (it ? (buildFocusFor(it, 'activity', modeCache).tabs?.activity.rows ?? []) : []).map((r) => [r.t, r.text].filter(Boolean).join(' '));
    },
    leftOut: (key) => placesLeftOut(ledger.list().filter((r) => r.kind === 'run' && r.key?.toUpperCase() === key)),
    credits: (key) => creditsOfItem([key], [], key)?.credits,
    creditsToday: () => top.creditsNum?.used,
    mergeRow: (id) => {
      const it = itemById(id);
      const row = it ? prRowOf(it) : undefined;
      if (!it || !row) return undefined;
      const v = mergeCtl.view(withBehind(row), it.id);
      return { id: `${row.repo}#${row.number}`, sha: row.headSha, title: row.title, facts: it.reason, ...(v?.busy ? { busy: true } : {}), ...(v?.error ? { error: v.error } : {}) };
    },
    merge: async (id, sha) => {
      const it = itemById(id);
      const row = it ? prRowOf(it) : undefined;
      if (!it || !row) return { ok: false, message: 'it is not in the list any more' };
      const out = await mergeShown(it, row, sha);
      return { ok: out.status === 'merged', message: out.message };
    },
    decisions: (since) => (decisionLog()?.read() ?? []).filter((d) => Date.parse(d.at) >= since).reverse(),
    words: async (key, text) => {
      await vscode.commands.executeCommand('jobs.openItemChat', { role: 'dev', key });
      await vscode.commands.executeCommand('workbench.action.chat.open', { mode: DEV_AGENT, query: text, isPartialQuery: true });
    },
    trace,
    changed: () => schedule(),
  });
  setFlowLive(() => flow.shown());
  setFlowAtWork(() => flow.working());
  let flowWake: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push(
    flow.run(),
    // a run asked, ended or went on: no need to wait for the next beat
    ledger.onChange(() => {
      flowWake ??= setTimeout(() => ((flowWake = undefined), flow.woke()), FLOW_WAKE_MS);
    }),
    { dispose: () => clearTimeout(flowWake) },
    onSkipsChanged(() => (schedule(), flow.woke())),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('jobs.flow')) (schedule(), flow.woke());
    }),
  );
  /** The command box in Flow: a ticket key or a pull request number opens that one; the queue it filters elsewhere is not on screen. */
  const flowFind = (q: string): void => {
    const w = q.trim().toUpperCase().replace(/^#/, '');
    const hit = w ? queue.items.find((i) => i.ref.key?.toUpperCase() === w || String(i.ref.number ?? '') === w || i.key.toUpperCase() === w) : undefined;
    if (hit) void flow.act('flow-all', hit.id);
  };

  const act = async (actId: string, data: string | undefined, text?: string): Promise<void> => {
    if (await flowsPage.act(actId, data)) return;
    if (actId.startsWith('flow-') && (await flow.act(actId, data))) return;
    const picked = itemById(selected);
    const item = picked ? effective(picked) : picked;
    const key = item?.ref.key;
    // The ticket whose questions the card shows (a pull request's row: the ticket its title or branch names), for the gate answers
    const prOfItem = item ? prRowOf(item) : undefined;
    const gateKey = key ?? (prOfItem ? ticketKeyOfPr(prOfItem.title, prOfItem.headRef) : undefined);
    // B2b: the ITSM actions (comment, work note, state, resolve, assign: each a consent card first), ServiceNow, and a bare ITSM ticket's chat.
    if (ITSM_ACTS.has(actId) && picked?.itsm) {
      await itsmHost.act(actId, data, text, picked);
      return;
    }
    if (actId === 'chat-open' && picked && bareItsm(picked)) {
      await itsmHost.openChat(picked);
      return;
    }
    switch (actId) {
      // B2b: answered above by the ITSM host (itsm/host.ts, `ITSM_ACTS`); listed here so the switch names every act the focus emits.
      case 'open-itsm':
      case 'itsm-route':
      case 'itsm-comment':
      case 'itsm-worknote':
      case 'itsm-state':
      case 'itsm-resolve':
      case 'itsm-assign':
      case 'itsm-letgo':
      case 'itsm-confirm':
      case 'itsm-cancel':
      case 'itsm-dismiss':
      case 'itsm-create-story':
        return;
      case 'adhoc-rename-edit':
        return; // the page script turns the title into a box; nothing reaches the host until Enter ('adhoc-rename')
      case 'adhoc-rename': {
        // a click on ad-hoc work's title renamed it in place; the row, its chat link, its name and the chat itself follow.
        if (!item || item.kind !== 'adhoc' || text === undefined) return;
        const names = adhocNames(context);
        const sw = chatSwitcher();
        const out = await renameAdhoc(
          {
            record: (id) => {
              const r = ledger.get(id);
              return r && r.kind === 'adhoc' ? { ...(r.chat ? { chat: r.chat } : {}), open: !r.key && r.status !== 'done' && r.status !== 'failed' } : undefined;
            },
            renameRecord: (id, name) => ledger.renameAdhoc(id, name),
            renameNames: (from, to) => names.rename(from, to),
            chatOf: (title) => sw?.uriOf(title),
            relink: (from, to) => sw?.rename(from, to) ?? false,
            isReserved: isOpenedTitle,
            // No `agentSession.rename`: VS Code asked to confirm the title typed here a second time. The name typed here is final.
          },
          item.id,
          text,
        );
        trace(`[jobs-cockpit] ad-hoc rename: ${out.ok ? `renamed (chat: ${out.chat})` : 'refused'}`);
        say(out.message);
        schedule();
        return;
      }
      case 'tab':
        if (data) {
          tab = data as TabId;
          if (tab === 'diff') void readDiffs(shownPrs(item));
          schedule();
        }
        return;
      case 'gate-file': {
        // A file of the question's change, in the diff editor (the run's worktree holds it)
        const rec = gateKey ? ledger.list().find((r) => r.kind === 'run' && r.key?.toUpperCase() === gateKey.toUpperCase()) : undefined;
        const m = /^(.+?): (.+)$/.exec(data ?? '');
        const wts = rec?.worktrees ?? [];
        const wt = m ? wts.find((w) => w.repo === m[1] || w.path.includes(m[1]!.split('/').pop()!)) : wts[0];
        const file = wt && m && wts.length > 1 ? m[2]! : data ?? '';
        if (!wt) return say('The run\'s worktree is not known, so its change cannot be opened here. Open the chat to see it.');
        if (diffOpening) return say('A change is already being opened. It opens in a moment.');
        await openWorktreeChange(diffPorts, wt.path, file).catch((err: unknown) => say(`The change of ${file} could not be opened: ${msg(err)}`));
        return;
      }
      case 'diff-file': {
        const [pr, ...rest] = (data ?? '').split('|');
        const path = rest.join('|');
        // A file of a run's worktree change (no pull request yet): the diff editor on the worktree itself
        const wtRepo = /^wt:(.+)#worktree$/.exec(pr ?? '')?.[1];
        if (wtRepo !== undefined) {
          const wt = [...worktreeDiffs.values()].flatMap((d) => d.repos).find((r) => r.repo === wtRepo && r.files.some((x) => x.path === path));
          if (!wt) return say('That file\'s changes are not read yet. Open the Diff tab again.');
          if (diffOpening) return say('A change is already being opened. It opens in a moment.');
          await openWorktreeChange(diffPorts, wt.path, path).catch((err: unknown) => say(`The change of ${path} could not be opened: ${msg(err)}`));
          return;
        }
        const f = (diffFiles.get(pr ?? '') ?? []).find((x) => x.path === path);
        if (!f) return say('That file\'s changes are not read yet. Open the Diff tab again.');
        // VS Code's diff editor, the real file on the right
        const target = changeTargetOf(pr ?? '');
        if (target) {
          // A branch with no worktree here is fetched and gets one first (it takes a while: the row and a line say what it is doing)
          if (diffOpening) return say('A change is already being opened. It opens in a moment.');
          const out = await openingChange(data ?? '', target, (stage) => openFileChange(diffPorts, target, f.path, stage)).catch((err: unknown) => (say(`The change of ${f.path} could not be opened: ${msg(err)}`), undefined));
          if (out?.why) say(`${f.path} opened from GitHub, read only: ${out.why}.`);
          return;
        }
        const doc = await vscode.workspace.openTextDocument({ content: f.patch, language: 'diff' });
        await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside, preserveFocus: false });
        return;
      }
      case 'group-open-urls': {
        if (!item) return;
        for (const r of shownPrs(item)) openExternal(r.url);
        return;
      }
      case 'pstep':
        if (data && item) {
          progressStep.set(item.id, data);
          tab = 'progress';
          schedule();
        }
        return;
      case 'tab-tests':
      case 'tab-pr':
      case 'tab-diff':
        tab = actId === 'tab-tests' ? 'tests' : actId === 'tab-diff' ? 'diff' : 'pr';
        schedule();
        return;
      case 'mode': {
        // The switch shows at once (the page redraws in the mode clicked); the top bar is read again once the sidecar has switched, and a
        // refusal puts the old mode back there. It used to read the mode before the switch had run, so the page kept the old one until the next poll.
        // Flow is Dev's work with nobody pressing Start: J.O.B.S itself stays in dev mode under it
        if (last) last.topLeft = ''; // the page lit the button it was pressed on: it is told the truth again, whatever comes of it
        if (data === 'flow') {
          if (modeCache === 'po') await vscode.commands.executeCommand('jobs.toggleMode', 'dev');
          modeCache = 'dev';
          selected = undefined;
          config = whole = false;
          if (!(await flow.enter())) say(`Flow opens when every Autonomous switch is on. Off now: ${flow.open().missing.join(', ') || 'none, but development is off in this mode'}.`);
          schedule({ resetScroll: true });
          return;
        }
        if (flow.shown()) {
          await flow.leave();
          schedule({ resetScroll: true });
          if (data === 'dev') return;
        }
        const want = data === 'po' || data === 'dev' ? data : modeCache === 'po' ? 'dev' : 'po';
        if (want !== modeCache) {
          modeCache = want;
          top = { ...top, mode: want };
          schedule({ resetScroll: true });
        }
        await vscode.commands.executeCommand('jobs.toggleMode', want);
        await readTop();
        schedule();
        return;
      }
      case 'autonomous':
        if (openPoAutonomy()) return; // PO mode: the chip opens the PO autonomy page
        await vscode.commands.executeCommand('jobs.openAgents', { section: 'autonomy' });
        void readTop();
        return;
      case 'stop':
        setStopReason(undefined); // the person's own Stop all: no reason to show but theirs
        await vscode.commands.executeCommand('jobs.stopAll');
        void readTop();
        return;
      case 'resume':
        setStopReason(undefined);
        await vscode.commands.executeCommand('jobs.resume');
        void readTop();
        return;
      case 'bell':
        trayOpen = !trayOpen;
        schedule();
        return;
      case 'model-banner-dismiss':
        if (claude) await context.globalState.update(BANNER_KEY, claude.signature);
        schedule();
        return;
      case 'config':
        config = !config;
        schedule({ resetScroll: true });
        return;
      case 'back':
        config = false;
        schedule();
        return;
      case 'cfg': {
        const target: Record<string, string> = { settings: 'jobs.openSettings', setup: 'jobs.openWizard', 'configure-chat': 'jobs.configureInChat', agents: 'jobs.openAgents', mechanism: 'jobs.openMechanism', expose: 'jobs.exposeMechanism', about: 'jobs.about' };
        // Commands (what Home listed) is the command palette, filtered to J.O.B.S.
        if (data === 'po-autonomy') {
          config = false;
          po()?.openAutonomy();
          schedule({ resetScroll: true });
        } else if (data === 'commands') await vscode.commands.executeCommand('workbench.action.quickOpen', '>J.O.B.S: ');
        else if (data && target[data]) await vscode.commands.executeCommand(target[data]!);
        return;
      }
      case 'refresh':
        branchScanAt = 0;
        // The press also reads the budget, then asks for any sign-in that turned out to be gone.
        void Promise.allSettled([prsRefresh.trigger('manual'), ticketsRefresh.trigger('manual'), itsmRefresh.trigger('manual'), budgetRefresh.trigger('manual')]).then(() => promptStaleLogins());
        return;
      case 'signin':
        if (data === 'itsm' || data === 'budget') await signInTo(data);
        return;
      case 'copy-key':
        // The right-click menu's Copy key (the key is the entry's data)
        if (data) {
          await vscode.env.clipboard.writeText(data);
          vscode.window.setStatusBarMessage(`J.O.B.S: copied ${data}`, 3000);
        }
        return;
      case 'toggle-ignored':
        showIgnored = !showIgnored;
        schedule();
        return;
      case 'filter-tab':
        if (data === 'all' || data === 'tickets' || data === 'prs' || data === 'backlog') {
          filter = data;
          schedule();
        }
        return;
      default:
        break;
    }
    if (!item) return;
    switch (actId) {
      case 'double-check':
      case 'double-check-again':
        if (key) await runDoubleCheck(key, actId === 'double-check-again');
        return;
      case 'start-anyway': {
        // The double-check never blocks: this is the same control, whichever step it is on (Assign to me first, or Start).
        const v = startView(item);
        if (key && v && CLICKABLE.has(v.phase)) void start.click(key, v.phase).then((out) => (out.status === 'error' ? say(out.message) : schedule()));
        return;
      }
      case 'post-questions': {
        // The questions on screen are the ones posted (re-reading the story could miss the cached check and post nothing), with the work shown while it runs
        const rt = acceptanceRuntime();
        if (key && rt) await withBusy(`Posting the open questions on ${key}. J.O.B.S asks you first.`, async () => (await rt.postQuestions(key, doubleChecks.get(key)?.questionsComment)).message);
        else if (key) say('The acceptance runtime is not ready yet. Open the Tickets page once and try again.');
        return;
      }
      case 'propose-criteria':
        if (key) await withBusy('Asking the summary model to propose acceptance criteria. Nothing is written to Jira.', async () => (await ensureStoryDeduce(key), undefined));
        return;
      case 'confirm-criteria':
        if (key) {
          const out = await vscode.commands.executeCommand<{ status?: string; count?: number } | undefined>('jobs.ticket.confirmCriteria', { key });
          if (out?.status === 'confirmed') await ensureStory(key, true);
          schedule();
        }
        return;
      case 'refine-po':
        await refineIn(item, 'refine');
        return;
      case 'refine-dev':
        await refineIn(item, 'tech-refine');
        return;
      case 'mark-refined': {
        const k = item.ref.key?.toUpperCase();
        if (!k) return;
        const prior = backlogStore.get(k);
        try {
          backlogStore.put(markRefined(prior, k, Date.now()));
        } catch (err) {
          return say(`${k} could not be marked refined: ${msg(err)}`);
        }
        // The board is read once the person stops clicking (one Jira read for a run of clicks, never one each: that hit Jira's rate limit)
        rereadBoardWhenIdle();
        say(`${k} is marked refined: it left Needs you. Nothing was written to Jira.`);
        void Promise.resolve(vscode.window.showInformationMessage(`J.O.B.S: ${k} marked refined.`, 'Undo')).then((c) => {
          if (c !== 'Undo') return;
          if (prior) backlogStore.put(prior);
          else backlogStore.remove(k);
          rereadBoardWhenIdle();
        });
        return;
      }
      case 'mark-refined-all': {
        // Every ticket that needs refinement now, in one go: one yes, local marks only, one board read at the end
        const keys = [...new Set(drawnItems().filter((x) => x.stateId === 'needs-refinement' && x.ref.key).map((x) => x.ref.key!.toUpperCase()))];
        if (keys.length === 0) return say('No ticket needs refinement now.');
        const shown = `${keys.slice(0, 15).join(', ')}${keys.length > 15 ? `, and ${keys.length - 15} more` : ''}`;
        const ok = await askYes(`Mark ${keys.length} tickets as refined?`, `${shown}\n\nThey leave Needs you. Nothing is written to Jira; Undo in the next message puts them all back.`, 'Mark all as refined');
        if (!ok) return say('Nothing was marked.');
        const priors = new Map(keys.map((k) => [k, backlogStore.get(k)] as const));
        const now = Date.now();
        const failed: string[] = [];
        for (const k of keys) {
          try {
            backlogStore.put(markRefined(priors.get(k), k, now));
          } catch (err) {
            failed.push(`${k} (${msg(err)})`);
          }
        }
        rereadBoardWhenIdle(0);
        const done = keys.length - failed.length;
        say(`${done} ticket${done === 1 ? ' is' : 's are'} marked refined: they left Needs you. Nothing was written to Jira.${failed.length ? ` Not marked: ${failed.join('; ')}.` : ''}`);
        void Promise.resolve(vscode.window.showInformationMessage(`J.O.B.S: ${done} tickets marked refined.`, 'Undo')).then((c) => {
          if (c !== 'Undo') return;
          for (const [k, prior] of priors) {
            if (prior) backlogStore.put(prior);
            else backlogStore.remove(k);
          }
          rereadBoardWhenIdle(0);
        });
        return;
      }
      case 'resolve':
        if (key) await vscode.commands.executeCommand('jobs.backlog.resolve', { key });
        return;
      case 'dc-chat':
        if (key) await vscode.commands.executeCommand('jobs.openItemChat', { role: 'po', key, beside: true });
        return;
      case 'chat-open': {
        const t = chatTargetOf(item);
        if (!t) return;
        if (t.role === 'review' && t.key && (await openDeepReviewChat(t.key))) return;
        const mineRows = t.role === 'dev' ? (item.kind === 'prgroup' ? shownPrs(item).filter((r) => isMinePr(r)) : [prRowOf(item)].filter((r): r is PrRow => !!r && isMinePr(r))) : [];
        if (t.key && mineRows.length) {
          const open = (await vscode.commands.executeCommand('jobs.openItemChat', { role: 'dev', key: t.key, focusOnly: true, beside: true })) as { ok?: boolean } | undefined;
          if (open?.ok) return;
          const goal = mineRows.map((r) => `${r.repo.split('/').slice(-2).join('/')}#${r.number}`).join(' ');
          // One record per pull request, like `address`: its pushes and replies match it, and it ends when a new head reaches the PR.
          const touchIds = mineRows.map((r) => ledger.dispatch('touchup', { repo: r.repo, number: r.number }, r.title, { head: r.headSha, branch: r.headRef }));
          // A call that throws (not only one that answers `error`) ends the records as failed, so none stays "Touching up" for good.
          let sent: { status?: string; message?: string } | undefined;
          try {
            sent = (await vscode.commands.executeCommand('jobs.dispatchInChat', { kind: 'touchup', key: t.key, goal, show: true })) as { status?: string; message?: string } | undefined;
          } catch (err) {
            sent = { status: 'error', message: msg(err) };
          }
          if (sent?.status === 'error') for (const id of touchIds) ledger.finishDispatch(id, sent.message ?? 'the chat did not take it', false);
          if ((sent?.status === 'error' || sent?.status === 'held') && sent.message) say(sent.message);
          return;
        }
        const out = (await vscode.commands.executeCommand('jobs.openItemChat', { ...t, beside: true })) as { ok?: boolean; message?: string } | undefined;
        if (out && out.ok === false && out.message) say(out.message);
        return;
      }
      case 'agent-open': {
        // "Open the review" opens the review's chat (the one the background review ran in), never the ticket's Dev chat
        const k = item.ref.key?.toUpperCase();
        const review = item.agent === 'review' || (k !== undefined && ledger.list().some((r) => r.kind === 'agent' && r.agent === 'review' && r.key?.toUpperCase() === k));
        const t = chatTargetOf(item, { review });
        if (t) await vscode.commands.executeCommand('jobs.openItemChat', { ...t, beside: true });
        return;
      }
      case 'crit-toggle': {
        const sk = key && stories.get(key) ? key : (() => {
          const pr = prRowOf(item);
          return pr ? ticketKeyOfPr(pr.title, pr.headRef) : undefined;
        })();
        const s = sk ? stories.get(sk) : undefined;
        const idx = Number(data);
        if (sk && s && Number.isInteger(idx)) marks.toggle(sk, s.criteria.rows, idx);
        return;
      }
      case 'agent-done': {
        // The row's id is the PR (`repo#n`) or the ticket key, never the ledger's `agent:...` id: clear the records the row stands for.
        ledger.respondMatching(item.ref);
        const pr = prRowOf(item);
        if (pr) (addressing.delete(`${pr.repo}#${pr.number}`), fixing.delete(`${pr.repo}#${pr.number}`), plans.delete(`${pr.repo}#${pr.number}`));
        schedule();
        return;
      }
      case 'flag-ticket': {
        // Jira's flag (an impediment), set or taken off after the person's yes, through the write funnel
        if (!key) return;
        const on = data !== 'off';
        const yes = await askYes(on ? `Flag ${key} in Jira?` : `Take the flag off ${key} in Jira?`, on ? 'The Flagged field is set to Impediment: the ticket shows flagged on every board.' : 'The Flagged field is cleared.', on ? 'Flag it' : 'Remove the flag', key);
        if (!yes) return;
        await withBusy(on ? `Flagging ${key}.` : `Taking the flag off ${key}.`, async () => {
          const r = await setFlag(shared.jira, key, on, { runId: `flag-${Date.now().toString(36)}` });
          if (!r.ok) return r.message;
          void ticketsRefresh.trigger('manual');
          return on ? `${key} is flagged in Jira.` : `${key} is no longer flagged in Jira.`;
        });
        return;
      }
      case 'open-jira': {
        const url = (key && board?.urls.get(key)) || stories.get(key ?? '')?.url;
        if (url) openExternal(url);
        else say('Jira did not give a link for this ticket.');
        return;
      }
      case 'docs-full-run':
        await vscode.commands.executeCommand('jobs.fullDocs.run', data ? { repo: data } : {});
        return;
      case 'docs-settings':
        await vscode.commands.executeCommand('jobs.fullDocs.settings', data ? { repo: data } : {});
        return;
      case 'linked-prs': {
        const pr = (prActions.listing?.groups ?? []).flatMap((g) => g.rows).find((r) => ticketKeyOfPr(r.title, r.headRef) === key);
        if (pr) await select(`${pr.repo}#${pr.number}`);
        return;
      }
      case 'open-pr': {
        if (data) await select(data);
        return;
      }
      case 'merge':
        // The page script turns the Merge button into a 'merge-click' message (handled in the message switch below): the click is made there and only there.
        return;
      case 'group-merge':
        // Like Merge: the page script turns it into a 'merge-all-click' message, where the clicks are made.
        return;
      case 'done-open':
        await mergeCtl.openDraft(item.id);
        return;
      case 'done-cancel':
        mergeCtl.cancelDraft(item.id);
        return;
      case 'attach-pr': {
        // B7b (13.6): the button carries the IDs (`KEY repo#number`); nothing else is read. The attach is local; a Jira link is a second, explicit choice.
        const ids = parseAttachData(data);
        if (!ids) return;
        const asked = await askPerson({ kind: 'choose', title: `Attach ${ids.repo}#${ids.number} to ${ids.key}?`, detail: 'It then shows as delivered in the cockpit. You can also have J.O.B.S write a comment with the pull request link on the ticket in Jira; you are shown the exact text first.', options: ['Attach', 'Attach and link in Jira'], key: ids.key });
        if (!asked.ok) return;
        const pick = asked.value;
        const out = await attachPrAct({ ...ids, ...(pick === 'Attach and link in Jira' ? { linkInJira: true } : {}) });
        say(out.message);
        rebuildQueue();
        return;
      }
      case 'pr-ready':
      case 'group-pr-ready': {
        const refs = (data ?? '').split(' ').flatMap((d) => {
          const at = d.lastIndexOf('#');
          const repo = at > 0 ? d.slice(0, at) : '';
          const number = Number(d.slice(at + 1));
          return repo && Number.isInteger(number) && number > 0 ? [{ repo, number }] : [];
        });
        if (!refs.length) return;
        if (modeCache === 'po') return say(`Marking ${refs.length === 1 ? 'a pull request' : 'pull requests'} ready for review is a Dev-mode action. Switch to Dev mode first.`);
        const marked: typeof refs = [];
        const failed: string[] = [];
        for (const r of refs) {
          // A pull request is ready for review only with its documentation up to date.
          const gap = await docsGapOfPr((repo, n) => shared.gh.prDiff(repo, n), r.repo, r.number).catch((err: unknown) => ({ known: false as const, why: msg(err) }));
          if (gap.known && gap.missing.length > 0) {
            trace(`[jobs-cockpit] mark ready ${r.repo}#${r.number}: refused, documentation out of date (${gap.missing.length} file(s))`);
            failed.push(gapMessage(r.number, gap.missing));
            continue;
          }
          if (!gap.known) trace(`[jobs-cockpit] mark ready ${r.repo}#${r.number}: ${gap.why}`);
          const out = await shared.gh.markReady(r.repo, r.number);
          trace(`[jobs-cockpit] mark ready ${r.repo}#${r.number}: ${out.ok ? 'done' : 'failed'}`);
          if (out.ok) {
            marked.push(r);
            markedReady.add(`${r.repo}#${r.number}`);
          } else failed.push(`#${r.number} could not be marked ready for review: ${out.reason}`);
        }
        if (marked.length) {
          const rows = (prActions.listing?.groups ?? []).flatMap((g) => g.rows);
          const row = marked.map((m) => rows.find((r) => r.repo === m.repo && r.number === m.number)).find((r) => r !== undefined);
          const tk = row ? prTicketKey(row.title, row.headRef) : undefined;
          const life = lifecycleNow();
          const moved = tk && life ? await life.readyForReview(tk, `lc-${Date.now()}`).catch((err: unknown) => ({ status: 'error' as const, message: msg(err) })) : undefined;
          const which = marked.length === 1 ? `#${marked[0]!.number} is` : `${marked.map((m) => `#${m.number}`).join(', ')} are`;
          say(`${which} ready for review.${!tk ? '' : moved?.status === 'moved' ? ` ${tk} moved to ${moved.transition.name}.` : moved ? ` ${tk}: ${moved.message}` : ` ${tk} was not moved: Jira is not connected.`}${failed.length ? ` ${failed.join(' ')}` : ''}`);
          rebuildQueue();
          void prsRefresh.trigger('manual');
        } else if (failed.length) say(failed.join(' '));
        schedule();
        return;
      }
      case 'pr-review':
        await reviewInBackground(item);
        return;
      case 'run-stop':
        say(stopOne(item));
        return;
      case 'pr-approve':
      case 'pr-request-changes':
        await postWithVerdict(item, actId === 'pr-approve' ? 'approve' : 'request-changes', text);
        return;
      case 'pr-address':
        draftAddressPlan(item);
        return;
      case 'pr-fix-checks':
        await sendFixChecks(item);
        return;
      case 'pr-update-main':
        await withBusy('Asking GitHub to merge the base into the branch...', async () => {
          await updateWithMain(item, data);
          return '';
        });
        return;
      case 'pr-resolve-conflicts': {
        const pr = checkedPr(item, data);
        if (!pr) return;
        // 18.1: offered only when GitHub says the pull request conflicts (mergeable false or dirty), never for one that is merely behind.
        if (!(pr.merge === 'conflicts' || pr.mergeStatus === 'dirty' || pr.mergeStatus === 'conflicts')) return say(`GitHub does not say ${shortPrRef(pr.repo, pr.number)} has conflicts. Use Update with main if it is behind.`);
        await sendConflicts(pr);
        return;
      }
      case 'plan-approve': {
        const pr = prRowOf(item);
        const plan = (typeof text === 'string' ? text : pr ? plans.get(`${pr.repo}#${pr.number}`) : undefined)?.trim().slice(0, 20_000);
        if (!plan) return say('The plan is empty. Write it, or use Open in chat to plan it with the agent.');
        // The approved address plan is the ticket's follow-up contract (the live check's Planner reads it).
        const fk = pr ? ticketKeyOfPr(pr.title, pr.headRef) : undefined;
        if (fk) await recordFollowUpPlan(new FileRunMemory(storagePath), fk, plan).catch(() => undefined);
        await sendAddress(item, plan);
        return;
      }
      case 'plan-discard': {
        const pr = prRowOf(item);
        if (pr) plans.delete(`${pr.repo}#${pr.number}`);
        ledger.respondMatching(item.ref, 'address');
        say('Discarded. Nothing was changed or posted.');
        return;
      }
      case 'address-chat':
        await sendAddress(item);
        return;
      case 'verdict-discard': {
        const pr = prRowOf(item);
        if (!pr) return;
        const had = await prActions.discardDraft(pr.repo, pr.number);
        // the ticket's in-depth review record is ticket-level (no number): it clears too, unless another PR of the ticket still holds a draft
        const tk = ticketKeyOfPr(pr.title, pr.headRef);
        const others = tk ? (prActions.listing?.groups ?? []).flatMap((g) => g.rows).some((r) => ticketKeyOfPr(r.title, r.headRef) === tk && !(r.number === pr.number && sameRepo(r.repo, pr.repo)) && prActions.pendingPost(r.repo, r.number) !== undefined) : false;
        ledger.respondOnDiscard({ repo: pr.repo, number: pr.number }, tk, others);
        follow = { repo: pr.repo, number: pr.number };
        say(had ? 'Discarded. Nothing was posted; the pull request is as it was.' : 'There was no draft to discard.');
        schedule();
        return;
      }
      case 'group-review': {
        // One review chat for the ticket over the PRs that still need a review (all of them when none has been reviewed yet).
        const cands = groupReviewCands(item);
        if (!cands.length || !item.ref.key) return say('None of these pull requests needs a review, or none is in the listing yet. Refresh and try again.');
        await withBusy(`Reviewing ${cands.length} pull request${cands.length === 1 ? '' : 's'} in depth in the background. Nothing is asked or posted.`, async () => (await reviewGroup(item)).said);
        return;
      }
      case 'pr-ignore-rereview': {
        const pr = prRowOf(item);
        if (!pr) return say('This pull request is not in the listing yet. Refresh and try again.');
        say(prActions.ignoreReReview(pr.repo, pr.number).message);
        schedule();
        return;
      }
      case 'group-ignore-rereview': {
        const rows = groupWork(item).toKeep.map((c) => prRowOf(c)).filter((r): r is PrRow => r !== undefined);
        const done = rows.map((r) => prActions.ignoreReReview(r.repo, r.number));
        const kept = done.filter((d) => d.ok).length;
        say(kept === rows.length ? `Kept ${kept} pull request${kept === 1 ? '' : 's'} approved: the new commits are let through until the next push.` : done.filter((d) => !d.ok).map((d) => d.message).join(' '));
        schedule();
        return;
      }
      case 'group-status': {
        const rows = groupPrs(item).map((c) => prRowOf(c)).filter((r): r is PrRow => r !== undefined);
        await withBusy('Reading the live status of each pull request.', async () => {
          await Promise.all(rows.map(async (r) => prStatus.set(`${r.repo}#${r.number}`, await prActions.status(r.repo, r.number))));
          return undefined;
        });
        return;
      }
      case 'pr-recheck':
        await dispatchPr(item, 'check');
        return;
      case 'status': {
        const pr = prRowOf(item);
        if (pr) await withBusy('Reading the live status.', async () => (prStatus.set(`${pr.repo}#${pr.number}`, await prActions.status(pr.repo, pr.number)), undefined));
        return;
      }
      case 'open-pr-url':
        openExternal(data ?? prRowOf(item)?.url);
        return;
      case 'open-diff':
        await openDiff(item);
        return;
      case 'journal-open': {
        // The latest run's journal, for a person: every step, command, tool call and question, with the hash chain checked
        const k = key ?? (prOfItem ? ticketKeyOfPr(prOfItem.title, prOfItem.headRef) : undefined);
        const path = k ? runJournal()?.list(k)[0] : undefined;
        if (!path) return say('This item has no run journal yet: one is written for each pipeline run from now on.');
        const doc = await vscode.workspace.openTextDocument({ content: journalMarkdown(readJournal(path), path), language: 'markdown' });
        await vscode.window.showTextDocument(doc, { preview: true, viewColumn: vscode.ViewColumn.Beside });
        return;
      }
      case 'open-scm':
        await vscode.commands.executeCommand('workbench.view.scm');
        return;
      case 'gate-agent': {
        // "Go with agent recommendation". A choice (which repository) is decided by the agent, up to 3 tries; an approval is
        // what J.O.B.S recommends (approve). Either way the answer goes through the same registry the chat and the popup use.
        const gate = boundGate(gateRegistry(), gateKey, parseGateRef(data));
        if (!gate) return say(STALE_QUESTION);
        if (gate.step !== 'repo') {
          say(approveTicketGate(gateRegistry(), gateKey, { runId: gate.runId, gateId: gate.gateId }, { allowLive: true }).message);
          return;
        }
        await withBusy('The agent is deciding which repository (up to 3 tries). Nothing is written yet.', async () => {
          const q = choiceOf({ action: 'choose-repo', title: gate.title, detail: gate.message, label: '', subject: gate.key, gate: { runId: gate.runId, step: gate.step, repos: gate.repos } });
          const d = q ? await decideForCockpit(q) : undefined;
          if (!d) return 'The agent could not be asked. Check in chat to pick.';
          if (d.kind === 'human') return `The agent could not decide after ${d.tries} tr${d.tries === 1 ? 'y' : 'ies'}: ${d.why}. Check in chat to pick.`;
          const out = gateRegistry().answer(gate.runId, gate.gateId, { action: 'approve-subset', repos: d.picks }, 'the agent (your click in the cockpit)');
          return out.ok ? `The agent picked ${d.picks.join(', ')}: ${d.why}` : out.message;
        });
        return;
      }
      case 'plan-open': {
        if (!key) return;
        const file = joinPath(storagePath, `plan-${key.toUpperCase()}.md`);
        await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(file)).then(undefined, () => vscode.window.showTextDocument(vscode.Uri.file(file)));
        return;
      }
      case 'gate-refuse': {
        // "Refuse" on a live-action gate: the action does not run; the agent is told when it calls again.
        const gate = boundGate(gateRegistry(), gateKey, parseGateRef(data));
        if (!gate) return say(STALE_QUESTION);
        const out = gateRegistry().answer(gate.runId, gate.gateId, { action: 'decline' }, 'the cockpit');
        say(out.ok ? (gate.step === 'live' ? `Refused: ${gate.title}. Nothing runs.` : `Declined: ${gate.title}.`) : out.message);
        return;
      }
      case 'gate-chat': {
        // "Check in chat". The Dev chat opens with the decision: the agent shows the options with its recommendation; the person picks.
        // Bound by gate ID like the answer buttons: the chat opens for the question the card showed, a stale click is refused.
        const bound = chatGateFor(gateRegistry(), gateKey, data);
        if (bound.kind === 'stale') return say(bound.message);
        if (bound.kind === 'gate') {
          const held = await openGateCheck(bound.gate);
          if (held) say(held);
        } else {
          const t = chatTargetOf(item);
          if (t) await vscode.commands.executeCommand('jobs.openItemChat', { ...t, beside: true });
        }
        return;
      }
      case 'ticket-join': {
        const k = data ?? (item ? wholeKeyOf(item) : undefined);
        if (!k) return;
        engaged.joinTicket(k);
        const prs = (prActions.listing?.groups ?? []).flatMap((g) => g.rows).filter((r) => ticketKeyOfPr(r.title, r.headRef) === k).map((r) => `${r.repo.split('/').slice(-2).join('/')}#${r.number} (${r.headRef})`);
        const brs = (ticketBranches.get(k) ?? []).map((b) => `${b.repo.split('/').slice(-2).join('/')}:${b.branch}`);
        const job = [
          `Pair programming on ${k}: join its development with its owner, who keeps the ticket (do not reassign it in Jira).`,
          prs.length ? `Its open pull requests: ${prs.join(', ')}.` : '',
          brs.length ? `Its branches with changes: ${brs.join(', ')}.` : '',
          `For each repository: git fetch, make (or reuse) a separate worktree on that branch next to the repo, pull it fast-forward only; my own folders stay as they are.`,
          `Then sum up where the ticket stands across them (what is done, what is left against its acceptance criteria, from jobsHandoffContext) and wait for what I want to do. Commit only when I ask, following each repo's commit-msg rule; push only when I say so, never forced.`,
          // The person is accountable for the files they touch, whatever the rest of the ticket's documentation is.
          DOCS_RULE,
        ].filter(Boolean).join(' ');
        await vscode.commands.executeCommand('jobs.openItemChat', { role: 'dev', key: k });
        const heldJoin = await sendToChat(`Dev - ${k}`, job, { whileAsking: 'allow' });
        say(heldJoin ?? `You joined ${k}: it is in Running until its owner opens its pull requests. Nothing was reassigned.`);
        schedule();
        return;
      }
      case 'ticket-takeover': {
        const k = data ?? (item ? wholeKeyOf(item) : undefined);
        if (!k) return;
        const repos = reposOfTicket(k);
        void start.takeOverWhole(k, repos).then((out) => {
          if (out.status === 'error') say(out.message);
          else if (out.status === 'started') say(`${k} is yours now; its Dev chat continues it in ${repos.length ? repos.join(', ') : 'its repositories'}.`);
          schedule();
        });
        return;
      }
      case 'branch-join': {
        const t = item ? branchFocus(item) : undefined;
        const k = item ? wholeKeyOf(item) : undefined;
        if (!t || !k) return;
        const b = item?.kind === 'branch' ? branchOf(item) : undefined;
        engaged.joinBranch(k, t.repo, t.name);
        schedule();
        const repo = t.repo;
        const job = [
          `Pair programming on ${k}: join the development of branch ${t.name} in ${repo}${t.author ? `, by ${t.author}` : ''} (${t.what}).`,
          `Work on this branch only: the ticket's other branches and pull requests are not part of it.`,
          `In my local checkout of ${repo.split('/').slice(-1)[0]}, git fetch, then make (or reuse) a separate worktree for that branch next to the repo (<repo>-worktrees/<branch with / as ->) and pull it fast-forward only; my own folder stays as it is.`,
          `Then sum up where it stands: its commits, the files it changes and what is left against the ticket's acceptance criteria (jobsHandoffContext), and wait for what I want to do.`,
          `Do not reassign ${k} in Jira. Commit only when I ask, following the repo's commit-msg rule; push to the same branch only when I say so, never forced.`,
          DOCS_RULE,
          ...(b?.url ? [`Its page: ${b.url}`] : t.url ? [`Its pull request: ${t.url}`] : []),
        ].join(' ');
        await vscode.commands.executeCommand('jobs.openItemChat', { role: 'dev', key: k });
        const heldBranch = await sendToChat(`Dev - ${k}`, job, { whileAsking: 'allow' });
        if (heldBranch) return say(heldBranch);
        say(`Joining ${t.name}: the Dev chat of ${k} checks it out in its own worktree and sums it up. Nothing was reassigned.`);
        return;
      }
      case 'branch-takeover': {
        const t = item ? branchFocus(item) : undefined;
        const k = item ? wholeKeyOf(item) : undefined;
        if (!t || !k) return;
        const repo = t.repo.toLowerCase().split('/').slice(-2).join('/');
        void start.takeOverWhole(k, [repo], { branch: t.name }).then((out) => {
          if (out.status === 'error') say(out.message);
          else if (out.status === 'started') say(`${k} is yours now; its Dev chat continues ${t.name} in ${repo} only.`);
          schedule();
        });
        return;
      }
      case 'group-resume': {
        if (!key) return;
        const resumed = resumeGroup(key);
        say(`Resuming ${key} in Dev - ${key}: its branches in ${resumed.repos.length ? resumed.repos.join(', ') : 'its repositories'} are checked out and pulled first.`);
        const r = await resumed.run;
        if (!r.ok) say(r.reason);
        return;
      }
      case 'group-open-remaining': {
        for (const u of (data ?? '').split(/\s+/).filter((x) => /^https:\/\//.test(x))) openExternal(u);
        return;
      }
      case 'rewind': {
        // A click on a stage of the run's bar goes back to it; only back, never forward (cockpit/rewind.ts). also from its pull request's page.
        const k = (key ?? (item ? wholeKeyOf(item) : undefined))?.toUpperCase();
        const to = rewindStepOf(data);
        if (!k || !to) return;
        if (modeCache === 'po') return say('Going back to a step is a Dev-mode action. Switch to Dev mode first.');
        const rec = ledger.list().find((r) => r.key?.toUpperCase() === k && r.kind === 'run');
        if (rec?.status === 'running') return say(`${k}'s run is working on a step right now. Go back once it asks its next question, or stop it with Stop all.`);
        const label = rec?.steps?.find((s) => s.id === to)?.label ?? to;
        const plan = rewindPlan(to, label);
        if (!(await askYes(`Go back to ${label} for ${k}?`, plan.lines.map((l) => `• ${l}`).join('\n'), 'Go back', k))) return;
        // The rewind takes its turn in the ticket's lane, behind any change a chat is making on it
        await withBusy(`Going back to ${label}`, async () => ticketLanes().serial(k, 'cockpit:rewind', async () => {
          // The run waiting on a question ends first (its question is closed as replaced, so no stale question stays), then it starts again from the step.
          gateRegistry().replace(k, `going back to ${label}`);
          for (let n = 0; n < 80 && pipelineRuns.running().includes(k); n++) await new Promise((r) => setTimeout(r, 250));
          if (pipelineRuns.running().includes(k)) return `${k}'s run did not end yet, so nothing was changed. Try again in a moment.`;
          const memory = new FileRunMemory(storagePath);
          if (plan.memo === 'all') await memory.clear(k).catch(() => undefined);
          if (plan.memo === 'plan') {
            const m = await memory.read(k).catch(() => undefined);
            if (m) await memory.write(k, { ...m, plan: undefined, planAt: undefined, planApproved: false }).catch(() => undefined);
          }
          if (plan.memo !== 'keep') await fsp.rm(joinPath(storagePath, `plan-${k}.md`), { force: true }).catch(() => undefined);
          const said: string[] = [];
          if (plan.discardCode) {
            const { worktrees } = await new SetupState(storagePath, k).readAll();
            for (const wt of Object.values(worktrees)) said.push((await resetWorktree(new NodeCommandRunner(), wt)).said);
            if (!Object.keys(worktrees).length) said.push('no worktree of the run was recorded, so no code was discarded');
          }
          trace(`[jobs-cockpit] ${k}: back to ${label}${said.length ? ` - ${said.join('; ')}` : ''}`);
          void vscode.commands.executeCommand('jobs.devAgent', { ticketKey: k, pipeline: true, rewind: to, ...(plan.from ? { from: plan.from } : {}) });
          return `${k}: back to ${label}.${said.length ? ` ${said.join('; ')}.` : ''} The run starts again there.`;
        }));
        return;
      }
      case 'revert-letgo': {
        // The first click, Revert: J.O.B.S's memory of the ticket and its local work are wiped; Jira is not touched (still mine, In Progress).
        const k = (key ?? item.ref.key)?.toUpperCase();
        if (!k) return;
        if (modeCache === 'po') return say('Revert is a Dev-mode action. Switch to Dev mode first.');
        if (liveRuns().get(k) || ledger.list().some((r) => r.key?.toUpperCase() === k && r.status === 'running')) return say(`${k}'s run is still going. Stop it first, then Revert.`);
        const meGhR = prActions.listing?.me?.toLowerCase();
        const openPrsR = (prActions.listing?.groups ?? []).flatMap((g) => g.rows).filter((r) => prTicketKey(r.title, r.headRef) === k && (r.author ?? '').toLowerCase() === meGhR);
        if (openPrsR.length) return say(`${k} has ${openPrsR.length === 1 ? 'an open pull request' : `${openPrsR.length} open pull requests`} of yours (${openPrsR.map((r) => `#${r.number}`).join(', ')}). Close ${openPrsR.length === 1 ? 'it' : 'them'} first: Revert does not throw away work that is up for review.`);
        await withBusy(`Reverting ${k}`, async () => {
          const out = await revertTicket(k, {
            planGit: (x) => discardTicketGit(new NodeCommandRunner(), x, workspaceCheckouts((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath))),
            confirm: async (title, lines) => askYes(title, lines.map((l) => `• ${l}`).join('\n'), 'Revert', k),
            clearRecords: (x) => clearTicketRecords(x),
          });
          if (out.status === 'cancelled') return undefined;
          if (out.status === 'error') return out.message;
          setReverted(k, true);
          trace(`[jobs-cockpit] ${k}: reverted - ${out.lines.join(' ')}`);
          rebuildQueue();
          return `${k} reverted. ${out.lines.join(' ')}`;
        });
        return;
      }
      case 'let-go': {
        // The second click, Let Go: unassigned, back to Ready (never In Progress) and where it was on the board.
        const k = (key ?? item.ref.key)?.toUpperCase();
        if (!k) return;
        if (modeCache === 'po') return say('Let Go is a Dev-mode action. Switch to Dev mode first.');
        if (liveRuns().get(k) || ledger.list().some((r) => r.key?.toUpperCase() === k && r.status === 'running')) return say(`${k}'s run is still going. Stop it first, then Let Go.`);
        const meGh = prActions.listing?.me?.toLowerCase();
        const openPrs = (prActions.listing?.groups ?? []).flatMap((g) => g.rows).filter((r) => prTicketKey(r.title, r.headRef) === k && (r.author ?? '').toLowerCase() === meGh);
        if (openPrs.length) return say(`${k} has ${openPrs.length === 1 ? 'an open pull request' : `${openPrs.length} open pull requests`} of yours (${openPrs.map((r) => `#${r.number}`).join(', ')}). Close ${openPrs.length === 1 ? 'it' : 'them'} first: letting go does not throw work away.`);
        const jira = shared.jira;
        const jw = jiraWrites(jira);
        await withBusy(`Reverting ${k}`, async () => {
          const out = await letGo(k, {
            history: (x) => (jira.history ? jira.history(x) : Promise.reject(new Error('this Jira client cannot read a history'))),
            me: async () => (loginName ??= (await jira.myself()).name),
            transitions: (x) => jira.transitions(x),
            transition: async (x, id, runId) => void (await jw.transition(x, { id }, { runId })),
            assign: (x, u, runId) => jw.assign(x, u, { runId }),
            unassign: (x, runId) => jw.unassign(x, { runId }),
            ...(jw.moveToBacklog ? { moveToBacklog: (x: string, runId: string) => jw.moveToBacklog!([x], { runId }) } : {}),
            ...(jw.moveToSprint ? { moveToSprint: (id: number, x: string, runId: string) => jw.moveToSprint!(id, [x], { runId }) } : {}),
            confirm: async (title, lines) => askYes(title, lines.map((l) => `• ${l}`).join('\n'), 'Let Go', k),
            clearRecords: (x) => clearTicketRecords(x),
            tidyGit: (x) => tidyTicketGit(new NodeCommandRunner(), x, workspaceCheckouts((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath))),
            // one
            // click. A ticket that was never yours is not touched in Jira; its local work is discarded whole and its chat archived.
            assignee: async (x) => assigneeNameOf(await jira.issue(x, ['assignee'])),
            discard: await (async () => {
              const d = await discardTicketGit(new NodeCommandRunner(), k, workspaceCheckouts((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)));
              return { lines: d.discard, kept: d.kept, apply: () => d.apply() };
            })(),
            archiveChat: async (x) => (await vscode.commands.executeCommand<string | undefined>('jobs.archiveItemChat', { title: `Dev - ${x}` })) ?? undefined,
          });
          if (out.status === 'cancelled') return undefined;
          if (out.status === 'error') return out.message;
          setReverted(k, false);
          trace(`[jobs-cockpit] ${k}: let go - ${out.lines.join(' ')}`);
          if (selected === item.id) selected = undefined;
          rebuildQueue();
          void ticketsRefresh.trigger('manual');
          void itsmRefresh.trigger('manual');
          return `${k} let go. ${out.lines.join(' ')}`;
        });
        return;
      }
      case 'run-resume': {
        if (!key) return;
        const r = await dispatchStart(key);
        if (!r.ok) say(r.reason);
        return;
      }
      case 'stop-chat': {
        if (!key) return;
        const rec = ledger.list().find((r) => r.kind === 'run' && r.key === key);
        await vscode.commands.executeCommand('jobs.openItemChat', { role: 'dev', key });
        // The chat is shown; the stop goes in once
        const query = stopCheckPrompt(key, rec?.stage, rec?.gateText ?? item.reason);
        const held = await sendToChat(`Dev - ${key}`, query);
        if (held) say(held);
        return;
      }
      case 'gate-approve': {
        // The same registry the popup and jobs_answerGate answer: the first answer wins.
        // Approving a question with steps behind it still open confirms them as done (the card said so).
        const rec = gateKey ? ledger.list().find((r) => r.kind === 'run' && r.key?.toUpperCase() === gateKey.toUpperCase()) : undefined;
        // The steps come from the ANSWERED gate, not from the record's current step.
        const out = approveTicketGate(gateRegistry(), gateKey, parseGateRef(data));
        const step = out.ok ? out.gate.step : undefined;
        const open = out.ok ? stepsBehindGate(rec, step) : [];
        if (out.ok && gateKey && open.length) ledger.confirmSteps(gateKey, open.map((x) => x.id), `approved ${step ?? 'the question'} with ${openStepsLine(open)}`);
        say(out.ok && open.length ? `${out.message} Confirmed as done: ${open.map((x) => x.label).join(', ')}.` : out.message);
        schedule();
        return;
      }
      case 'choice-apply':
        // The page script answers it (it posts the act of the option picked); listed so the switch names every act the focus emits
        return;
      case 'q-apply': {
        // Apply on a J.O.B.S question's checklist (the repos of a step, an agent's checklist question) or an agent's own question's option
        const p = parseQOption(data);
        const gate = p ? gateRegistry().pending().find((g) => g.gateId === p.gateId && g.runId === p.runId) : undefined;
        if (!p || !gate) return say(STALE_QUESTION);
        const q = questionOf(gate);
        const out = answerOfPick(q, q.select === 'many' ? [p.option, ...p.items] : [p.option], q.select === 'many' ? [] : p.items);
        if ('error' in out) return say(out.error);
        if ('then' in out) return act(out.then === 'words' ? 'q-words' : out.then === 'agent' ? 'gate-agent' : out.then === 'manual' ? 'gate-manual' : 'gate-proof', out.then === 'words' ? qOptionData(gate, out.option.id) : gateRefData(gate));
        const res = gateRegistry().answer(gate.runId, gate.gateId, out.answer, 'the cockpit');
        say(res.ok ? `Answered: ${q.question.replace(/^J\.O\.B\.S:\s*/, '')}. ${gate.step === 'ask' ? 'The agent goes on with your answer.' : 'J.O.B.S goes on.'}` : res.message);
        schedule();
        return;
      }
      case 'q-say': {
        // The option's own box, sent here as the answer
        const p = parseQOption(data);
        const gate = p ? gateRegistry().pending().find((g) => g.gateId === p.gateId && g.runId === p.runId) : undefined;
        const q = gate ? questionOf(gate) : undefined;
        const o = q && p ? q.options.find((x) => x.id === p.option) : undefined;
        if (!gate || !q || !o || o.answer.kind !== 'words') return say(STALE_QUESTION);
        const words = (text ?? '').trim();
        if (!words) return say('Write your words in the box under the option first: they are what is sent.');
        if (o.answer.then === 'other') return act('gate-other', gateRefData(gate), words);
        if (o.answer.then === 'rewind') return act('gate-replan', gateRefData(gate), words);
        if (gate.step !== 'ask' && gate.step !== 'live') return act('gate-revise', gateRefData(gate), words);
        if (words.length > 4000) return say(`Not sent: your words are ${words.length} characters and an answer takes at most 4000. Shorten them, then send them again.`);
        const res = gateRegistry().answer(gate.runId, gate.gateId, { action: 'revise', instructions: words }, 'the cockpit');
        say(res.ok ? `Answered in your words: ${q.question.replace(/^J\.O\.B\.S:\s*/, '')}. ${gate.step === 'ask' ? 'The agent goes on with them.' : 'The agent changes the action as you said.'}` : res.message);
        schedule();
        return;
      }
      case 'q-words': {
        const p = parseQOption(data);
        const gate = p ? gateRegistry().pending().find((g) => g.gateId === p.gateId && g.runId === p.runId) : undefined;
        const q = gate ? questionOf(gate) : undefined;
        const o = q && p ? q.options.find((x) => x.id === p.option) : undefined;
        if (gate && q && o) {
          // A Send back starts with what fixes the steps still open (it was the card's text box): the person edits it in the chat
          const rec = ledger.list().find((r) => r.kind === 'run' && r.key?.toUpperCase() === gate.key.toUpperCase());
          const hint = o.answer.kind === 'words' && o.answer.then === 'revise' && gate.step !== 'ask' ? sendBackText(rec, gate.step) : '';
          await openWordsChat(gate, `${wordsPrompt(q, o)}${hint}`);
          return say('The chat is open with the question and your choice in its box: write your words after it and send. The question stays here until the chat answers it.');
        }
        const b = parseWordsButton(data);
        const g2 = b ? gateRegistry().pending().find((g) => { const r = parseGateRef(b.data); return !!r && g.gateId === r.gateId && g.runId === r.runId; }) : undefined;
        if (g2) {
          const q2 = questionOf(g2);
          const o2 = q2.options.find((x) => x.answer.kind === 'words');
          if (o2) {
            await openWordsChat(g2, wordsPrompt(q2, o2));
            return say('The chat is open with the question in its box: write your words after it and send.');
          }
        }
        if (!gate && !g2 && (p || b)) return say(STALE_QUESTION);
        const t = item ? chatTargetOf(item) : undefined;
        if (t) await vscode.commands.executeCommand('jobs.openItemChat', { ...t, beside: true });
        return;
      }
      case 'gate-pick':
      case 'gate-other': {
        // B6: a disputed finding's verdict (or the person's own words). Bound to the gate the card showed; a stale click is refused.
        const out = answerDisputeGate(gateRegistry(), gateKey, { data, other: actId === 'gate-other', ...(text !== undefined ? { text } : {}) });
        say(out.message);
        schedule();
        return;
      }
      case 'gate-recheck': {
        // The failing check again, on the same change (nothing is written)
        const gate = boundGate(gateRegistry(), gateKey, parseGateRef(data));
        if (!gate) return say(STALE_QUESTION);
        const out = gateRegistry().answer(gate.runId, gate.gateId, { action: 'recheck' }, 'the cockpit');
        say(out.ok ? 'Checking again on the same change.' : out.message);
        schedule();
        return;
      }
      case 'gate-manual': {
        // The question stays open
        const gate = boundGate(gateRegistry(), gateKey, parseGateRef(data));
        if (!gate) return say(STALE_QUESTION);
        const k = gate.key.toUpperCase();
        const rec = ledger.list().find((r) => r.kind === 'run' && r.key?.toUpperCase() === k);
        const wanted = new Set(gate.repos.map((r) => r.repo));
        const trees = (rec?.worktrees ?? []).filter((w) => existsSync(w.path));
        const where = trees.filter((w) => !wanted.size || wanted.has(w.repo));
        const at = (where.length ? where : trees).slice(0, 3);
        if (!at.length) return say(`The worktree of ${k} is not on this machine any more, so no terminal was opened. Test it in your checkout, then answer the question.`);
        const open = (gate.checklist ?? []).filter((c) => !c.checked).map((c) => c.label);
        const steps = manualSteps(gate.message);
        const message = [`J.O.B.S · ${k}: test it by hand here, then answer the Validation question in the cockpit.`, ...(open.length ? ['To check:', ...open.map((l) => `  - ${l}`)] : []), ...(steps.length ? ['How:', ...steps.map((l) => `  ${l}`)] : [])].join('\r\n');
        for (const w of at) {
          const term = vscode.window.createTerminal({ name: `Test ${k}${at.length > 1 ? ` (${w.repo.split('/').pop()})` : ''}`, cwd: w.path, message });
          term.show(at.length === 1);
        }
        return say(`A terminal is open on the worktree of ${k}${at.length > 1 ? ` (${at.map((w) => w.repo).join(', ')})` : ''}. Build and run it there; then tick what works and press Validated, or send it back with what failed. The question waits for you.`);
      }
      case 'gate-proof': {
        // The person
        // records how they verified a failing criterion; their click here is the attestation, so it is recorded as verified by them (human)
        const gate = boundGate(gateRegistry(), gateKey, parseGateRef(data));
        if (!gate) return say(STALE_QUESTION);
        if (!isNoFurtherChange(gate)) return say('Verified externally answers the "nothing more to change" question of a failing check.');
        const k = gate.key.toUpperCase();
        const rows = stories.get(k)?.criteria.rows.map((r) => ({ text: r.text })) ?? [];
        if (!rows.length) return say(`The criteria of ${k} are not loaded yet. Open its Criteria tab once, then try again.`);
        const failing = failingCriteria(gate.message);
        const accs = failing.length > 1 ? await askPickMany(`Which criteria of ${k} did you verify?`, failing.map((a) => ({ label: a, description: rows[Number(a.slice(4)) - 1]?.text.slice(0, 120) ?? '', picked: true, value: a })), { key: k, done: 'These' }) : failing;
        if (!accs?.length) return;
        const kind = await askPick<ProofKind>(`How did you verify ${accs.join(', ')}?`, [
          { label: 'A CI run', description: 'The address of a GitHub Actions run or check run that passed: J.O.B.S reads its result from GitHub', value: 'ci' },
          { label: 'A J.O.B.S run record entry', description: 'A command in the run record (Activity, Open the full run record) that exited 0: <runId>#<seq>', value: 'run' },
          { label: 'A file', description: 'A test report, a screenshot or a recording: its SHA-256 is kept with the proof', value: 'file' },
          { label: 'A link', description: 'Where the result can be seen (a test management run, a staging page)', value: 'link' },
          { label: 'What I tested', description: 'Your own account: what you did, where, and what you saw', value: 'note' },
        ], { key: k });
        if (!kind) return;
        let ref = '';
        if (kind === 'file') {
          const picked = await vscode.window.showOpenDialog({ canSelectMany: false, openLabel: 'Use as proof', title: `The proof of ${accs.join(', ')}` });
          if (!picked?.[0]) return;
          ref = picked[0].fsPath;
        } else if (kind !== 'note') {
          ref = (await askText(kind === 'ci' ? 'The CI run' : kind === 'run' ? 'The run record entry' : 'The link', { key: k, placeholder: kind === 'run' ? `${k}-…#40` : 'https://…', validate: (v) => (!v.trim() ? 'Needed.' : kind !== 'run' && !/^https?:\/\//.test(v.trim()) ? 'An http(s) address.' : undefined) }))?.trim() ?? '';
          if (!ref) return;
        }
        const what = (await askText('What did you test, and how did it come out?', { key: k, prompt: 'A sentence or two: it is kept with the proof, in the run record and in the pull request.', validate: (v) => (v.trim().length < (kind === 'note' ? 25 : 12) ? 'A little more: what you tested, where, and the result.' : undefined) }))?.trim();
        if (!what) return;
        const me = (() => {
          try {
            return userInfo().username;
          } catch {
            return '';
          }
        })();
        const said: string[] = [];
        await withBusy(`Checking the proof of ${accs.join(', ')}.`, async () => {
          for (const acc of accs) {
            const out = await recordProof({ key: k, criterion: acc, by: 'person', who: `you${me ? ` (${me})` : ''}`, kind, ref, what }, { rows, marks, ports: nodeProofPorts((host) => shared?.gh.api(host)), gates: gateRegistry(), via: 'the cockpit' });
            said.push(out.ok ? out.text : `${acc}: not recorded: ${out.reason}.`);
          }
          return undefined;
        });
        say(said.join(' '));
        schedule();
        return;
      }
      case 'gate-revise': {
        // Send back from the card, with the person's words: the same revise the chat's jobs_answerGate sends.
        const gate = boundGate(gateRegistry(), gateKey, parseGateRef(data));
        if (!gate) return say(STALE_QUESTION);
        if (gate.step === 'live') return say('That is a live action. Refuse it, approve it on its own card, or say what to change in the chat.');
        const words = (text ?? '').trim();
        if (!words) return say('Write what to change in the box first: it is what the work is sent back with.');
        // F1 (B-14): the planner's rule (kept whole up to 8000, refused beyond) for the plan question; the writer's send-back keeps its 4000, but refuses in words instead of cutting
        const tooLong = gate.step === 'planning' ? planInstructionsRefusal(words) : words.length > 4000 ? `Not sent back: your words are ${words.length} characters and a send-back takes at most 4000. Shorten them (put long lists or logs in a file in the worktree and name its path), then send them again.` : undefined;
        if (tooLong) return say(tooLong);
        const out = gateRegistry().answer(gate.runId, gate.gateId, { action: 'revise', instructions: words }, 'the cockpit (send back)');
        say(out.ok ? `Sent back with your words: ${gate.title}. The work is done again and you are asked again.` : out.message);
        schedule();
        return;
      }
      case 'gate-replan': {
        // B8a (11a, the user): Back to Planning from the Validation card. The box is the planner's revision input and the planner is given its previous plan; the run goes back
        // through the existing rewind path (cockpit/backToPlanning.ts); the person chooses whether the code change is kept or dropped.
        const gate = boundGate(gateRegistry(), key, parseGateRef(data));
        if (!gate) return say(STALE_QUESTION);
        if (gate.step !== 'validation') return say('Back to Planning is on the Validation question.');
        if (modeCache === 'po') return say('Going back to a step is a Dev-mode action. Switch to Dev mode first.');
        const k = (key ?? '').toUpperCase();
        const words = (text ?? '').trim();
        if (!k || !words) return say('Write what to change in the plan in the box first: it is what the planner is sent back with.');
        const tooLongPlan = planInstructionsRefusal(words);
        if (tooLongPlan) return say(tooLongPlan);
        const asked = await askPerson({ kind: 'choose', title: `Back to Planning for ${k}?`, detail: 'The planner writes a new plan with your words and its previous plan, and asks you to approve it. Nothing is pushed.' + '\n\n' + 'The code change in the worktrees: keep it (the new plan\'s Development starts from it) or drop it (the worktrees go back to the branch\'s start; a backup is kept first).', options: ['Keep the change', 'Drop the change'], key: k });
        if (!asked.ok) return;
        const pick = asked.value;
        await withBusy('Going back to Planning', async () =>
          backToPlanning(
            { key: k, words, keepChange: pick === 'Keep the change' },
            {
              replace: (x, why) => gateRegistry().replace(x, why),
              running: (x) => pipelineRuns.running().includes(x),
              memory: new FileRunMemory(storagePath),
              store: new FilePlanStore(storagePath),
              removePlanFile: (x) => fsp.rm(joinPath(storagePath, `plan-${x}.md`), { force: true }),
              worktrees: async (x) => Object.values((await new SetupState(storagePath, x).readAll()).worktrees),
              resetWorktree: (wt) => resetWorktree(new NodeCommandRunner(), wt),
              start: (input) => void vscode.commands.executeCommand('jobs.devAgent', { ...input, pipeline: true }),
            },
          ),
        );
        schedule();
        return;
      }
      case 'outside-adopt':
      case 'outside-keep': {
        // B8d D4 (13.6): the person's click on "Delivered outside the run: PR #n". The ledger records it (and closes the run's gate state); Adopt also closes the live pipeline question in the GateRegistry (settleOutside), so the waiting run ends quietly.
        if (!key) return;
        const ok = settleOutside(ledger, gateRegistry(), key, actId === 'outside-adopt' ? 'adopt' : 'keep');
        say(!ok ? 'Nothing is waiting there any more.' : actId === 'outside-adopt' ? `Adopted: ${key} counts as delivered by that pull request. The run's worktree is kept.` : 'Kept the run; that pull request is not asked about again.');
        schedule();
        return;
      }
      case 'step-confirm': {
        // The person confirms steps whose progress is still open as done, as they are.
        const ids = (data ?? '').split(/\s+/).filter(Boolean);
        const rec = key ? ledger.list().find((r) => r.kind === 'run' && r.key?.toUpperCase() === key.toUpperCase()) : undefined;
        const open = rec ? openSteps(rec).filter((x) => ids.includes(x.id)) : [];
        if (!key || !open.length) return say('Nothing is open there any more.');
        ledger.confirmSteps(key, open.map((x) => x.id), openStepsLine(open));
        say(`Confirmed as done: ${open.map((x) => x.label).join(', ')}.`);
        schedule();
        return;
      }
      case 'old-uninstall': {
        // The person's click, VS Code's own uninstall. The question leaves Needs you once the old extension is gone.
        for (const oldId of oldStillInstalled()) await vscode.commands.executeCommand('workbench.extensions.uninstallExtension', oldId).then(undefined, (err: unknown) => say(`The old J.O.B.S (${oldId}) could not be uninstalled: ${msg(err)}`));
        if (oldStillInstalled().length === 0) {
          ledger.clearNotice(OLD_INSTALL_NOTICE_ID);
          say('The old J.O.B.S was uninstalled. Its data folder stays on disk as the backup.');
        }
        schedule();
        return;
      }
      case 'gate-later':
        say('Left for later. It stays in Needs you until you answer.');
        return;
      case 'open-pipeline':
        await vscode.commands.executeCommand('jobs.openPipeline');
        return;
      case 'open-decisions':
        await vscode.commands.executeCommand('jobs.openDecide');
        return;
      case 'adhoc-close':
        if (ledger.closeAdhoc(item.id, 'closed by the person')) {
          selected = undefined;
          say('Discarded. It is off Running; using its chat again brings it back.');
        }
        schedule();
        return;
      case 'promote-adhoc':
        await vscode.commands.executeCommand('jobs.promoteToTicket', { adhocId: item.id });
        return;
      case 'promo-resume': {
        const k = item.ref.key?.toUpperCase();
        if (!k) return;
        say(`Resuming ${k}: active sprint and In Progress in Jira, then its checks and documentation, the push and its draft pull request.`);
        const out = (await vscode.commands.executeCommand('jobs.adhoc.resumePromotion', { key: k })) as { ok?: boolean; message?: string } | undefined;
        if (out && out.ok === false) say(out.message ?? `${k} could not be resumed.`);
        schedule();
        return;
      }
      case 'promo-skip': {
        const k = item.ref.key?.toUpperCase();
        if (!k) return;
        const out = (await vscode.commands.executeCommand('jobs.adhoc.leavePromotion', { key: k })) as { ok?: boolean } | undefined;
        if (out?.ok) selected = undefined;
        say(out?.ok ? `${k} was left as created: not started. It stays on the board.` : `${k} has no promotion waiting.`);
        schedule();
        return;
      }
      case 'life-accept':
      case 'life-decline':
      case 'life-edit': {
        const life = lifecycleNow();
        if (!life || !data) return;
        if (actId === 'life-decline') {
          life.decline(data);
          schedule();
          return;
        }
        if (actId === 'life-edit') {
          const current = life.items().find((i) => i.id === data);
          const asked = await askPerson({ kind: 'input', title: `The note on ${current?.key ?? 'the ticket'}`, ...(current?.comment ? { value: current.comment } : {}), detail: 'Two or three plain sentences. J.O.B.S adds its "Written by" line.', ...(current?.key ? { key: current.key } : {}) });
          if (!asked.ok) return;
          const text = asked.value;
          life.edit(data, text);
        }
        await vscode.commands.executeCommand('jobs.jira.lifecycle.accept', { id: data });
        schedule();
        return;
      }
      default:
        return;
    }
  };

  const ensureStoryDeduce = async (key: string): Promise<void> => {
    const rt = acceptanceRuntime();
    if (!rt) return;
    stories.set(key, await rt.story(key, { deduce: true }));
  };

  // ---- the notifications' actions --------------------------------------------------------------------------------------------
  /** A click on a tray line or a whole-view row: the item comes up in the focus pane and its notifications are read. */
  const focusEntry = async (entryId: string | undefined): Promise<void> => {
    const svc = notifyService();
    const e = entryId ? svc?.entry(entryId) : undefined;
    if (!svc || !e) {
      // A line the tray drew from an entry that has gone meanwhile: the tray closes and the page is drawn again, never a silent click
      schedule();
      return;
    }
    rebuildQueue();
    const item = itemFor(e, drawnItems());
    // An entry whose item is not in the queue
    // goes where the notification itself points (its ticket, its run, the setup step), as the toast's own button does
    if (!item && e.target?.command && e.target.command !== 'jobs.cockpit.select') {
      svc.markRead([e.id]);
      schedule();
      await Promise.resolve(vscode.commands.executeCommand(e.target.command, e.target.args)).catch(() => undefined);
      return;
    }
    const mine = new Set<string>([e.id, ...(item ? unreadIdsFor(item, entriesNow()) : [])]);
    const unreadBefore = [...mine].filter((id) => svc.entry(id)?.read === false).length;
    config = false;
    nSelected = e.id;
    const lines = e.lines.map((text, i) => {
      const d = new Date(e.lineAts?.[i] ?? e.lastAt);
      return { at: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`, text };
    });
    notifFocus = { lines: lines.length ? lines : [{ at: '', text: e.text }], read: unreadBefore, ...(item ? {} : { gone: 'This item is no longer in the queue.' }) };
    svc.markRead(mine);
    if (item) await select(item.id, { keepNotifFocus: true });
    else {
      // What happened is only drawn in the notifications view, so an entry
      // with no item in the queue opens that view on it, instead of a blank page
      selected = undefined;
      whole = true;
      schedule({ resetScroll: true });
    }
  };

  /** S1: one page message in PO mode. True when the PO surface took it; false leaves it to Dev's handler (the top bar, the Configuration sheet, the notifications view). */
  const routePo = (p: PoSurface, m: { type?: string; id?: string; act?: string; data?: string; text?: string; flag?: boolean; query?: string; ids?: unknown }): boolean => {
    if (m.type === 'query') {
      p.setQuery(typeof m.query === 'string' ? m.query.slice(0, 600) : '');
      return false; // Dev's handler keeps its own copy of the text
    }
    if (config || whole) return false;
    if (m.type === 'select') {
      // B2b: an ITSM row opens the same focus as in Dev (the shared renderer), not the PO surface's, which knows only its own items.
      if (poSelectOwner(m.id, queue.items) === 'itsm') {
        p.deselect();
        void select(m.id, { fromPage: true });
        return true;
      }
      if (selected?.startsWith('itsm:')) selected = undefined;
      p.select(m.id);
      markPoRead(p, m.id);
      return true;
    }
    if (m.type === 'back') {
      p.deselect();
      if (selected?.startsWith('itsm:')) {
        selected = undefined;
        schedule({ resetScroll: true });
      }
      return false; // the page's column switch is its own
    }
    if (m.type !== 'act' || typeof m.act !== 'string') return false;
    const poAct = m.act;
    void p
      .handle({ act: poAct, ...(typeof m.data === 'string' ? { data: m.data } : {}), ...(typeof m.id === 'string' ? { id: m.id } : {}), ...(typeof m.text === 'string' ? { text: m.text } : {}), ...(m.flag === true ? { flag: true } : {}), ...(Array.isArray(m.ids) ? { ids: m.ids.filter((x): x is string => typeof x === 'string').slice(0, 60) } : {}) })
      .then((handled) => (handled ? undefined : act(poAct, typeof m.data === 'string' ? m.data : undefined, typeof m.text === 'string' ? m.text : undefined)))
      .catch((err: unknown) => say(`Failed: ${msg(err)}`))
      // The act ended (done, refused, cancelled): a button the page turned to "running" at the click goes back unless the page now draws it running
      .finally(() => void panel?.webview.postMessage({ type: 'acted' }));
    return true;
  };
  /** S1: in PO mode a bell line opens its ticket's focus panel (the Overview's tray shows PO entries only). False when this is not PO mode or the ticket is not on the list. */
  const focusPoEntry = async (entryId: string | undefined): Promise<boolean> => {
    const p = po();
    const svc = notifyService();
    const e = entryId ? svc?.entry(entryId) : undefined;
    if (!p || !svc || !e || whole) return false;
    const ticket = refOf(e).key;
    if (!ticket || !p.openKey(ticket, e.lastAt)) return false;
    svc.markRead(entriesNow().filter((x) => !x.read && keyOfRef(refOf(x)) === `key:${ticket.toUpperCase()}`).map((x) => x.id));
    config = false;
    schedule({ resetScroll: true });
    return true;
  };
  /** Opening a row reads that ticket's notifications. */
  const markPoRead = (p: PoSurface, id: string | undefined): void => {
    const item = p.itemById(id);
    const svc = notifyService();
    if (!item || !svc) return;
    const ids = entriesNow().filter((x) => !x.read && keyOfRef(refOf(x)) === `key:${item.key.toUpperCase()}`).map((x) => x.id);
    if (ids.length) svc.markRead(ids);
  };

  const notifyOp = async (m: { op?: string; entry?: string; item?: string; data?: string }): Promise<void> => {
    const svc = notifyService();
    switch (m.op) {
      case 'tray-toggle':
        trayOpen = !trayOpen;
        break;
      case 'tray-close':
        trayOpen = false;
        break;
      case 'read-all':
        svc?.markAllRead();
        break;
      case 'see-all':
        trayOpen = false;
        whole = true;
        config = false;
        notifFocus = undefined;
        nSelected = undefined;
        selected = undefined;
        schedule({ resetScroll: true });
        return;
      case 'back':
        whole = false;
        nSelected = undefined;
        notifFocus = undefined;
        schedule({ resetScroll: true });
        return;
      case 'filter':
        if (NOTIFY_FILTERS.includes(m.data as NotifyFilter)) nFilter = m.data as NotifyFilter;
        break;
      case 'search':
        nQuery = typeof m.data === 'string' ? m.data.slice(0, 200) : '';
        break;
      case 'dismiss-digest':
        awaySince = undefined;
        stampActive(true);
        break;
      case 'clear-read':
        for (const e of entriesNow().filter((x) => x.read)) svc?.clear(e.id);
        break;
      case 'clear-all':
        svc?.clearAll();
        nSelected = undefined;
        notifFocus = undefined;
        break;
      case 'open':
        trayOpen = false;
        if (await focusPoEntry(m.entry)) return;
        await focusEntry(m.entry);
        return;
      case 'select':
        if (await focusPoEntry(m.entry)) return;
        await focusEntry(m.entry);
        return;
      case 'action': {
        // A tray line's one action. `focus`: the item itself, where the real control is (a merge stays the person's click there). Otherwise the entry's own
        // quick action, in the background, through the service (it marks the line read and raises its own follow-up).
        if (m.data === 'focus') {
          trayOpen = false;
          if (await focusPoEntry(m.entry)) return;
          await focusEntry(m.entry);
          return;
        }
        if (m.entry && m.data) svc?.activate(m.entry, m.data);
        break;
      }
      default:
        return;
    }
    schedule();
  };

  const iconFilesNow = iconFiles(context.extensionUri.fsPath, context.globalStorageUri.fsPath);
  const iconPair = { light: vscode.Uri.file(iconFilesNow.light), dark: vscode.Uri.file(iconFilesNow.dark) };
  let editorTab: vscode.WebviewPanel | undefined;
  /** The side view's page has the keyboard focus (it posts `page-focus`); a tab knows it by itself. */
  let pageFocused = false;
  const openIn = (): 'sidebar' | 'editor' => cockpitHome(vscode.workspace.getConfiguration('jobs').inspect('cockpit.openIn'));
  // The cockpit tab replaces VS Code's Welcome page: closed when the tab opens, and when Welcome shows up late during start-up.
  const startedAt = Date.now();
  const closeWelcome = (tabs: readonly vscode.Tab[]): void => {
    const welcome = tabs.filter((t) => isWelcomeTab(t));
    if (welcome.length) void Promise.resolve(vscode.window.tabGroups.close(welcome, true)).catch((err: unknown) => trace(`[jobs-cockpit] the Welcome tab could not be closed: ${msg(err)}`));
  };
  /** The side view is shown (it resolves, then attaches itself); false when this VS Code cannot show it. */
  const revealSide = async (): Promise<boolean> => {
    try {
      await vscode.commands.executeCommand(`${SIDE_VIEW}.focus`);
      return true;
    } catch {
      return false;
    }
  };
  /** Everything a surface needs, the same for the tab and the side view: the page, the polls, the focus tracking, the messages. */
  const attach = (surface: Surface, events: { onVisibility(cb: () => void): vscode.Disposable; onDispose(cb: () => void): vscode.Disposable }): void => {
    {
      const created = surface;
      panel = created;
      seedFromCache();
      rebuildQueue();
      const first = viewState();
      const firstFlow = flowPage(first);
      created.webview.html = renderCockpit(firstFlow ? { ...first, po: { queue: '', focus: firstFlow, wide: true } } : first, uiOptionsFor(created.webview));
      last = undefined;
      let poll: ReturnType<typeof setInterval> | undefined;
      let itsmPoll: ReturnType<typeof setInterval> | undefined;
      const startPolling = (): void => {
        if (poll) return;
        void readTop();
        poll = setInterval(() => void readTop(), POLL_MS);
        // In Dev the feed engine's poll drives ITSM (onInboxPoll); in PO it is silent, so ITSM has its own slow timer there.
        itsmPoll = setInterval(() => (isDevMode(currentMode()) ? undefined : (void itsmRefresh.trigger('timer'), void budgetRefresh.trigger('timer'))), ITSM_PO_POLL_MS);
      };
      const stopPolling = (): void => {
        if (poll) clearInterval(poll);
        poll = undefined;
        if (itsmPoll) clearInterval(itsmPoll);
        itsmPoll = undefined;
      };
      startPolling();
      const subs: vscode.Disposable[] = [
        events.onVisibility(() => {
          if (created.visible && created.active) noteReturned();
          else stampActive(true);
          if (created.visible) {
            startPolling();
            void prsRefresh.trigger('focus');
            void ticketsRefresh.trigger('focus');
            void itsmRefresh.trigger('focus');
            void budgetRefresh.trigger('focus');
          } else {
            stopPolling();
            tellWaiting(asks, () => void vscode.commands.executeCommand('jobs.openCockpit'));
            notifyCockpitHidden('hidden'); // A plan question waiting on the card gets a Needs you toast (B3); only a closed cockpit raises the popup
          }
        }),
        vscode.window.onDidChangeWindowState((w) => {
          if (w.focused && created.visible && created.active) noteReturned();
          else if (!w.focused) stampActive(true);
          if (w.focused && created.visible) {
            void prsRefresh.trigger('focus');
            void ticketsRefresh.trigger('focus');
            void itsmRefresh.trigger('focus');
            void budgetRefresh.trigger('focus');
          }
        }),
        ledger.onChange(() => schedule()),
        marks.onChange(() => schedule()),
        // B3: the budget bar redraws when the portal (or J.O.B.S's own record) gives a new figure.
        { dispose: getBudgetHub()?.onChange(() => schedule()) ?? (() => undefined) },
        vscode.lm.onDidChangeChatModels(() => void checkClaude()),
      ];
      void checkClaude();
      noteReturned();
      events.onDispose(() => {
        notifyCockpitHidden('closed');
        stampActive(true);
        trayOpen = false;
        stopPolling();
        for (const s of subs) s.dispose();
        if (panel === created) panel = undefined;
        last = undefined;
        // a question the page was holding is asked again where the person can answer it
        if (asks.count) asks.handOver(askNative);
      });
      created.webview.onDidReceiveMessage((m: { type?: string; id?: string; act?: string; data?: string; filter?: string; query?: string; phase?: string; text?: string; flag?: boolean; headSha?: string; op?: string; entry?: string; item?: string; how?: string; x?: number; y?: number; seq?: number }) => {
        // S1: in PO mode the PO surface answers the clicks that are its own (a row, Refresh, its tabs and buttons); the rest is Dev's, unchanged.
        const p = po();
        if (p && routePo(p, m)) return;
        switch (m.type) {
          // An answer to a question asked in the page (pageAsk.ts)
          case 'ask': {
            const a = m as { id?: unknown; op?: unknown; value?: unknown; ids?: unknown };
            asks.answer(String(a.id ?? ''), String(a.op ?? ''), typeof a.value === 'string' ? a.value : undefined, Array.isArray(a.ids) ? a.ids.filter((x): x is string => typeof x === 'string').slice(0, 200) : undefined);
            break;
          }
          case 'page-focus':
            pageFocused = (m as { on?: unknown }).on === true;
            if (pageFocused) noteReturned();
            else stampActive(true);
            break;
          case 'ready':
            schedule();
            break;
          case 'flow-at':
            if (flow.shown() && typeof m.id === 'string') selected = m.id;
            break;
          case 'select':
            void select(m.id, { fromPage: true });
            break;
          // Ctrl/Cmd-click or Shift-click on a row, Esc on a selection, the right-click menu of a row, an action run on every selected row
          case 'select-more':
            if (m.how === 'toggle' || m.how === 'range') void pickRows(m.id, m.how);
            break;
          case 'select-clear':
            multi = [];
            selected = undefined;
            schedule();
            break;
          case 'row-menu':
            void openRowMenu(m.id, Number(m.x) || 0, Number(m.y) || 0, m.seq).catch((err: unknown) => trace(`[jobs-cockpit] the row menu could not be built: ${msg(err)}`));
            break;
          case 'bulk':
            void runBulkAct(m.act).catch((err: unknown) => ((bulkRunning = false), (bulkBusy = undefined), say(`Failed: ${msg(err)}`)));
            break;
          case 'back':
            // The column switch is the page's; the selection stays. The Configuration crumb's Back also posts this: leave the sheet.
            if (config) {
              config = false;
              schedule({ resetScroll: true });
            }
            break;
          case 'notify':
            void notifyOp(m as { op?: string; entry?: string; item?: string; data?: string }).catch((err: unknown) => trace(`[jobs-cockpit] a notification action failed: ${msg(err)}`));
            break;
          case 'query':
            query = typeof m.query === 'string' ? m.query.slice(0, 600) : '';
            if (flow.shown()) flowFind(query);
            schedule();
            break;
          case 'run-command':
            void vscode.commands.executeCommand('workbench.action.quickOpen', `>${(m.text ?? '').slice(0, 200)}`);
            break;
          case 'start-click':
            void startClickAct(itemById(selected), m.phase as StartPhase);
            break;
          case 'card-choice': {
            // A choice on a card that is no J.O.B.S question (those are recorded by the registry when answered), for RLCD's calibration
            const c = m as unknown as { id?: unknown; q?: unknown; options?: unknown; chosen?: unknown; act?: unknown };
            // The item the card was drawn with, not the selection at click time; a card whose item is gone logs nothing
            const it = itemById(typeof c.id === 'string' && c.id ? c.id : selected);
            const actName = typeof c.act === 'string' ? c.act : '';
            if (!it || /^(gate-|q-)/.test(actName) || !Array.isArray(c.options) || !Array.isArray(c.chosen)) break;
            const options = (c.options as unknown[]).flatMap((o) => (o && typeof o === 'object' && typeof (o as { id?: unknown }).id === 'string' ? [{ id: (o as { id: string }).id, label: String((o as { label?: unknown }).label ?? ''), recommended: (o as { recommended?: unknown }).recommended === true }] : []));
            const rec = cardDecisionOf({ key: it.ref.key ?? it.id, state: it.stateId, question: typeof c.q === 'string' ? c.q : it.state, context: it.reason, options, chosen: (c.chosen as unknown[]).filter((x): x is string => typeof x === 'string'), now: Date.now() });
            if (rec) decisionLog()?.append(rec);
            break;
          }
          case 'merge-click': {
            // THE explicit click: the only place a MergeClick is made. The head commit is the one the page displayed.
            const it = itemById(selected);
            const row = it ? prRowOf(it) : undefined;
            if (!it || !row || m.id !== `${row.repo}#${row.number}` || typeof m.headSha !== 'string' || m.headSha === '') break;
            void mergeShown(it, row, m.headSha).then((out) => say(out.message));
            break;
          }
          case 'merge-all-click': {
            // one click merges every PR of the ticket that is ready. Each is its own MergeClick with the head commit the page displayed,
            // read again and checked again right before its merge (MergeControl.merge); one confirmation lists them first.
            const it = itemById(selected);
            if (!it || it.kind !== 'prgroup' || typeof m.data !== 'string') break;
            const ready = new Map(groupWork(it).toMerge.map((c) => [`${c.ref.repo}#${c.ref.number}`, c]));
            const picks = m.data.split(/\s+/).flatMap((tok) => {
              const at = tok.lastIndexOf('@');
              const id = tok.slice(0, at);
              const sha = tok.slice(at + 1);
              const c = ready.get(id);
              const row = c ? prRowOf(c) : undefined;
              return at > 0 && sha && c && row ? [{ c, row, sha }] : [];
            });
            if (!picks.length) {
              say('None of these pull requests is ready to merge any more.');
              break;
            }
            const go = `Merge ${picks.length}`;
            void askYes(`Merge ${picks.length} pull request${picks.length === 1 ? '' : 's'} of ${it.key}?`, `${picks.map((p) => `${p.row.repo}#${p.row.number} ${p.row.title}`).join('\n')}\n\nEach is read again and merged only if it can still be merged.`, go, it.key).then(async (yes) => {
              const picked = yes ? go : undefined;
              if (picked !== go) return say('Nothing was merged.');
              const done: string[] = [];
              const not: string[] = [];
              for (const p of picks) {
                const out = await mergeCtl.merge(mergeClickFromUi({ repo: p.row.repo, number: p.row.number, headSha: p.sha }, Date.now()), p.row);
                if (out.status === 'merged') {
                  done.push(p.c.key);
                  held.set(p.c.id, { item: p.c, row: p.row });
                } else not.push(`${p.c.key}: ${out.message}`);
              }
              if (done.length) {
                worktreeCleanup.afterMerge(it.key);
                if (it.key) void testingHost()?.offerProof(it.key, shared.jira);
              }
              void prsRefresh.trigger('manual');
              say(`${done.length ? `Merged ${done.join(', ')}.` : 'Nothing was merged.'}${not.length ? ` Not merged: ${not.join('; ')}` : ''}`);
            });
            break;
          }
          case 'done-publish': {
            const it = itemById(selected);
            if (it && m.id === it.id && typeof m.text === 'string') void mergeCtl.publish(it.id, m.text.slice(0, 2000)).then((out) => say(out.message));
            break;
          }
          case 'act':
            if (typeof m.act === 'string') void act(m.act, typeof m.data === 'string' ? m.data : undefined, typeof m.text === 'string' ? m.text : undefined).catch((err: unknown) => say(`Failed: ${msg(err)}`));
            break;
          default:
            break;
        }
      });
    }
  };

  /** The editor tab (`jobs.cockpit.openIn: editor`, or a VS Code that cannot show the side view). */
  const openTab = (): void => {
    const fonts = fontFolderUri();
    const created = vscode.window.createWebviewPanel(VIEW_TYPE, 'J.O.B.S', vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true, ...(fonts ? { localResourceRoots: [fonts] } : {}) });
    created.iconPath = iconPair;
    editorTab = created;
    created.onDidDispose(() => {
      if (editorTab === created) editorTab = undefined;
    });
    closeWelcome(vscode.window.tabGroups.all.flatMap((g) => g.tabs));
    attach(tabSurface(created), { onVisibility: (cb) => created.onDidChangeViewState(cb), onDispose: (cb) => created.onDidDispose(cb) });
  };

  const open = async (arg?: OpenArg): Promise<void> => {
    if (panel) panel.reveal();
    else if (openIn() === 'editor' || !(await revealSide())) openTab();
    seedFromCache();
    void prsRefresh.trigger('open');
    void ticketsRefresh.trigger('open');
    void itsmRefresh.trigger('open');
    void budgetRefresh.trigger('open');
    if (arg?.config) {
      config = true;
      schedule({ resetScroll: true });
    }
    // The bell's status item opens the tray; `jobs.notifications.open` (and the old Notifications panel's link) opens the whole view.
    if (arg?.tray) {
      trayOpen = true;
      config = false;
      schedule();
    }
    if (arg?.notifications) {
      whole = true;
      trayOpen = false;
      config = false;
      nSelected = undefined;
      notifFocus = undefined;
      schedule({ resetScroll: true });
    }
    if (arg?.filter) {
      filter = arg.filter;
      whole = false;
      config = false;
      schedule({ resetScroll: true });
    }
    if (arg?.refresh) {
      branchScanAt = 0;
      void prsRefresh.trigger('manual');
      void ticketsRefresh.trigger('manual');
      void itsmRefresh.trigger('manual');
    }
    if (arg && !arg.config && !arg.tray && !arg.notifications) {
      const wanted = arg.id ?? (arg.repo && arg.number !== undefined ? `${arg.repo}#${arg.number}` : arg.key);
      rebuildQueue();
      // A PR of a ticket that is a collapsed item lands on the collapsed item (one record per ticket); a leaving `repo` may carry the host.
      const grouped = drawnItems();
      const hit = wanted
        ? (arg.repo && arg.number !== undefined ? itemFor({ item: `${arg.repo}#${arg.number}` } as never, grouped) : undefined) ??
          queue.items.find((i) => i.id === wanted || i.ref.key === wanted) ??
          (arg.key ? grouped.find((i) => i.kind === 'prgroup' && i.key.toUpperCase() === arg.key!.toUpperCase()) : undefined)
        : undefined;
      if (hit) {
        whole = false;
        await select(hit.id);
      }
    }
    schedule();
  };

  contributeReload({
    viewers: [{ reset: () => (prsRefresh.reset(), ticketsRefresh.reset(), itsmRefresh.reset()), refresh: () => void (panel && (prsRefresh.trigger('manual'), ticketsRefresh.trigger('manual'), itsmRefresh.trigger('manual'))), redraw: () => schedule() }],
  });
  context.subscriptions.push(
    // S0: back in Dev with the cockpit open, the PR and ticket reads start now (in PO mode they were not made).
    modeChanges.on((m) => {
      if (isDevMode(m) && panel) {
        void prsRefresh.trigger('open');
        void ticketsRefresh.trigger('open');
        void itsmRefresh.trigger('open');
        void budgetRefresh.trigger('open');
      }
    }),
    // A switch made anywhere (the palette, another window, a hand-off) redraws the cockpit in its mode at once.
    modeChanges.on((m) => {
      if (m === 'po' || m === 'dev') {
        modeCache = m;
        top = { ...top, mode: m };
      }
      if (panel) void readTop().then(() => schedule());
    }),
    // S1: the Overview's counts are read when PO mode opens (kept for a few minutes after, po/cockpit/counts.ts).
    modeChanges.on((m) => void (m === 'po' && panel && po()?.loadCounts())),
    { dispose: () => timer && clearTimeout(timer) },
    { dispose: () => (setWorkLedger(undefined), setStartControl(undefined), setCriteriaMarks(undefined), setItsmToolPorts(undefined)) },
    vscode.commands.registerCommand('jobs.openCockpit', (arg?: OpenArg) => open(arg).catch((err: unknown) => console.log(`[jobs-cockpit] open failed: ${msg(err)}`))),
    vscode.commands.registerCommand('jobs.cockpit.attachPr', async (arg?: { key?: string; repo?: string; number?: number; linkInJira?: boolean }) => (arg?.key && arg.repo && arg.number ? attachPrAct({ key: arg.key, repo: arg.repo, number: arg.number, ...(arg.linkInJira ? { linkInJira: true } : {}) }) : { ok: false, linked: false, message: 'Needs key, repo and number.' })),
    vscode.commands.registerCommand('jobs.cockpit.select', (arg?: OpenArg) => open(arg ?? {}).catch((err: unknown) => console.log(`[jobs-cockpit] select failed: ${msg(err)}`))),
    vscode.commands.registerCommand('jobs.itsm.create', (arg?: { jira?: string }) => createItsmTicket(arg?.jira).catch((err: unknown) => console.log(`[jobs-cockpit] create ITSM ticket failed: ${msg(err)}`))),
    vscode.commands.registerCommand('jobs.openHome', () => open().catch((err: unknown) => console.log(`[jobs-cockpit] open failed: ${msg(err)}`))),
    vscode.commands.registerCommand('jobs.openPipeline', () => open().catch((err: unknown) => console.log(`[jobs-cockpit] open failed: ${msg(err)}`))),
    vscode.commands.registerCommand('jobs.cockpit.focusCommand', async () => {
      if (!panel) await open();
      else panel.reveal();
      void panel?.webview.postMessage({ type: 'focus-command' });
    }),
    vscode.window.registerWebviewViewProvider(
      SIDE_VIEW,
      {
        resolveWebviewView: (view) => {
          const fonts = fontFolderUri();
          view.webview.options = { enableScripts: true, ...(fonts ? { localResourceRoots: [fonts] } : {}) };
          if (openIn() === 'editor') {
            // The person keeps the cockpit in an editor tab: the icon still opens it.
            view.webview.html = launcherHtml(view.webview.cspSource);
            view.webview.onDidReceiveMessage(() => void open());
            return;
          }
          editorTab?.dispose(); // one cockpit at a time: the side view takes over from a tab
          pageFocused = false;
          attach(sideSurface(view, () => pageFocused), { onVisibility: (cb) => view.onDidChangeVisibility(cb), onDispose: (cb) => view.onDidDispose(cb) });
          schedule();
        },
      },
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.window.tabGroups.onDidChangeTabs((e) => {
      if (editorTab && Date.now() - startedAt < 20_000) closeWelcome(e.opened);
    }),
    vscode.window.onDidChangeActiveColorTheme(() => schedule()),
    onNotifyChanged(() => schedule()), // a new notification, a read, a clear: the bell, the tray, the whole view and the row dots follow
    { dispose: () => (setCockpitFocus(undefined), setCockpitVisible(undefined), setPageAsks(undefined)) },
  );
  setCockpitVisible(() => !!panel && panel.visible);
  setCockpitFocus(inFront); // while the cockpit is in front, nothing toasts (notify/service.ts)
  void renderConfig;
  void EXPANSION;
  return { open, ledger, start };
}

/** An ITSM record opened from the boards: the PO crumb ("← All boards / TASK0016733") as the first line of its focus, where a PO ticket has it. */
function itsmWithCrumb(html: string, back: string, key: string): string {
  const crumb = `<div class="u-row"><div class="crumb"><button type="button" class="act ghost small" data-act="back">← ${esc(back)}</button>${key ? `<span>/</span><span class="here">${esc(key)}</span>` : ''}</div></div>`;
  return /^<article class="focus[^>]*>/.test(html) ? html.replace(/^(<article class="focus[^>]*>)/, `$1${crumb}`) : `${crumb}${html}`;
}
