// The real `vscode`-backed plan UI; never imported by a test.

import * as vscode from 'vscode';
import { askPick } from '../cockpit/pageAskVscode.js';
import type { PickItem, PlanUi } from './ports.js';

export const vsCodePlanUi: PlanUi = {
  async pick(title: string, items: PickItem[]): Promise<string | undefined> {
    return askPick(
      title,
      items.map((i) => ({ label: i.label, ...(i.detail ? { detail: i.detail } : {}), value: i.id })),
    );
  },
  async showMarkdown(_title: string, markdown: string): Promise<void> {
    const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: markdown });
    await vscode.window.showTextDocument(doc, { preview: true });
  },
  info(message: string): void {
    void vscode.window.showInformationMessage(message);
  },
};
