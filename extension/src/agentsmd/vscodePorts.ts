// The real `vscode`-backed agentsmd ports; never imported by a test.

import * as vscode from 'vscode';
import { askButtons, askPick } from '../cockpit/pageAskVscode.js';
import type { AgentsmdPrompter } from './ports.js';

export const vsCodeAgentsmdPrompter: AgentsmdPrompter = {
  async pickRepo(): Promise<string | undefined> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
      await vscode.window.showWarningMessage('J.O.B.S: open a repository folder first.');
      return undefined;
    }
    if (folders.length === 1) {
      return folders[0].uri.fsPath;
    }
    return askPick(
      '',
      folders.map((f) => ({ label: f.name, description: f.uri.fsPath, value: f.uri.fsPath })),
      { placeholder: 'Generate instructions for which repository?' },
    );
  },
  async confirm(summary: string): Promise<boolean> {
    const choice = await askButtons('J.O.B.S will write repo instructions. Your own text is never changed.', ['Write files'], { detail: summary });
    return choice === 'Write files';
  },
  async showUpToDate(): Promise<void> {
    await vscode.window.showInformationMessage('J.O.B.S: this repo\'s instructions are already current.');
  },
  async showResult(written: string[], conflicts: string[]): Promise<void> {
    const parts: string[] = [];
    if (written.length > 0) {
      parts.push(`Wrote ${written.join(', ')}.`);
    }
    if (conflicts.length > 0) {
      parts.push(`Left ${conflicts.join(', ')} alone: its J.O.B.S block was edited by hand or its markers are broken. Fix it by hand and run again.`);
    }
    await vscode.window.showInformationMessage(`J.O.B.S: ${parts.join(' ')}`);
  },
  async showError(message: string): Promise<void> {
    await vscode.window.showErrorMessage(message);
  },
};
