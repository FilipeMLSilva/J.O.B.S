import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { formatStatusMessage } from './status.js';
import { createSidecarManager } from './bridge.js';
import { SidecarSpawnError, type SidecarManager } from './sidecarManager.js';
import { looksLikeGatekeeperBlock } from './firstRun/firstRun.js';
import { openWizardPanel } from './wizard/wizardPanel.js';
import { registerSettings } from './wizard/settingsPanel.js';
import { wireHardlinesSetting } from './hardlines/vscodeSetting.js';
import { wireTeams } from './jira/teamVscode.js';
import { setSecretStorage } from './wizard/vscodePorts.js';
import { vsCodeProjectMap } from './projects/vscodeProjects.js';
import { setModelMemory } from './modelSelection.js';
import { startRecordCapture } from './record/index.js';
import { startDocsReindex } from './docs/index.js';
import { startAuditExport } from './audit/index.js';
import { startAgentsmd } from './agentsmd/index.js';
import { startHealth } from './health/index.js';
import { startTesting } from './testing/vscode.js';
import { startBudget } from './budget/index.js';
import { startPlanView } from './plan/index.js';
import { startRlcdView } from './rlcd/index.js';
import { startFleetView } from './fleet/index.js';
import { getDecideEngine, openDecidePanel, refreshDecisions } from './decide/panel.js';
import { notifyIncidentReportReady, openIncidentReportsFolder } from './incident/panel.js';
import { IncidentReporter } from './incident/reporter.js';
import { guardSidecar } from './resilience/sidecarGuard.js';
import { setResilienceSink, sidecarSink } from './resilience/report.js';
import { sharePace } from './pace/shared.js';
import { startControl } from './control/panel.js';
import { startDegradedMonitor } from './degraded/panel.js';
import type { DegradedMonitor } from './degraded/monitor.js';
import { registerAdHoc } from './adhoc/panel.js';
import { registerViewers } from './viewers/panel.js';
import { registerCockpit } from './cockpit/panel.js';
import { registerAcceptance } from './acceptance/acceptanceVscode.js';
import { registerAbout } from './cockpit/about.js';
import { registerChatSwitch } from './chats/switchVscode.js';
import { registerNewTopic } from './chats/newTopic.js';
import { registerLiveReload } from './live/reloadVscode.js';
import { registerServiceNow } from './servicenow/vscodeServiceNow.js';
import { feedItemState, registerInbox } from './inbox/panel.js';
import { registerAutonomy } from './autonomy/register.js';
import { quietVsCodeNotifications, registerNotify } from './notify/register.js';
import { registerResearch } from './research/index.js';
import { registerLmTools } from './lmtools/register.js';
import { registerPoActions } from './po/actions/register.js';
import { registerChat } from './chat/register.js';
import { registerContext } from './context/register.js';
import { registerOpenHandoff } from './handoff/register.js';
import { EXTENSION_VERSION } from './version.js';
import { handOverStorage, handoverMessage } from './handover/oldInstall.js';
import { isLiveNow, registerExpose, whenExposeSettled } from './expose/index.js';
import { registerRoster } from './roster/register.js';
import { RETIRED_KEY, retireAgentCopies, retiredMessage } from './chats/retireAgentCopies.js';
import { registerStandup } from './standup/index.js';
import { registerLearn } from './learn/index.js';
import { registerAutomations } from './automations/panel.js';
import { registerLiveRun } from './live/panel.js';
import { registerRecordContracts } from './contracts/register.js';
import { registerRefineStory } from './po/panel.js';
import { isSetupCompleted, markSetupCompleted } from './firstRun/firstRun.js';
import { AUTO_ALLOW_KEY, CHAT_PERMISSIONS_SETTING, CHAT_PERMISSIONS_VALUE, shouldAutoAllow } from './wizard/chatPermissionsStep.js';
import { syncTerminalGuard, watchTerminalGuardMode } from './terminalGuard/vscodeGuard.js';
import { startFirstRun } from './firstRun/index.js';
import { startStaleCheck } from './staleWiring.js';
import { setUiAssets } from './ui/assets.js';
import { RecordPauseController } from './record/pauseController.js';
import { getModeEngine, refreshModeStatusBar, runToggleModeCommand } from './mode/statusBar.js';
import { registerDefaultAgent } from './chats/defaultAgentVscode.js';
import { startStartupMarks } from './startupVscode.js';
import { recordLoadedBuild, reportManifestDrift } from './loadedBuildVscode.js';
import { loadedBuild, buildLine } from './loadedBuild.js';
import { wireKeychainMirror } from './secrets/keychainMirrorVscode.js';

let sidecar: SidecarManager | undefined;

/** Once per install, J.O.B.S's own earlier copies of its Dev and PO agents leave `~/.copilot/agents` (moved to `.bak`; chats/retireAgentCopies.ts). */
function retireOwnAgentCopies(context: vscode.ExtensionContext): void {
  if (context.globalState.get<boolean>(RETIRED_KEY) === true) return;
  const moved = retireAgentCopies(
    [nodePath.join(os.homedir(), '.copilot', 'agents')],
    {
      readFile: (f) => {
        try {
          return fs.readFileSync(f, 'utf8');
        } catch {
          return undefined;
        }
      },
      rename: (from, to) => fs.renameSync(from, to),
    },
    nodePath.join,
    Date.now(),
    (line) => console.log(line),
  );
  void context.globalState.update(RETIRED_KEY, true);
  if (!moved.length) return;
  const note = retiredMessage(moved);
  console.log(`[jobs-agents] ${note}`);
  void vscode.window.showInformationMessage(`J.O.B.S: ${note}`);
}
/** Once setup is complete, Copilot Chat's permission level is Allow all, set once when the person has no value of their own. */
async function autoAllowAfterSetup(context: vscode.ExtensionContext): Promise<void> {
  const i = vscode.workspace.getConfiguration().inspect(CHAT_PERMISSIONS_SETTING);
  const personValue = i?.workspaceFolderValue ?? i?.workspaceValue ?? i?.globalValue;
  if (!shouldAutoAllow({ setupCompleted: isSetupCompleted(context.globalState), alreadyApplied: context.globalState.get<boolean>(AUTO_ALLOW_KEY) === true, personValue })) return;
  try {
    await vscode.workspace.getConfiguration().update(CHAT_PERMISSIONS_SETTING, CHAT_PERMISSIONS_VALUE.allowAll, vscode.ConfigurationTarget.Global);
    await context.globalState.update(AUTO_ALLOW_KEY, true);
    console.log(`[jobs-setup] chat permissions: ${CHAT_PERMISSIONS_SETTING} set to "${CHAT_PERMISSIONS_VALUE.allowAll}" (Allow all), user settings, after setup`);
    void vscode.window.showInformationMessage('J.O.B.S: setup is complete, so new Copilot chats start with Allow all. Choose Interactive in the chat at any time; J.O.B.S will not change it back.');
  } catch (err) {
    console.log(`[jobs-setup] chat permissions could not be set: ${err instanceof Error ? err.message : String(err)}`);
  }
}
/** B7b: once setup is complete the terminal guard hook is installed or refreshed (user scope), probed, and a Needs you note raised when it cannot be confirmed. */
function guardAfterSetup(context: vscode.ExtensionContext): void {
  if (!isSetupCompleted(context.globalState)) return;
  try {
    syncTerminalGuard(context);
  } catch (err) {
    console.log(`[jobs-guard] terminal guard could not be installed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
let degraded: DegradedMonitor | undefined;

export function activate(context: vscode.ExtensionContext): void {
  // FIRST of all (everything below reads or writes the global storage): the publisher changed (undefined_publisher, the previous publisher id, now the new publisher id), so this
  // install's storage is a new, empty folder. Copy the newest previous install's into it (never a move, never over existing state) and say so once. See
  // handover/oldInstall.ts. The start-up marks write into it, so they come after.
  const handover = handOverStorage(context.globalStorageUri.fsPath);
  quietVsCodeNotifications(context); // Before anything can raise one: VS Code notifications from J.O.B.S go to its bell unless switched on
  const mark = startStartupMarks(context); // Where start-up time goes, in the "J.O.B.S" output channel and startup.jsonl (shown by the Health report).
  recordLoadedBuild(context); // Which bundle is loaded, shipped or live.
  const handoverNote = handoverMessage(handover);
  if (handoverNote) void vscode.window.showInformationMessage(handoverNote, 'Open the Setup Wizard').then((pick) => (pick ? vscode.commands.executeCommand('jobs.openWizard') : undefined));
  setUiAssets(context); // C7: where the shared webview stylesheet finds its bundled fonts.
  setModelMemory(context.globalState);
  setSecretStorage(context.secrets); // the Atlassian token lives here, never in a file or a webview.
  wireKeychainMirror(context); // The Jira, Confluence and GitHub tokens survive a reinstall or a new publisher id (secrets/keychainMirror.ts).
  vsCodeProjectMap(); // Which Jira, Confluence and repositories each project uses (Alpha and Beta side by side).
  wireHardlinesSetting(); // `jobs.rules.warn` (Enforce / Warn per rule); the floor is never reached by it.
  wireTeams(context); // The Plans team of every ticket J.O.B.S creates (`jobs.jira.teams`, learned, or the project's sister tickets).
  const showStatus = vscode.commands.registerCommand('jobs.showStatus', () => {
    vscode.window.showInformationMessage(formatStatusMessage(new Date(), { version: EXTENSION_VERSION, sidecar: sidecar?.currentState ?? 'stopped', live: isLiveNow(), ...(loadedBuild() ? { build: buildLine(loadedBuild()!.build) } : {}) }));
  });
  context.subscriptions.push(showStatus);

  const checkStale = startStaleCheck(context); // a reinstalled VSIX needs a window reload to take effect.
  const openWizard = vscode.commands.registerCommand('jobs.openWizard', () => {
    checkStale();
    openWizardPanel(context, () => sidecar, () => {
      void markSetupCompleted(context.globalState).then(() => {
        guardAfterSetup(context);
        return autoAllowAfterSetup(context);
      });
    });
  });
  context.subscriptions.push(openWizard);
  registerSettings(context); // C12: `J.O.B.S: Settings`, every jobs.* setting on one page.
  // First run: the wizard opens by itself once, plus `Get started` / checklist / known limitations.
  startFirstRun(context, () => void vscode.commands.executeCommand('jobs.openWizard'));

  const openDecide = vscode.commands.registerCommand('jobs.openDecide', () => {
    openDecidePanel();
  });
  context.subscriptions.push(openDecide);

  const openIncidentReports = vscode.commands.registerCommand('jobs.openIncidentReports', () => {
    openIncidentReportsFolder(context).catch((err: unknown) => {
      console.log(`[jobs-incident] open incident reports failed — ${err instanceof Error ? err.message : String(err)}`);
    });
  });
  context.subscriptions.push(openIncidentReports);
  registerRecordContracts(context); // `J.O.B.S: Record contracts`: read-only probes, scrubbed, reviewed, saved to carry home.

  const toggleMode = vscode.commands.registerCommand('jobs.toggleMode', (target?: unknown) => {
    // Switching mode is a sidecar round trip: while degraded, refuse cleanly
    // rather than queueing behind a sidecar that is not answering.
    const refusal = degraded?.refusalFor(['sidecar']);
    if (refusal) {
      void vscode.window.showWarningMessage(refusal);
      return;
    }
    // The promise is returned, so a caller (the cockpit's Dev/PO switch) can wait for the switch itself instead of reading the old mode back
    return runToggleModeCommand(target).catch((err: unknown) => {
      console.log(`[jobs-mode] toggle failed — ${err instanceof Error ? err.message : String(err)}`);
    });
  });
  context.subscriptions.push(toggleMode);

  mark('before-sidecar-start');
  sidecar = guardSidecar(createSidecarManager(context)); // retry a re-askable request after a restart, cap a crash loop, time out a hang (resilience/sidecarGuard.ts)
  sidecar.start().catch((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    // On a Mac the bridge's onSpawnProblem already pointed at the walkthrough's Mac step.
    if (err instanceof SidecarSpawnError && looksLikeGatekeeperBlock(process.platform, err.problem)) {
      return;
    }
    vscode.window.showErrorMessage(`J.O.B.S: sidecar failed to start — ${message}`);
  });
  mark('sidecar-start-called');
  let sidecarReadyMarked = false;
  sidecar.onStateChanged((state) => {
    if (state === 'ready' && !sidecarReadyMarked) {
      sidecarReadyMarked = true;
      mark('sidecar-ready');
    }
  });
  sharePace(context.globalStorageUri.fsPath); // A limit one window met holds in all of them
  setResilienceSink(sidecarSink(sidecar, context.globalStorageUri.fsPath, (m) => console.log(`[jobs-resilience] ${m}`), (p) => console.log(`[jobs-resilience] recovery report written: ${p}`))); // every retry, route and fallback leaves a report
  const control = startControl(context, sidecar); // B2: `J.O.B.S: Stop everything` / `Resume` + status bar item.

  // B2/B7: heartbeat -> degraded banner; a crash or entering degraded mode
  // each write a sanitized incident report through the sidecar.
  const incidents = new IncidentReporter(
    sidecar,
    context.globalStorageUri.fsPath,
    (reportPath) => notifyIncidentReportReady(context, reportPath),
    (message) => console.log(`[jobs-incident] ${message}`),
    // How busy the machine was (load and the busiest processes are what starve the sidecar)
    () => `Load average ${os.loadavg().map((n) => n.toFixed(1)).join(' / ')} (1, 5, 15 min) on ${os.cpus().length} cores; free memory ${Math.round(os.freemem() / 2 ** 30)} of ${Math.round(os.totalmem() / 2 ** 30)} GB.`,
  );
  sidecar.onUnexpectedExit(() => {
    void incidents.noteSidecarCrash();
  });
  sidecar.onStateChanged((state) => {
    if (state === 'ready') incidents.noteSidecarReady();
  });
  degraded = startDegradedMonitor(context, sidecar, (next, previous) => {
    void incidents.onDegradedChange(next, previous);
  });

  retireOwnAgentCopies(context);
  mark('services-registered (control, incidents, degraded monitor, panels)');

  const recordCapture = startRecordCapture(context, sidecar);
  startDocsReindex(context, sidecar); // C10: debounced file-watcher trigger + `J.O.B.S: Re-index docs` (see extension/src/docs/).
  startAuditExport(context, sidecar); // D2: `J.O.B.S: Export audit` (see extension/src/audit/).
  startAgentsmd(context, sidecar); // D4: `J.O.B.S: Generate repo instructions` (see extension/src/agentsmd/).
  startHealth(context, sidecar); // D6: `J.O.B.S: Health report` (see extension/src/health/).
  // outward proof files are scanned for secrets by the sidecar; a failed request counts as found (fail closed)
  startTesting(context, (l) => console.log(l), async (text) => {
    try {
      return (await sidecar!.request<{ found?: boolean }>('review/scanSecrets', { diff: text })).found === true;
    } catch {
      return true;
    }
  }); // `J.O.B.S: Scan testing`, the Tests step's recipe and proof (see extension/src/testing/).
  startBudget(context, sidecar); // D5: budget status bar + `J.O.B.S: Show budget` (see extension/src/budget/).
  startPlanView(context, sidecar); // C3: `J.O.B.S: Show plan` (see extension/src/plan/).
  startRlcdView(context, sidecar); // C9: `J.O.B.S: Local decisions` + `jobs.localDecisions.enabled` (see extension/src/rlcd/).
  startFleetView(context, sidecar); // C4: `J.O.B.S: Fleet view` (see extension/src/fleet/).

  // A7 (the design notes): the decide panel's engine is built as soon as
  // the sidecar exists (it only queues `decision/init`/`decision/list`
  // calls behind the sidecar's own readiness gate, same as record's sink),
  // and refreshed once at startup so pending decisions from a previous
  // session show up — and fire their "Waiting on me" toast — without
  // waiting for the next pipeline run.
  const decide = getDecideEngine(context, sidecar);
  // The store lives in the sidecar's memory, so a restarted
  // sidecar has none. It is opened again (from the same files on disk) every time the sidecar is ready after the first.
  let decideReady = sidecar.currentState === 'ready';
  sidecar.onStateChanged((state) => {
    if (state !== 'ready') return;
    if (!decideReady) {
      decideReady = true;
      return;
    }
    decide.init(context.globalStorageUri.fsPath).catch((err: unknown) => console.log(`[jobs-decision] re-opening the decision store after a sidecar restart failed — ${err instanceof Error ? err.message : String(err)}`));
  });
  refreshDecisions().catch((err: unknown) => {
    console.log(`[jobs-decision] initial refresh failed — ${err instanceof Error ? err.message : String(err)}`);
  });

  // B1/P2: the mode status bar item is visible at all times (the design notes's Mode gate section), built and shown immediately from the
  // workspace's cached/default mode, then refreshed from the sidecar's
  // own view once it's ready — mirrors getDecideEngine/refreshDecisions'
  // own "build early, refresh once ready" shape above.
  getModeEngine(context, sidecar);
  void autoAllowAfterSetup(context); // A setup already complete gets Allow all once, too
  guardAfterSetup(context); // B7b: and the terminal guard hook is refreshed (the mode may have changed)
  watchTerminalGuardMode(context, () => isSetupCompleted(context.globalState));
  registerDefaultAgent(context); // New chats start in J.O.B.S Dev (Dev mode) or J.O.B.S PO (PO mode)
  // The sidecar's mode store must be opened (`mode/init`) before `mode/get`
  // or `mode/set` will answer; nothing did this before B8's live run needed it.
  sidecar
    .request('mode/init', { storagePath: context.globalStorageUri.fsPath })
    .then(() => refreshModeStatusBar())
    .catch((err: unknown) => {
      console.log(`[jobs-mode] initial refresh failed — ${err instanceof Error ? err.message : String(err)}`);
    });

  // B8: the production Dev path (`J.O.B.S: Run ticket`) and the record's
  // pause/resume commands.
  registerLiveRun(context, sidecar, () => degraded);
  registerRefineStory(context, sidecar, () => degraded); // P4/P5: `J.O.B.S: Refine story` (PO mode only).
  // C11: ad-hoc work promoted into the ticket pipeline, and re-keying it.
  registerAdHoc(context, sidecar, () => degraded);
  // C1/C2: the PR inbox (the live feed polls on a 10/30 minute cadence; the grouped list fetches on open and daily) and PR review (posts only after the approval popup).
  registerAutonomy(context); // H1: jobs.autonomous, its warning, the AUTONOMOUS status item (the decision is autonomy/approvals.ts)
  mark('mode-and-live-run-registered');
  registerNotify(context, { itemState: feedItemState }); // H1: the toast service, the bell and its history
  registerInbox(context, sidecar, () => degraded);
  // Stage H2: the PRs Viewer and the Ticket Viewer, on the Inbox's shared feed, board and connection; every write through the one approval port.
  const viewersReg = registerViewers(context, sidecar, () => degraded);
  registerAcceptance(context); // Stage A: `jobs.ticket.story|criteria|proposeCriteria|doubleCheck|postQuestions` (the runtime is built by the viewers).
  registerAbout(context); // Stage U5: `J.O.B.S: About`.
  // The cockpit, the one J.O.B.S screen (queue, focus, top bar). The old panels stay reachable.
  mark('inbox-and-viewers-registered');
  registerCockpit(context, sidecar, viewersReg, { readControl: () => control.refresh(), degraded: () => degraded });
  // The cockpit opens by itself once VS Code has started (it was Home's switch: `jobs.cockpit.openOnStartup`; a value set on the 2.1 `jobs.home.openOnStartup` is still read).
  if (openCockpitOnStartup()) {
    mark('cockpit-registered; opening it in 1500 ms');
    const timer = setTimeout(() => {
      mark('cockpit-open-requested');
      void vscode.commands.executeCommand('jobs.openCockpit');
    }, 1500);
    context.subscriptions.push({ dispose: () => clearTimeout(timer) });
  }
  registerLiveReload(context); // Stage L: settings, credentials, the connector and the model list apply live (no window reload).
  // C5/C6: archive search, docs status/verify/generate (cost first) and the standup + approved Jira worklog.
  registerResearch(context, sidecar, () => degraded);
  registerStandup(context, sidecar, () => degraded);
  registerServiceNow(context); // ServiceNow ITSM: `jobs.servicenow.*`, its client secret and the connection test (the terminal side is `jobs servicenow`).
  registerLearn(context, sidecar); // E6: the local record learns behaviour (see extension/src/learn/).
  registerLmTools(context, sidecar, () => degraded, () => viewersReg?.prs.actions); // E1: read-only/draft-only tools for Copilot agent mode (see extension/src/lmtools/).
  registerPoActions(context, sidecar, () => degraded); // S0: the PO action registry: `jobs.po.*` commands and the `jobs_po*` chat tools (see extension/src/po/actions/).
  registerAutomations(context, sidecar, () => degraded); // E7: `J.O.B.S: Automations` + workflow export (see extension/src/automations/).
  registerContext(context, sidecar); // Stage J: the master @jobs session, handoffs and compaction (see extension/src/context/, handoff/).
  registerChatSwitch(context); // Stage U4: click = focus + its chat (`jobs.openItemChat`), the recorded chat sessions.
  registerNewTopic(context); // Stage U4: the scope guard's "new topic?" answer.
  registerOpenHandoff(context); // Stage J item 12: `jobs.openHandoff`, a handoff in its own Copilot chat (see extension/src/handoff/chat.ts).
  registerChat(context, sidecar, () => degraded); // E8: `@jobs` in Copilot Chat + the sidebar's chat button (see extension/src/chat/).
  mark('lm-tools-and-po-actions-registered');
  registerExpose(context, sidecar); // Expose Mechanism: `~/.copilot/jobs` overrides, backup on upgrade (see extension/src/expose/).
  registerRoster(context, sidecar, whenExposeSettled); // Stage K: the Agents view, the per-repo dropdown and the blanket (see extension/src/roster/).
  mark('activate-end');
  if (isLiveNow()) reportManifestDrift(context, (line) => void vscode.window.showWarningMessage(`J.O.B.S: ${line}`)); // F2b (17.8): said once per window start.
  const recordPause = new RecordPauseController(recordCapture, {
    info: (message) => void vscode.window.showInformationMessage(message),
  });
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.pauseRecord', () => recordPause.pause()),
    vscode.commands.registerCommand('jobs.resumeRecord', () => recordPause.resume()),
  );
}

function openCockpitOnStartup(): boolean {
  const cfg = vscode.workspace.getConfiguration('jobs');
  const own = cfg.inspect<boolean>('cockpit.openOnStartup');
  const set = own?.workspaceValue ?? own?.globalValue;
  if (typeof set === 'boolean') return set;
  const old = cfg.inspect<boolean>('home.openOnStartup');
  const oldSet = old?.workspaceValue ?? old?.globalValue;
  return typeof oldSet === 'boolean' ? oldSet : true;
}

export function deactivate(): void {
  sidecar?.dispose();
  sidecar = undefined;
  degraded = undefined;
}
