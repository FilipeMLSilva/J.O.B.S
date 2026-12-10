// Stage H1, reworked in the production wiring of the toast service: the toast adapter (non-modal, fire and forget), the status bar bell on
// the right, and the commands. The history is no longer a panel of its own: it is the cockpit's tray and whole view (cockpit/notifyView.ts).
// Never imported by a test (needs `vscode`); the logic is service.ts, history.ts and settings.ts.
//
// What other parts use:
//   notifyService()                      the one service (raise a notification, read the unread count)
//   onNotifyChanged(listener)            the cockpit redraws its bell, tray, whole view and row dots on it
//   setCockpitFocus(provider)            the cockpit says whether its panel is visible and focused (no toast while it is)
//   commands jobs.notifications.open (the cockpit's whole view) | jobs.notifications.clearAll

import * as vscode from 'vscode';
import { currentMode } from '../mode/statusBar.js';
import { onAutonomousChanged, isAutonomous } from '../autonomy/state.js';
import { playChime } from '../inbox/chime.js';
import { completionFor, laneFor, stoppedFor, type PipelineOutcome } from './completion.js';
import { FileHistoryStore } from './history.js';
import { NotifyService } from './service.js';
import { readNotifySettings } from './settings.js';
import { setNotifyStatusProvider } from './status.js';
import type { ItemStatePort, NotifyDeps } from './types.js';
import { EarlyMessages, quietNativeNotifications, type NativeWindow } from './native.js';

let service: NotifyService | undefined;

/** VS Code notifications from J.O.B.S are off unless `jobs.notify.vscodeNotifications` turns them on; what they said goes to the bell. */
export const vscodeNotificationsOn = (): boolean => vscode.workspace.getConfiguration('jobs.notify').get<boolean>('vscodeNotifications') === true;
const early = new EarlyMessages();

/** Called FIRST in `activate`: every VS Code notification J.O.B.S raises from then on follows the switch (notify/native.ts). */
export function quietVsCodeNotifications(context: vscode.ExtensionContext): void {
  try {
    const undo = quietNativeNotifications(vscode.window as unknown as NativeWindow, {
      allowed: vscodeNotificationsOn,
      record: (text, severity) => early.push(text, severity),
      locations: { notification: vscode.ProgressLocation.Notification, window: vscode.ProgressLocation.Window },
    });
    context.subscriptions.push({ dispose: undo });
  } catch (err) {
    console.log(`[jobs-notify] VS Code notifications could not be routed to the bell: ${err instanceof Error ? err.message : String(err)}`);
  }
}
let cockpitFocused: () => boolean = () => false;
const changeListeners = new Set<() => void>();

/** The cockpit tells the toast policy whether its panel is visible and focused right now. */
export function setCockpitFocus(provider: (() => boolean) | undefined): void {
  cockpitFocused = provider ?? (() => false);
}

/** Called after every change of the notification list or its unread count (a new one, a read, a clear). */
export function onNotifyChanged(listener: () => void): { dispose(): void } {
  changeListeners.add(listener);
  return { dispose: () => void changeListeners.delete(listener) };
}

/** The one service, once `registerNotify` has run. */
export function notifyService(): NotifyService | undefined {
  return service;
}

/** A finished run's completion toast ("ABC-101 verified: Open PR"). Called with the result after the run returned; never throws. */
export function announceCompletion(ticketKey: string, result: PipelineOutcome): void {
  try {
    const toast = completionFor(ticketKey, result);
    if (toast) service?.raise(toast);
  } catch (err) {
    console.log(`[jobs-notify] completion toast failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** A run stopped in Needs you with no result to read (the repository pick failed, or the run threw): one `run_stopped` notification. Never throws. */
export function announceStopped(ticketKey: string, text: string, stage?: string): void {
  try {
    service?.raise(stoppedFor(ticketKey, text, stage));
  } catch (err) {
    console.log(`[jobs-notify] stopped notification failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The direct lane escalated: a tray line naming the trigger. */
export function announceLane(ticketKey: string, line: string): void {
  try {
    service?.raise(laneFor(ticketKey, line));
  } catch (err) {
    console.log(`[jobs-notify] lane notification failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function readSettings() {
  const cfg = vscode.workspace.getConfiguration('jobs');
  return readNotifySettings((key) => cfg.get(key));
}

export function registerNotify(context: vscode.ExtensionContext, opts: { itemState?: ItemStatePort } = {}): NotifyService {
  const deps: NotifyDeps = {
    toasts: {
      show: (toast) => {
        // The entry is already in the bell's history; with VS Code notifications off nothing pops up
        if (!vscodeNotificationsOn()) return;
        const show = toast.tone === 'needs_you' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
        // Not awaited, not modal: a toast that nobody answers costs nothing and holds nothing.
        void Promise.resolve(show(`J.O.B.S: ${toast.text}`, ...toast.buttons.map((b) => b.label))).then(
          (choice) => {
            const button = toast.buttons.find((b) => b.label === choice);
            if (button) service?.activate(toast.entryId, button.id);
          },
          () => undefined,
        );
      },
    },
    history: new FileHistoryStore(context.globalStorageUri.fsPath),
    commands: {
      has: async (command) => (await vscode.commands.getCommands(true)).includes(command),
      run: (command, args) => Promise.resolve(vscode.commands.executeCommand(command, args)),
    },
    settings: readSettings,
    activeMode: () => currentMode(),
    now: () => Date.now(),
    schedule: (ms, fn) => {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      return { cancel: () => clearTimeout(handle) };
    },
    autonomous: () => isAutonomous(),
    focus: () => ({ window: vscode.window.state.focused, cockpit: vscode.window.state.focused && cockpitFocused() }),
    chime: (chime) => void playChime(vscode.Uri.joinPath(context.extensionUri, 'media').fsPath, chime),
    ...(opts.itemState ? { itemState: opts.itemState } : {}),
    notAvailable: (message) => void vscode.window.showInformationMessage(`J.O.B.S: ${message}`),
    onChange: () => refresh(),
    log: (message) => console.log(message),
  };
  const svc = new NotifyService(deps);
  service = svc;
  early.attach((text, severity) => void svc.raise({ type: 'followup', tone: severity === 'info' ? 'info' : 'needs_you', text, toast: false }));

  // A function declaration: `early.attach` above can raise a notice at once, which calls `onChange` before this line has run (a `const` here threw "Cannot access 'refresh' before initialization").
  function refresh(): void {
    for (const l of [...changeListeners]) {
      try {
        l();
      } catch {
        // a listener never breaks the list
      }
    }
  }

  setNotifyStatusProvider(() => ({
    unread: svc.unread,
    autonomous: isAutonomous(),
    recent: svc
      .list()
      .filter((e) => !e.read)
      .slice(0, 5)
      .map((e) => e.text),
  }));
  context.subscriptions.push(
    { dispose: () => (svc.dispose(), setNotifyStatusProvider(undefined), (service = undefined)) },
    onAutonomousChanged(() => refresh()),
    // The history is the cockpit's whole view.
    vscode.commands.registerCommand('jobs.notifications.open', () => vscode.commands.executeCommand('jobs.openCockpit', { notifications: true })),
    vscode.commands.registerCommand('jobs.notifications.clearAll', () => svc.clearAll()),
  );
  void svc.load().then(refresh);
  refresh();
  return svc;
}
