// Wiring for first run (never imported by a test; the logic is firstRun.ts):
// the one-time wizard open, the "Get started" walkthrough and the bundled
// docs (checklist, known limitations) opened from the extension's own folder.

import * as vscode from 'vscode';
import { MAC_STEP_ID, openWizardOnFirstRun } from './firstRun.js';

const WALKTHROUGH_ID = 'jobs.getStarted';

async function openBundledDoc(context: vscode.ExtensionContext, file: string): Promise<void> {
  const uri = vscode.Uri.joinPath(context.extensionUri, 'media', 'docs', file);
  await vscode.commands.executeCommand('markdown.showPreview', uri);
}

export function startFirstRun(context: vscode.ExtensionContext, openWizard: () => void): void {
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.getStarted', (stepId?: unknown) => {
      const base = `${context.extension.id}#${WALKTHROUGH_ID}`;
      const step = typeof stepId === 'string' ? `${base}#${stepId}` : undefined;
      return vscode.commands.executeCommand('workbench.action.openWalkthrough', step ? { category: base, step } : base, false);
    }),
    vscode.commands.registerCommand('jobs.openChecklist', () => openBundledDoc(context, 'HUMAN-CHECKLIST.md')),
    vscode.commands.registerCommand('jobs.showKnownLimitations', () => openBundledDoc(context, 'KNOWN-LIMITATIONS.md')),
  );

  openWizardOnFirstRun(context.globalState, openWizard).catch((err: unknown) => {
    console.log(`[jobs-firstrun] first-run open failed — ${err instanceof Error ? err.message : String(err)}`);
  });
}

/** Offered when the helper could not start in a Gatekeeper-shaped way on a Mac. */
export async function offerMacSteps(message: string): Promise<void> {
  const choice = await vscode.window.showWarningMessage(message, 'Open Mac steps');
  if (choice === 'Open Mac steps') {
    await vscode.commands.executeCommand('jobs.getStarted', MAC_STEP_ID);
  }
}
