// Production wiring for the kill switch: a status bar item plus the
// `jobs.stopAll` / `jobs.resume` commands. Never imported by a test — same
// split as decide/panel.ts vs decide/engine.ts.

import * as vscode from 'vscode';
import { isAutonomous, setSuspended } from '../autonomy/state.js';
import { ControlEngine, formatControlLabel, formatControlTooltip } from './engine.js';
import type { ControlNotifier, ControlSidecar, ControlState, ControlView } from './ports.js';
import { setStopReason } from './stopReason.js';
import { haltChecks, resumeChecks } from '../devagent/pipeline/checks.js';

class StatusBarView implements ControlView {
  constructor(private readonly item: vscode.StatusBarItem) {}

  render(state: ControlState): void {
    this.item.text = formatControlLabel(state);
    this.item.tooltip = formatControlTooltip(state);
    this.item.backgroundColor =
      state.kind === 'known' && state.stopped ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    // The kill switch turns autonomous mode off (and, while it is engaged, nothing is answered autonomously).
    const stopped = state.kind === 'known' && state.stopped;
    // The item is a safety indicator now (the cockpit top bar shows the state): visible ONLY while the kill switch is STOPPED.
    if (stopped) this.item.show();
    else this.item.hide();
    setSuspended(stopped ? 'the kill switch is engaged' : undefined);
    if (stopped && isAutonomous()) void vscode.commands.executeCommand('jobs.autonomous.off', { reason: 'the kill switch was engaged' });
  }
}

class VsCodeControlNotifier implements ControlNotifier {
  info(message: string): void {
    void vscode.window.showInformationMessage(message);
  }

  error(message: string): void {
    void vscode.window.showErrorMessage(message);
  }
}

/** Registers the commands and the status bar item, and reads the switch once. */
export function startControl(context: vscode.ExtensionContext, sidecar: ControlSidecar): ControlEngine {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  item.command = 'jobs.toggleKillSwitch';
  context.subscriptions.push(item);
  const engine = new ControlEngine(sidecar, new StatusBarView(item), new VsCodeControlNotifier(), { onStop: haltChecks, onResume: resumeChecks });
  item.text = formatControlLabel({ kind: 'unavailable' });
  // Hidden until the switch is read and found STOPPED (StatusBarView.render).

  const log = (what: string) => (err: unknown) =>
    console.log(`[jobs-control] ${what} failed — ${err instanceof Error ? err.message : String(err)}`);
  context.subscriptions.push(
    vscode.commands.registerCommand('jobs.stopAll', () => engine.stopAll().catch(log('stop'))),
    vscode.commands.registerCommand('jobs.resume', () => (setStopReason(undefined), engine.resume().catch(log('resume')))),
    vscode.commands.registerCommand('jobs.toggleKillSwitch', () => engine.toggle().catch(log('toggle'))),
  );
  engine.refresh().catch(log('initial refresh'));
  return engine;
}
