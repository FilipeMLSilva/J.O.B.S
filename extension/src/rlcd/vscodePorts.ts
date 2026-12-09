// The real `vscode`-backed local-decisions ports; never imported by a test.

import * as vscode from 'vscode';
import { refreshDecisions } from '../decide/panel.js';
import type { RlcdSettings, RlcdUi } from './ports.js';

export const vsCodeRlcdUi: RlcdUi = {
  async showMarkdown(_title: string, markdown: string): Promise<void> {
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: markdown });
    await vscode.window.showTextDocument(doc, { preview: true });
  },
  info(message: string, action?: { label: string; run: () => void }): void {
    if (!action) {
      void vscode.window.showInformationMessage(message);
      return;
    }
    void vscode.window.showInformationMessage(message, action.label).then((picked) => {
      if (picked === action.label) action.run();
    });
  },
  async refreshDecisions(): Promise<void> {
    await refreshDecisions();
  },
};

/** Default off: only an explicit `true` turns local decisions on. */
export const vsCodeRlcdSettings: RlcdSettings = {
  enabled(): boolean {
    return vscode.workspace.getConfiguration('jobs.localDecisions').get<boolean>('enabled', false) === true;
  },
};
