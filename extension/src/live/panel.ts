// Production wiring for `J.O.B.S: Run ticket` and the record pause/resume
// commands (the design notes B8). Builds the real (Node/vscode-backed) ports
// and hands them to the vscode-free LiveRunEngine. Never imported by a test —
// same split as decide/panel.ts vs decide/engine.ts.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { configuredRepo, liveSettings } from './liveSettingsVscode.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { readCodeWrittenBy, readContextMaxChars, readRouting } from './settings.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { notifyIncidentReportReady } from '../incident/panel.js';
import { openDecidePanel, refreshDecisions } from '../decide/panel.js';
import type { SidecarManager } from '../sidecarManager.js';
import { NodeCommandRunner, NodeFsPort } from '../wizard/nodePorts.js';
import { VsCodeSecretInputPort, vscodeAtlassianOptions } from '../wizard/vscodePorts.js';
import { GuardedRunner } from './allowList.js';
import { loadAtlassianConfig } from './atlassianConfig.js';
import { CodingAgentProbe, GhCodingAgent, type ProbeRecord } from './codingAgent.js';
import { GhGitInspector } from './gitInspector.js';
import { LIVE_METHODS } from './handlers.js';
import { SidecarStopCheck, TimerSleeper } from './nodePorts.js';
import { vsCodeRlcdSettings } from '../rlcd/vscodePorts.js';
import { LiveRunEngine, type RunUi } from './runEngine.js';
import { vsCodeDefaultHost } from '../githubHostVscode.js';
import { AcceptanceFieldResolver } from './acceptanceField.js';
import { GhRepoResolver, JiraTicketSource } from './ticketSource.js';
import { vsCodeJira } from '../jira/vscodeJira.js';
import { askText } from '../cockpit/pageAskVscode.js';

class VsCodeRunUi implements RunUi {
  constructor(private readonly context: vscode.ExtensionContext) {}

  askTicketKey(): Promise<string | undefined> {
    return askText('J.O.B.S: Run ticket', { prompt: 'Ticket key (for example ABC-123)' });
  }

  withProgress<T>(title: string, task: (report: (message: string) => void) => Promise<T>): Promise<T> {
    return Promise.resolve(
      vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title, cancellable: false }, (progress) =>
        task((message) => progress.report({ message })),
      ),
    );
  }

  info(message: string, action?: { label: string; run: () => void }): void {
    void vscode.window.showInformationMessage(message, ...(action ? [action.label] : [])).then((picked) => {
      if (action && picked === action.label) action.run();
    });
  }

  warn(message: string): void {
    void vscode.window.showWarningMessage(message);
  }

  error(message: string): void {
    void vscode.window.showErrorMessage(message);
  }

  decisionWaiting(): void {
    void refreshDecisions().then(() => openDecidePanel());
  }

  incidentReady(reportPath: string): void {
    void notifyIncidentReportReady(this.context, reportPath);
  }

  openUrl(url: string): void {
    void vscode.env.openExternal(vscode.Uri.parse(url));
  }
}

/** Registers `jobs.runTicket`, builds the live ports, and attaches the
 * sidecar->extension handlers the Rust pipeline calls back into. */
export function registerLiveRun(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  getDegraded: () => DegradedMonitor | undefined,
): LiveRunEngine {
  const storageDir = context.globalStorageUri.fsPath;
  const runner = new GuardedRunner(new NodeCommandRunner());
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const acceptanceFieldSetting = () => vscode.workspace.getConfiguration('jobs').get<string>('jira.acceptanceCriteriaField');

  const jira = vsCodeJira(context, (line) => console.log(line));

  const engine = new LiveRunEngine({
    sidecar,
    degraded: getDegraded,
    ui: new VsCodeRunUi(context),
    storagePath: storageDir,
    tickets: new JiraTicketSource(jira, new GhRepoResolver(runner, cwd, configuredRepo, vsCodeDefaultHost()), new AcceptanceFieldResolver(jira, acceptanceFieldSetting)),
    agent: new GhCodingAgent(runner, new TimerSleeper(), new SidecarStopCheck(sidecar), {
      // J1: nothing is assigned before the host is asked who can be; the answer is kept for an hour.
      probe: new CodingAgentProbe(runner, {
        get: (key) => context.globalState.get<ProbeRecord>(`jobs.codingAgentProbe.${key}`),
        set: (key, record) => void context.globalState.update(`jobs.codingAgentProbe.${key}`, record),
      }),
      pollIntervalMs: () => {
        const s = liveSettings.agentPollSeconds();
        return s ? s * 1000 : undefined;
      },
    }),
    git: new GhGitInspector(runner),
    agentMaxWaitMinutes: () => liveSettings.agentMaxWaitMinutes(),
    agentPollIntervalSeconds: () => liveSettings.agentPollSeconds(),
    budget: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
    routing: readRouting,
    localDecisions: () => vsCodeRlcdSettings.enabled(),
    codeWrittenBy: readCodeWrittenBy,
    // A pipeline run: the writer works on the ticket branch and commits after an approval popup.
    localDeveloper: async (ticketKey) => {
      await vscode.commands.executeCommand('jobs.devAgent', { ticketKey, pipeline: true });
    },
  });

  for (const method of LIVE_METHODS) {
    sidecar.onSidecarRequest(method, engine.handlers[method]);
  }

  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.runTicket', () => {
      engine.runTicket().catch((err: unknown) => {
        console.log(`[jobs-live] run ticket failed — ${err instanceof Error ? err.message : String(err)}`);
      });
    }),
  );
  return engine;
}
