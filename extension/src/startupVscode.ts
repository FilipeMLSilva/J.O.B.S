// The production wiring of startup.ts (never imported by a test). Marks go to the "J.O.B.S" output channel and to `startup.jsonl`
// in global storage; the Health report reads the last start back.

import * as vscode from 'vscode';
import { StartupTimer, appendMark, markLine } from './startup.js';

let jobsChannel: vscode.OutputChannel | undefined;

/** One line in the "J.O.B.S" output channel (VS Code keeps it in the window's log folder), for a flow that must be diagnosable after the fact. */
export function jobsLog(line: string): void {
  jobsChannel?.appendLine(`${new Date().toISOString().slice(11, 23)} ${line}`);
}

/** Start the timer for this activation. `mark(name)` records one phase; the first mark says how long the extension host had been up. */
export function startStartupMarks(context: vscode.ExtensionContext): (name: string) => void {
  const channel = vscode.window.createOutputChannel('J.O.B.S');
  context.subscriptions.push(channel);
  jobsChannel = channel;
  const timer = new StartupTimer(`${Date.now().toString(36)}-${process.pid}`);
  const dir = context.globalStorageUri.fsPath;
  const mark = (name: string): void => {
    const m = timer.mark(name);
    channel.appendLine(markLine(m));
    appendMark(dir, m, timer.id);
  };
  mark(`activate-begin (extension host up ${Math.round(process.uptime() * 1000)} ms)`);
  return mark;
}
