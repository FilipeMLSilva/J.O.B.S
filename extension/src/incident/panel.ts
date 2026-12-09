// Production wiring for the incident toast and the "Open incident reports"
// command (the design notes B7). Ties the vscode-free IncidentEngine to the
// real toast/opener/revealer and to the extension's global storage
// directory. Never imported by a test — same split as decide/panel.ts.
//
// **Wiring note for the later dispatch**: nothing in this file is called
// from a pipeline yet. The dispatch that plugs `jobs-incident::write_report`
// into the dev/po pipelines' failure paths (over the bridge, from
// jobs-core) should call `notifyIncidentReportReady(context, path)` once a
// report has actually been written — `path` is whatever `write_report`
// returned, handed back over the bridge the same way `decision/list`'s
// results are today. `incidentReportsDir(context)` is the directory to pass
// that write_report call in the first place, matching the Rust side's
// `<globalStorage>/incident-reports/` contract exactly.

import * as fs from 'node:fs/promises';
import * as vscode from 'vscode';
import { IncidentEngine, incidentReportsDir as reportsDirFor } from './engine.js';
import { VsCodeFileOpener, VsCodeFileRevealer, VsCodeIncidentNotifier } from './vscodePorts.js';

let engine: IncidentEngine | undefined;

function getIncidentEngine(): IncidentEngine {
  if (!engine) {
    engine = new IncidentEngine(new VsCodeIncidentNotifier(), new VsCodeFileOpener(), new VsCodeFileRevealer());
  }
  return engine;
}

export function incidentReportsDir(context: vscode.ExtensionContext): string {
  return reportsDirFor(context.globalStorageUri.fsPath);
}

/** Call once a breakage report has been written to disk. Shows the
 * "J.O.B.S hit a problem, report ready for the maintainers" toast and acts on
 * whichever button the viewer picks. */
export async function notifyIncidentReportReady(context: vscode.ExtensionContext, reportPath: string): Promise<void> {
  await getIncidentEngine().reportReady(reportPath);
  void context; // kept in the signature for symmetry with the other panel.ts wiring functions and for the wiring dispatch's convenience, even though this call itself needs no context beyond the path.
}

/** `J.O.B.S: Open incident reports` command: reveals the reports directory
 * in the OS file browser. Creates the directory first if no report has
 * been written yet, so the command never errors on a fresh install. */
export async function openIncidentReportsFolder(context: vscode.ExtensionContext): Promise<void> {
  const dir = incidentReportsDir(context);
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (err) {
    console.log(`[jobs-incident] could not ensure ${dir} exists — ${err instanceof Error ? err.message : String(err)}`);
  }
  await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dir));
}
