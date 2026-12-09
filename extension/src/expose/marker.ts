// The uninstall marker (`<exposed folder>/.uninstalled`), `vscode`-free so a test can
// run it against a throwaway folder. The `vscode:uninstall` hook (extension/hooks/uninstall.js)
// writes it; the first activation after a reinstall reads it and removes it. Removing the
// marker is the only deletion this does: the exposed folder itself is never deleted.

import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { EXPOSED_MARKER_FILE, UNINSTALL_MARKER } from './core.js';

export function hasUninstallMarker(root: string): boolean {
  return fs.existsSync(nodePath.join(root, UNINSTALL_MARKER));
}

export function clearUninstallMarker(root: string): void {
  try {
    fs.rmSync(nodePath.join(root, UNINSTALL_MARKER), { force: true });
  } catch (err) {
    console.log(`[jobs-expose] could not remove the uninstall marker: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** The exposed marker: written by Expose Mechanism, removed only by the after-reinstall un-expose. */
export function hasExposedMarker(root: string): boolean {
  return fs.existsSync(nodePath.join(root, EXPOSED_MARKER_FILE));
}

export function setExposedMarker(root: string, on: boolean): void {
  try {
    if (on) {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(nodePath.join(root, EXPOSED_MARKER_FILE), 'exposed by J.O.B.S Expose Mechanism\n');
    } else {
      fs.rmSync(nodePath.join(root, EXPOSED_MARKER_FILE), { force: true });
    }
  } catch (err) {
    console.log(`[jobs-expose] could not ${on ? 'write' : 'remove'} the exposed marker: ${err instanceof Error ? err.message : String(err)}`);
  }
}
