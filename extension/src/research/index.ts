// Production wiring for C5 (the design notes Stage C): registers
// `J.O.B.S: Search archive`, `J.O.B.S: Docs status` and `J.O.B.S: Generate
// docs`. Never imported by a test, same split as review/panel.ts vs engine.ts.
// The model is reached only by the sidecar, through `model/request`; this file
// never calls it, and `Generate docs` shows its cost in a modal first.

import * as vscode from 'vscode';
import { askButtons, askText } from '../cockpit/pageAskVscode.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { readContextMaxChars } from '../live/settings.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import type { SidecarManager } from '../sidecarManager.js';
import { ResearchEngine } from './engine.js';
import { registerResearchEditor } from './researchVscode.js';
import type { ResearchUi } from './ports.js';

const GENERATE = 'Generate';

class VsCodeResearchUi implements ResearchUi {
  askText(title: string, prompt: string): Promise<string | undefined> {
    return askText(title, { prompt });
  }

  async confirmCost(summary: string): Promise<boolean> {
    const picked = await askButtons('J.O.B.S: generate docs?', [GENERATE], { detail: summary });
    return picked === GENERATE;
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
}

export function registerResearch(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  getDegraded: () => DegradedMonitor | undefined,
): ResearchEngine {
  registerResearchEditor(context); // the Confluence and ITSM research sources read through clients that need the context
  const engine = new ResearchEngine({
    sidecar,
    degraded: getDegraded,
    ui: new VsCodeResearchUi(),
    storagePath: context.globalStorageUri.fsPath,
    workspaceRoot: () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
    limits: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
  });
  const report = (what: string) => (err: unknown) => {
    console.log(`[jobs-research] ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
  };
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.searchArchive', () => {
      engine.searchArchive().catch(report('archive search'));
    }),
    vscode.commands.registerCommand('jobs.docsStatus', () => {
      engine.docsStatus().catch(report('docs status'));
    }),
    vscode.commands.registerCommand('jobs.generateDocs', () => {
      engine.generateDocs().catch(report('generate docs'));
    }),
  );
  return engine;
}

export { ResearchEngine } from './engine.js';
