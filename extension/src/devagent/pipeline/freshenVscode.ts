//

import * as vscode from 'vscode';
import { noteToolTrace } from '../../learn/hub.js';
import { NodeCommandRunner } from '../../wizard/nodePorts.js';
import { PipelineGit } from './gitOps.js';
import { freshenCheckout } from './promotion.js';

/** True when the start may go on (up to date, nothing to pull, offline, or no folder open); false when the person has to settle the branch first. */
export async function freshenRegularCheckout(): Promise<boolean> {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return true;
  const trace = (line: string): void => {
    console.log(line);
    noteToolTrace(line);
  };
  const out = await freshenCheckout(new PipelineGit(new NodeCommandRunner(), root), trace);
  if (out.ok) return true;
  void vscode.window.showWarningMessage(`J.O.B.S: ${out.reason}`);
  return false;
}
