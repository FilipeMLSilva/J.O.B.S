// The real `vscode`-backed health ports; never imported by a test.

import * as vscode from 'vscode';
import type { HealthPrompter, HealthReportResult, HealthRepoSource } from './ports.js';

export const vsCodeHealthPrompter: HealthPrompter = {
  async showReport(result: HealthReportResult): Promise<void> {
    const choice = await vscode.window.showInformationMessage(result.summaryLine, 'Open report');
    if (choice === 'Open report') {
      await vscode.window.showTextDocument(vscode.Uri.file(result.path));
    }
  },
  async showError(message: string): Promise<void> {
    await vscode.window.showErrorMessage(message);
  },
};

/** Workspace folders plus the local `path` of every `jobs.routing.repos` entry. */
export const vsCodeHealthRepos: HealthRepoSource = {
  repoPaths(): string[] {
    const paths = new Set<string>();
    for (const f of vscode.workspace.workspaceFolders ?? []) {
      paths.add(f.uri.fsPath);
    }
    const routed = vscode.workspace.getConfiguration('jobs').get<Array<{ path?: string }>>('routing.repos', []);
    for (const r of routed) {
      if (typeof r.path === 'string' && r.path.length > 0) {
        paths.add(r.path);
      }
    }
    return [...paths];
  },
};
