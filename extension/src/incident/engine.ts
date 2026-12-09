// Pure orchestration for "a breakage report was just written"
// (the design notes B7). Kept free of the `vscode` API — see panel.ts for
// the real wiring — so it's unit-testable with fakes the same way
// decide/engine.ts is.
//
// This module never sends the report anywhere: the only two actions a
// viewer can take are opening it locally or revealing it in the OS file
// browser, both purely local filesystem operations.

import * as path from 'node:path';
import type { FileOpener, FileRevealer, IncidentNotifier } from './ports.js';

/** The subdirectory jobs-incident's `report::write_report` writes into,
 * under the extension's global storage — the exact contract this crate's
 * Rust side documents in `jobs-incident/src/report.rs`'s module doc. Pure
 * so it's testable without touching `vscode.ExtensionContext` at all. */
export function incidentReportsDir(globalStoragePath: string): string {
  return path.join(globalStoragePath, 'incident-reports');
}

export class IncidentEngine {
  constructor(
    private readonly notifier: IncidentNotifier,
    private readonly opener: FileOpener,
    private readonly revealer: FileRevealer,
  ) {}

  /** Call once a report has actually landed on disk. Shows the toast and
   * acts on whichever button the viewer picks; does nothing further if
   * they dismiss it. */
  async reportReady(reportPath: string): Promise<void> {
    const action = await this.notifier.notifyReportReady(reportPath);
    if (action === 'open') {
      await this.opener.open(reportPath);
    } else if (action === 'reveal') {
      await this.revealer.reveal(reportPath);
    }
  }
}
