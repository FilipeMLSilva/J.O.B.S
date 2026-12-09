// Production wiring for C6 (the design notes Stage C): registers
// `J.O.B.S: Standup` and `J.O.B.S: Log work`, and posts approved worklog
// entries when the decision ledger changes (an answered popup is the approval
// event). Never imported by a test, same split as review/panel.ts vs engine.ts.
// Jira is reached only through the Atlassian MCP server the setup wizard
// configured, wrapped in ProvenanceMcpCaller by JiraWorklogWriter.

import * as path from 'node:path';
import * as vscode from 'vscode';
import { askPick } from '../cockpit/pageAskVscode.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { openDecidePanel, refreshDecisions } from '../decide/panel.js';
import { loadAtlassianConfig } from '../live/atlassianConfig.js';
import type { SidecarManager } from '../sidecarManager.js';
import { vsCodeJira } from '../jira/vscodeJira.js';
import { NodeFsPort } from '../wizard/nodePorts.js';
import { VsCodeSecretInputPort, vscodeAtlassianOptions } from '../wizard/vscodePorts.js';
import { StandupEngine } from './engine.js';
import { JiraWorklogWriter } from './jiraWorklog.js';
import type { PeriodKind, StandupUi } from './ports.js';

class VsCodeStandupUi implements StandupUi {
  async pickPeriod(title: string): Promise<PeriodKind | undefined> {
    return askPick<PeriodKind>(
      title,
      [
        { label: 'Today', description: 'From midnight until now', value: 'today' },
        { label: 'Yesterday', description: 'The whole of yesterday', value: 'yesterday' },
        { label: 'Yesterday and today', description: 'From yesterday midnight until now', value: 'since-yesterday' },
      ],
      { placeholder: 'Which period?' },
    );
  }

  showMarkdown(markdown: string): void {
    void vscode.workspace.openTextDocument({ content: markdown, language: 'markdown' }).then((doc) => {
      void vscode.window.showTextDocument(doc, { preview: false });
    });
  }

  info(message: string): void {
    void vscode.window.showInformationMessage(message);
  }

  warn(message: string): void {
    void vscode.window.showWarningMessage(message);
  }

  error(message: string): void {
    void vscode.window.showErrorMessage(message);
  }

  approvalWaiting(): void {
    void refreshDecisions().then(() => openDecidePanel());
  }
}

export function registerStandup(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  getDegraded: () => DegradedMonitor | undefined,
): StandupEngine {
  const storagePath = context.globalStorageUri.fsPath;

  const engine = new StandupEngine({
    sidecar,
    degraded: getDegraded,
    ui: new VsCodeStandupUi(),
    storagePath,
    writer: new JiraWorklogWriter(vsCodeJira(context, (line) => console.log(line))),
    now: () => new Date(),
  });

  const report = (what: string) => (err: unknown) => {
    console.log(`[jobs-standup] ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
  };

  // An answered popup writes the decision ledger; that is the approval event.
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(storagePath), 'decision-ledger.jsonl'));
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const onLedgerChange = () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => void engine.postApproved().catch(report('post approved worklogs')), 500);
  };
  watcher.onDidChange(onLedgerChange);
  watcher.onDidCreate(onLedgerChange);

  context.subscriptions.push(
    watcher,
    { dispose: () => debounce && clearTimeout(debounce) },
    vscode.commands.registerCommand('jobs.standup', () => {
      engine.standup().catch(report('standup'));
    }),
    vscode.commands.registerCommand('jobs.logWork', () => {
      engine.logWork().catch(report('log work'));
    }),
  );
  return engine;
}

export { StandupEngine } from './engine.js';
