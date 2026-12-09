// Production wiring for degraded mode: the banner (a warning status bar
// item plus a one-shot toast when it appears) and the monitor's lifecycle.
// Never imported by a test — same split as decide/panel.ts vs engine.ts.

import * as vscode from 'vscode';
import type { SidecarManager } from '../sidecarManager.js';
import { DegradedMonitor, formatDegradedBanner } from './monitor.js';
import type { DegradedState, DegradedView, Scheduler } from './ports.js';
import { createSidecarProbe } from './probes.js';

const realScheduler: Scheduler = {
  now: () => Date.now(),
  every(fn, ms) {
    const handle = setInterval(fn, ms);
    return () => clearInterval(handle);
  },
  after(fn, ms) {
    const handle = setTimeout(fn, ms);
    return () => clearTimeout(handle);
  },
};

class BannerView implements DegradedView {
  constructor(private readonly item: vscode.StatusBarItem) {}

  show(state: DegradedState): void {
    const text = formatDegradedBanner(state);
    this.item.text = `$(warning) ${text}`;
    this.item.tooltip = `${text}. Modes that need it will refuse to start until it recovers.`;
    this.item.show();
    void vscode.window.showWarningMessage(text);
  }

  clear(): void {
    this.item.hide();
  }
}

/** Starts the heartbeat. `onChange` is the incident-reporting seam. */
export function startDegradedMonitor(
  context: vscode.ExtensionContext,
  sidecar: SidecarManager,
  onChange?: (next: DegradedState, previous: DegradedState) => void,
): DegradedMonitor {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);
  item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
  context.subscriptions.push(item);
  // No MCP probe yet: the extension has no MCP client to probe. When one
  // exists, add its Probe to this list; the monitor needs no other change.
  const monitor = new DegradedMonitor({
    probes: [createSidecarProbe(sidecar)],
    scheduler: realScheduler,
    view: new BannerView(item),
    onChange,
  });
  monitor.start();
  context.subscriptions.push({ dispose: () => monitor.stop() });
  return monitor;
}
