// The real `vscode`-backed audit ports; never imported by a test.

import * as vscode from 'vscode';
import { askPickText } from '../cockpit/pageAskVscode.js';
import type { AuditClock, AuditExportResult, AuditPrompter } from './ports.js';

export const systemAuditClock: AuditClock = { now: () => new Date() };

export const vsCodeAuditPrompter: AuditPrompter = {
  async pickMonth(months: string[]): Promise<string | undefined> {
    return askPickText('', months, { placeholder: 'Export the audit for which month?' });
  },
  async showExported(result: AuditExportResult): Promise<void> {
    const summary = `Audit exported: ${result.prs} PRs, ${result.decisions} decisions, ${result.modelRequests} model requests, ${result.traces} traces.`;
    const choice = await vscode.window.showInformationMessage(summary, 'Open report');
    if (choice === 'Open report') {
      await vscode.window.showTextDocument(vscode.Uri.file(result.markdown));
    }
  },
  async showError(message: string): Promise<void> {
    await vscode.window.showErrorMessage(message);
  },
};
