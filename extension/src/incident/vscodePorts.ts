// Real `vscode`-backed implementations of incident/ports.ts. Never imported
// by a test — same split as bridge.ts / decide/panel.ts's `VsCodeNotifier`.

import * as vscode from 'vscode';
import type { FileOpener, FileRevealer, IncidentNotifier } from './ports.js';

const OPEN_LABEL = 'Open';
const REVEAL_LABEL = 'Reveal in Folder';

export class VsCodeIncidentNotifier implements IncidentNotifier {
  async notifyReportReady(reportPath: string): Promise<'open' | 'reveal' | undefined> {
    // the design notes B7: 'a toast "J.O.B.S hit a problem, report ready
    // for the maintainers" with Open / Reveal in folder'. showInformationMessage is
    // itself non-blocking (control returns to the caller before the user
    // answers), so this never holds up anything else in the extension.
    const choice = await vscode.window.showInformationMessage(
      'J.O.B.S hit a problem, report ready for the maintainers',
      OPEN_LABEL,
      REVEAL_LABEL,
    );
    if (choice === OPEN_LABEL) return 'open';
    if (choice === REVEAL_LABEL) return 'reveal';
    return undefined;
  }
}

export class VsCodeFileOpener implements FileOpener {
  async open(path: string): Promise<void> {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    await vscode.window.showTextDocument(doc, { preview: false });
  }
}

export class VsCodeFileRevealer implements FileRevealer {
  async reveal(path: string): Promise<void> {
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(path));
  }
}
