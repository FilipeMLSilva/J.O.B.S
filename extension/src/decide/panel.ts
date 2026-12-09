// Production wiring for the decide panel: ties the vscode-free DecideEngine
// to a real webview panel and to VS Code's own non-blocking toast API.
// Never imported by a test — same split as wizard/wizardPanel.ts.
//
// "Never blocking. It opens as a J.O.B.S panel with a toast pointing to it,
// not a modal dialog" (the design notes, "Kinks ironed out" #14):
// `vscode.window.showInformationMessage` is itself non-blocking (it doesn't
// await a response before returning control to the caller; nothing here
// `await`s the toast before continuing), and `Notifier` never surfaces it as
// anything the rest of the extension waits on.

import * as vscode from 'vscode';
import { DecideEngine } from './engine.js';
import { localDeveloperTicket } from './localDeveloper.js';
import type { DecisionSidecar, Notifier } from './ports.js';
import { uiOptionsFor } from '../ui/assets.js';
import { buildDecideHtml } from './webviewHtml.js';

let activePanel: vscode.WebviewPanel | undefined;
let engine: DecideEngine | undefined;

class VsCodeNotifier implements Notifier {
  async notifyWaiting(pendingCount: number): Promise<boolean> {
    const label = pendingCount === 1 ? '1 decision is' : `${pendingCount} decisions are`;
    const choice = await vscode.window.showInformationMessage(`J.O.B.S: ${label} waiting on you.`, 'Open');
    if (choice === 'Open') {
      openDecidePanel();
      return true;
    }
    return false;
  }
}

function postState(panel: vscode.WebviewPanel, current: DecideEngine): void {
  panel.webview.postMessage({ type: 'state', items: current.waitingOnMe });
}

async function handleMessage(current: DecideEngine, panel: vscode.WebviewPanel, message: unknown): Promise<void> {
  if (!message || typeof message !== 'object') {
    return;
  }
  const msg = message as { type?: string; id?: string; answer?: unknown };

  if (msg.type === 'ready') {
    postState(panel, current);
    return;
  }

  if (msg.type === 'answer' && msg.id) {
    try {
      const answer = msg.answer as Parameters<DecideEngine['answer']>[1];
      const ticket = localDeveloperTicket(current.waitingOnMe.find((i) => i.id === msg.id), answer);
      await current.answer(msg.id, answer);
      if (ticket) void vscode.commands.executeCommand('jobs.devAgent', { ticketKey: ticket, pipeline: true });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`J.O.B.S: couldn't record that answer — ${detail}`);
    }
    postState(panel, current);
  }
}

/** Build (once) the `DecideEngine` this extension host shares between the
 * panel and the periodic/on-demand refresh that fires toasts. */
export function getDecideEngine(context: vscode.ExtensionContext, sidecar: DecisionSidecar): DecideEngine {
  if (!engine) {
    engine = new DecideEngine(sidecar, new VsCodeNotifier());
    engine.init(context.globalStorageUri.fsPath).catch((err: unknown) => {
      console.log(
        `[jobs-decision] failed to initialize decision store — ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }
  return engine;
}

/** Pull the pending list once. Called after the sidecar starts and can be
 * called again on demand (e.g. a periodic poll a later milestone adds); a
 * newly-arrived item fires `VsCodeNotifier`'s toast via `DecideEngine`
 * itself, not this function. */
export async function refreshDecisions(): Promise<void> {
  if (!engine) return;
  try {
    await engine.refresh();
  } catch (err) {
    console.log(`[jobs-decision] refresh failed — ${err instanceof Error ? err.message : String(err)}`);
  }
  if (activePanel) {
    postState(activePanel, engine);
  }
}

export function openDecidePanel(): void {
  if (!engine) {
    return;
  }
  if (activePanel) {
    activePanel.reveal();
    postState(activePanel, engine);
    return;
  }

  const panel = vscode.window.createWebviewPanel('jobs.decide', 'J.O.B.S: Waiting on me', vscode.ViewColumn.Beside, {
    enableScripts: true,
    retainContextWhenHidden: true,
  });
  panel.webview.html = buildDecideHtml(uiOptionsFor(panel.webview));

  const current = engine;
  panel.webview.onDidReceiveMessage((message: unknown) => {
    void handleMessage(current, panel, message);
  });
  panel.onDidDispose(() => {
    activePanel = undefined;
  });

  activePanel = panel;
}
