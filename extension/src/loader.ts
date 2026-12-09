// The extension entry point (`dist/extension.js`): a small stub. The real extension is the bundle next to it
// (`dist/jobs.js`, from src/extension.ts). In live mode the stub loads the exposed source's own bundle instead (see
// expose/loaderCore.ts for the rule and the security note: this executes the code the user edited), and falls back to
// the shipped bundle with a report when that fails.

import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { activateWithFallback, chooseBundle, exposedBundlePath, requireBundle, type Activated, type ExtensionModule } from './expose/loaderCore.js';
import { DEFAULT_PATH, EXPOSED_MARKER_FILE, UNINSTALL_MARKER, resolveRoot } from './expose/core.js';

let active: Activated | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const shipped = path.join(__dirname, 'jobs.js');
  const cfg = vscode.workspace.getConfiguration('jobs.expose');
  const root = resolveRoot(cfg.get<string>('path', DEFAULT_PATH), os.homedir());
  const choice = chooseBundle({
    shipped,
    exposed: root ? exposedBundlePath(root) : undefined,
    live: cfg.get<boolean>('live', true),
    marker: root !== undefined && fs.existsSync(path.join(root, EXPOSED_MARKER_FILE)),
    uninstalled: root !== undefined && fs.existsSync(path.join(root, UNINSTALL_MARKER)),
    exists: fs.existsSync,
    mtimeMs: (p) => fs.statSync(p).mtimeMs,
  });
  active = await activateWithFallback(choice, shipped, context, {
    require: (p) =>
      requireBundle(p, shipped, {
        hostVscode: vscode,
        plainRequire: (f) => require(f) as ExtensionModule,
        readFile: (f) => fs.readFileSync(f, 'utf8'),
        createRequire,
      }),
    report: (text) => {
      try {
        const dir = path.join(context.globalStorageUri.fsPath, 'incident-reports');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `live-bundle-${new Date().toISOString().replace(/[:.]/g, '-')}.md`);
        fs.writeFileSync(file, text.split(os.homedir()).join('~'));
        return file;
      } catch {
        return undefined;
      }
    },
    warn: (message, report) => {
      void vscode.window.showWarningMessage(message, ...(report ? ['Open the report'] : [])).then((c) => {
        if (c && report) void vscode.window.showTextDocument(vscode.Uri.file(report));
      });
    },
  });
  console.log(`[jobs-live] loaded ${active.choice.kind} bundle: ${active.choice.reason}${active.fellBack ? ' (fallback)' : ''}`);
}

export function deactivate(): unknown {
  return active?.module.deactivate?.();
}
