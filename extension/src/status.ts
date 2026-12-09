// Pure logic behind the "J.O.B.S: Show Status" command, kept free of the
// `vscode` API so it can be unit-tested without the extension host. The
// activation events, real status content (inbox counts, sidecar health)
// widen at later milestones (the design notes, Stage A/B).

export interface StatusInfo {
  /** The release version of this build (package.json). */
  version: string;
  /** The sidecar's state: `ready`, `starting`, `restarting` or `stopped`. */
  sidecar: string;
  /** True when the exposed source is what runs (live mode). */
  live?: boolean;
  /** The loaded bundle's line (`buildLine` in loadedBuild.ts): shipped or live, its version and when it was built. */
  build?: string;
}

/**
 * The line `J.O.B.S: Show Status` shows. Without `info` it is the old stub text; the editor passes the real version and the real
 * state of the helper program, because the stub claimed "sidecar not yet connected" while the sidecar was up (found by the
 * real-window E2E) and the Home card promises the extension's version and build.
 */
export function formatStatusMessage(now: Date, info?: StatusInfo): string {
  const stamp = now.toISOString();
  if (!info) return `J.O.B.S is alive — sidecar not yet connected (${stamp})`;
  const sidecar = info.sidecar === 'ready' ? 'running' : info.sidecar === 'stopped' ? 'not running' : info.sidecar;
  return `J.O.B.S ${info.version} is alive — the helper program is ${sidecar}${info.live ? ', running from the exposed source' : ''} (${stamp})${info.build ? `\n${info.build}` : ''}`;
}
