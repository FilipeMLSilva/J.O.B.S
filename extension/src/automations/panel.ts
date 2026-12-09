// E7: the only automations file that imports `vscode`. Wires the engine to the
// editor: the quick-pick UI, the approval popup, the notices, the timer, the
// two commands and the inbox-driven events. Never imported by a test.

import { criteriaForReview } from '../acceptance/acceptanceVscode.js';
import * as vscode from 'vscode';
import * as path from 'node:path';
import { promises as fs } from 'node:fs';
import { vsCodeBudgetSettings } from '../budget/vscodePorts.js';
import type { DegradedMonitor } from '../degraded/monitor.js';
import { inboxSources } from '../inbox/panel.js';
import { notifyIncidentReportReady } from '../incident/panel.js';
import { GuardedRunner } from '../live/allowList.js';
import { readContextMaxChars } from '../live/settings.js';
import type { LmToolDeps } from '../lmtools/core.js';
import { NoPoster, quietReviewUi } from '../lmtools/review.js';
import { ReviewEngine } from '../review/engine.js';
import { GhPrDiff } from '../review/ghReview.js';
import type { SidecarManager } from '../sidecarManager.js';
import { NodeCommandRunner } from '../wizard/nodePorts.js';
import { JobsExecutor, JobsGuard, SidecarIncident } from './adapters.js';
import { AutomationEngine } from './engine.js';
import { InboxEventWatcher } from './events.js';
import { FileStore } from './fileStore.js';
import { AutomationManager, type AutomationUi, type PickItem } from './manager.js';
import { FileOutput } from './outputs.js';
import type { ApprovalRequest, AutomationPorts } from './ports.js';
import { reviewResearchFor } from '../research/researchVscode.js';
import { askButtons, askPick, askText } from '../cockpit/pageAskVscode.js';

const EVENT_POLL_MS = 15 * 60_000;

/** The approval popup. A writing behaviour never runs without an explicit "Approve" here, whatever started it. */
export async function askApproval(req: ApprovalRequest): Promise<boolean> {
  const how = { schedule: 'on its schedule', 'catch-up': 'as a catch-up of a missed run', event: 'because of an event', manual: 'because you chose Run now' }[req.reason];
  const choice = await askButtons(`J.O.B.S Automations wants to run "${req.recipeName}" ${how}.`, ['Approve'], {
    detail: `${req.label}\n\nThis behaviour writes. It will not run unless you approve it now.`,
  });
  return choice === 'Approve';
}

function vsCodeUi(context: vscode.ExtensionContext, recipesPath: string): AutomationUi {
  return {
    pick: <T>(title: string, items: PickItem<T>[]): Promise<T | undefined> => askPick(title, items),
    input: (title, opts) => askText(title, { ...(opts.value ? { value: opts.value } : {}), ...(opts.placeHolder ? { placeholder: opts.placeHolder } : {}), ...(opts.validate ? { validate: opts.validate } : {}) }),
    async confirm(message, action) {
      return (await askButtons(message, [action])) === action;
    },
    info: (m) => void vscode.window.showInformationMessage(m),
    warn: (m) => void vscode.window.showWarningMessage(m),
    async saveText(suggestedName, content) {
      const root = vscode.workspace.workspaceFolders?.[0]?.uri;
      const defaultUri = root ? vscode.Uri.joinPath(root, '.github', 'workflows', suggestedName) : vscode.Uri.file(path.join(context.globalStorageUri.fsPath, suggestedName));
      const target = await vscode.window.showSaveDialog({ defaultUri, filters: { 'GitHub workflow': ['yml', 'yaml'] }, title: 'Save the GitHub workflow' });
      if (!target) return undefined;
      await fs.mkdir(path.dirname(target.fsPath), { recursive: true });
      await fs.writeFile(target.fsPath, content, 'utf8');
      return target.fsPath;
    },
    async openRecipesFile() {
      await vscode.window.showTextDocument(vscode.Uri.file(recipesPath));
    },
    async showText(_title, markdown) {
      const doc = await vscode.workspace.openTextDocument({ content: markdown, language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: true });
    },
  };
}

export function registerAutomations(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  getDegraded: () => DegradedMonitor | undefined,
): AutomationEngine {
  const storagePath = context.globalStorageUri.fsPath;
  const store = new FileStore(storagePath);
  const workspaceRoot = () => vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const sources = () => {
    const s = inboxSources();
    if (!s) throw new Error('the inbox is not ready yet');
    return s;
  };
  const lm: LmToolDeps = {
    sidecar,
    degraded: getDegraded,
    storagePath,
    workspaceRoot,
    budget: () => vsCodeBudgetSettings.read(),
    maxContextChars: readContextMaxChars,
    reviewDraft: (target) =>
      new ReviewEngine({
        sidecar,
        degraded: getDegraded,
        criteria: criteriaForReview,
        ui: quietReviewUi,
        storagePath,
        tickets: sources().tickets,
        diffs: new GhPrDiff(new GuardedRunner(new NodeCommandRunner()), workspaceRoot()),
        poster: new NoPoster(),
        budget: () => vsCodeBudgetSettings.read(),
        maxContextChars: readContextMaxChars,
        // The same review research as the Review dispatch.
        research: reviewResearchFor(sidecar, storagePath, (l) => console.log(l)),
      }).review(target),
    inboxRefresh: () => sources().inbox.refresh({ interactive: false }),
    trace: (line) => console.log(line),
  };
  const now = () => Date.now();
  const notice = {
    info: (m: string) => void vscode.window.showInformationMessage(m),
    warn: (m: string) => void vscode.window.showWarningMessage(m),
    error: (m: string) => void vscode.window.showErrorMessage(m),
  };
  let n = 0;
  const ports: AutomationPorts = {
    now,
    store,
    approval: { request: askApproval },
    executor: new JobsExecutor({ lm, sidecar, now, runCommand: (c) => Promise.resolve(vscode.commands.executeCommand(c)) }),
    guard: new JobsGuard({ sidecar, storagePath, degraded: getDegraded, budget: () => vsCodeBudgetSettings.read() }),
    output: new FileOutput(store.dataDir, now, notice),
    notice,
    incident: new SidecarIncident(sidecar, storagePath, (p) => void notifyIncidentReportReady(context, p)),
    timer: {
      every(ms, fn) {
        const t = setInterval(fn, ms);
        return () => clearInterval(t);
      },
    },
    newRunId: () => `auto-${now().toString(36)}-${++n}`,
  };
  const engine = new AutomationEngine(ports);
  const manager = new AutomationManager({ engine, ui: vsCodeUi(context, store.recipesPath), now, recentRuns: (l) => store.recentRuns(l) });

  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.automations', () => {
      manager.open().catch((err: unknown) => notice.error(`J.O.B.S: Automations failed. ${err instanceof Error ? err.message : String(err)}`));
    }),
    vscode.commands.registerCommand('jobs.exportAutomationWorkflow', () => {
      manager.exportWorkflow().catch((err: unknown) => notice.error(`J.O.B.S: the export failed. ${err instanceof Error ? err.message : String(err)}`));
    }),
    { dispose: () => engine.stop() },
  );

  // PR-opened and ticket-assigned events come from the inbox, polled only while an active recipe listens.
  const watcher = new InboxEventWatcher();
  const poll = setInterval(() => {
    const wants = engine.list().some((r) => !r.paused && r.trigger.type === 'event' && r.trigger.event !== 'editorOpened');
    if (!wants) return;
    void (async () => {
      const snapshot = await sources().inbox.refresh({ interactive: false });
      const fresh = watcher.observe(snapshot);
      for (const key of fresh.prs) await engine.onEvent('prOpened', key);
      for (const key of fresh.tickets) await engine.onEvent('ticketAssigned', key);
    })().catch((err: unknown) => console.log(`[jobs-automations] event poll failed - ${err instanceof Error ? err.message : String(err)}`));
  }, EVENT_POLL_MS);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });

  // In the editor, recipes run only while VS Code is open: start the clock now. The first tick is the catch-up.
  if (vscode.workspace.getConfiguration('jobs.automations').get<boolean>('enabled', true)) {
    engine.start().catch((err: unknown) => notice.error(`J.O.B.S: Automations could not start. ${err instanceof Error ? err.message : String(err)}`));
  }
  return engine;
}
