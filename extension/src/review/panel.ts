// Production wiring for PR review (the design notes C2): builds the real
// ports, registers `J.O.B.S: Review pull request` and `J.O.B.S: Post approved
// reviews`, and posts when the decision ledger changes (the popup was
// answered). Never imported by a test, same split as live/panel.ts.

import { criteriaForReview } from '../acceptance/acceptanceVscode.js';
import * as vscode from 'vscode';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { openDecidePanel, refreshDecisions } from '../decide/panel.js';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import { readContextMaxChars } from '../live/settings.js';
import { GuardedRunner } from '../live/allowList.js';
import type { TicketSourcePort } from '../live/ports.js';
import type { SidecarManager } from '../sidecarManager.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { reviewResearchFor } from '../research/researchVscode.js';
import { CheckoutReader } from './checkout.js';
import { ReviewEngine, type ReviewUi } from './engine.js';
import { GhPrDiff, GhReviewPoster } from './ghReview.js';
import { reviewIntegration } from './integrationVscode.js';
import { askText } from '../cockpit/pageAskVscode.js';

class VsCodeReviewUi implements ReviewUi {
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

export interface ReviewRegistration {
  engine: ReviewEngine;
  /** Review `repo#number` for `key`; shared with the inbox's Review button. */
  reviewPr(target: { repo: string; number: number; key: string }): Promise<void>;
}

export function registerReview(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  getDegraded: () => DegradedMonitor | undefined,
  tickets: TicketSourcePort,
): ReviewRegistration {
  const storagePath = context.globalStorageUri.fsPath;
  const runner = new GuardedRunner(new NodeCommandRunner());
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const engine = new ReviewEngine({
    sidecar,
    degraded: getDegraded,
  criteria: criteriaForReview,
    ui: new VsCodeReviewUi(),
    storagePath,
    tickets,
    diffs: new GhPrDiff(runner, cwd),
    poster: new GhReviewPoster(runner, cwd),
    budget: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
    checkout: new CheckoutReader((vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)),
    integration: reviewIntegration({ sidecar, storagePath, diffs: new GhPrDiff(runner, cwd) }),
    // The review profile's research (criteria, comments, docs, archive) goes into the draft prompt, as in the Review dispatch.
    research: reviewResearchFor(sidecar, storagePath, (l) => console.log(l)),
  });

  const report = (what: string) => (err: unknown) => {
    console.log(`[jobs-review] ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
  };

  // An answered popup writes the decision ledger; that is the approval event.
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(storagePath), 'decision-ledger.jsonl'));
  let debounce: ReturnType<typeof setTimeout> | undefined;
  const onLedgerChange = () => {
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => void engine.postApproved().catch(report('post approved reviews')), 500);
  };
  watcher.onDidChange(onLedgerChange);
  watcher.onDidCreate(onLedgerChange);

  const reviewPr = async (target: { repo: string; number: number; key: string }): Promise<void> => {
    await engine.review(target);
  };

  context.subscriptions.push(
    watcher,
    { dispose: () => debounce && clearTimeout(debounce) },
    vscode.commands.registerCommand('jobs.reviewPr', async () => {
      const repo = await askText('J.O.B.S: Review pull request', { prompt: 'Repository (owner/name)' });
      if (!repo) return;
      const number = await askText('J.O.B.S: Review pull request', { prompt: 'Pull request number' });
      if (!number || !/^\d+$/.test(number)) return;
      const key = await askText('J.O.B.S: Review pull request', { prompt: 'Ticket key (for example ABC-123)' });
      if (!key) return;
      await reviewPr({ repo, number: Number(number), key }).catch(report('review'));
    }),
    vscode.commands.registerCommand('jobs.postApprovedReviews', () => {
      engine.postApproved().catch(report('post approved reviews'));
    }),
  );
  return { engine, reviewPr };
}
