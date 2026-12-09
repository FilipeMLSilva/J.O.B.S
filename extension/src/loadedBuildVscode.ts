// The production wiring of loadedBuild.ts (never imported by a test). At activation it says which bundle is loaded (shipped or live) and,
// when it is the live one, whether the installed manifest is behind the live source and which tool registrations were skipped for that reason.

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as nodePath from 'node:path';
import * as vscode from 'vscode';
import { resolveRoot } from './expose/core.js';
import { contextToolRegistrar } from './lmtools/contributedVscode.js';
import { buildLine, describeBuild, driftMessage, manifestDrift, setLoadedBuild } from './loadedBuild.js';
import { EXTENSION_VERSION } from './version.js';

/** Record the loaded build (for the status message, the budget tooltip and the cockpit's Activity line). Returns its line. */
export function recordLoadedBuild(context: vscode.ExtensionContext): string {
  let mtimeMs = Number.NaN;
  try {
    mtimeMs = fs.statSync(__filename).mtimeMs;
  } catch {
    // an unreadable bundle: the line says "unknown time"
  }
  const build = describeBuild({ bundlePath: __filename, extensionPath: context.extensionPath, mtimeMs, version: EXTENSION_VERSION });
  setLoadedBuild(build);
  const line = buildLine(build);
  console.log(`[jobs-build] ${line}`);
  return line;
}

/** At a live start: the installed manifest against the live source's, said once, and the tools the registrar skipped. Call after the registrations. */
export function reportManifestDrift(context: vscode.ExtensionContext, say: (line: string) => void): void {
  const skipped = contextToolRegistrar(context).skipped();
  if (skipped.length) say(`J.O.B.S did not register ${skipped.join(', ')}: the installed extension does not contribute ${skipped.length === 1 ? 'it' : 'them'}. Rebuild the VSIX and reinstall it.`);
  try {
    const cfg = vscode.workspace.getConfiguration('jobs.expose');
    const root = resolveRoot(cfg.get<string>('path', '~/.copilot/jobs'), os.homedir());
    if (!root || !cfg.get<boolean>('live', false)) return;
    const source = JSON.parse(fs.readFileSync(nodePath.join(root, 'source', 'extension', 'package.json'), 'utf8')) as object;
    const note = driftMessage(manifestDrift((context.extension?.packageJSON ?? {}) as object, source));
    if (note) {
      console.log(`[jobs-live] ${note}`);
      say(note);
    }
  } catch {
    // no live source to compare with
  }
}
