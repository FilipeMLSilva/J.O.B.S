// `J.O.B.S: Token Report`: pick a period, and the report opens as an untitled Markdown document. It stays on the person's screen: nothing is written to a
// file, a ticket, a pull request or a service (spend never leaves; spendFloor.test.ts).

import * as vscode from 'vscode';
import { chatSwitcher } from '../chats/switchVscode.js';
import { metricsMarkdown, metricsOf, readRuns } from '../devagent/pipeline/runMetrics.js';
import { sessionDataDirOf, sessionIdOf } from './chatCredits.js';
import { TokenMeter } from './tokenMeter.js';
import { PERIODS, periodStart, tokenReport } from './tokenReport.js';
import { vsCodeUserRates } from './vscodePorts.js';

export function registerTokenReport(context: vscode.ExtensionContext): vscode.Disposable {
  const storageDir = context.globalStorageUri.fsPath;
  // One per window, so a session is read again only when its files changed.
  const meter = new TokenMeter({
    storageDir,
    sessionDir: sessionDataDirOf(storageDir),
    get userRates() {
      return vsCodeUserRates();
    },
    get titles() {
      return new Map((chatSwitcher()?.records() ?? []).flatMap((r) => {
        const id = sessionIdOf(r.uri);
        return id ? [[id, r.title] as const] : [];
      }));
    },
  });
  return vscode.commands.registerCommand('jobs.tokenReport', async () => {
    const period = await vscode.window.showQuickPick([...PERIODS], { title: 'J.O.B.S: Token Report', placeHolder: 'Which period?' });
    if (!period) return;
    try {
      const found = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'J.O.B.S: counting tokens' }, () => meter.collect(periodStart(period.id, Date.now())));
      const runs = readRuns(storageDir, periodStart(period.id, Date.now()));
      const doc = await vscode.workspace.openTextDocument({ content: `${tokenReport(found, period.label)}\n\n${metricsMarkdown(metricsOf(runs.runs), runs.unread)}\n`, language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: false });
    } catch (err) {
      void vscode.window.showErrorMessage(`J.O.B.S: the token report could not be made (${err instanceof Error ? err.message : String(err)}).`);
    }
  });
}
