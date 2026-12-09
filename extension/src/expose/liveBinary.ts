// "Expose goes live", the part the sidecar manager needs before anything else exists: which binary to launch.
// `vscode`-free. The live engine (live.ts) builds the exposed source and keeps `current.json` in the live
// folder pointing at the last good build; this file only reads it, so the very first spawn of a window
// (before the engine is wired) can already start the exposed sidecar when one was built in an earlier session.
//
// The sidecar runs from a COPY of `<root>/source/target/release/jobs-core(.exe)`, in `~/.copilot/jobs-live/`.
// Windows locks a running .exe, so cargo could not relink the release binary while it runs; the copy is
// what runs, cargo is free to overwrite its own output, and a failed build never touches the running one.

import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { EXPOSED_MARKER_FILE, UNINSTALL_MARKER, resolveRoot } from './core.js';

export const LIVE_LABEL = 'LIVE: running from exposed source';
/** The marker line the surfaces show: the exposed marker, then the local-build mark, then the live mark. */
export function composeMarker(base: string, marks: { localBuild?: string; live?: boolean }): string {
  return [base, marks.localBuild, marks.live ? LIVE_LABEL : undefined].filter(Boolean).join('; ');
}

export const LIVE_DIR_NAME = 'jobs-live';
export const LIVE_POINTER_FILE = 'current.json';

export function liveDirOf(home: string): string {
  return nodePath.join(home, '.copilot', LIVE_DIR_NAME);
}

export function exeName(platform: string = process.platform): string {
  return platform === 'win32' ? 'jobs-core.exe' : 'jobs-core';
}

export interface LivePointer {
  binary: string;
  sha256: string;
  builtAt: string;
  /** The hash of the Rust sources this build was made from (live.ts `rustSourceHash`); a later start whose sources hash the same skips cargo. */
  rustHash?: string;
}

export function readLivePointer(liveDir: string): LivePointer | undefined {
  try {
    const v = JSON.parse(fs.readFileSync(nodePath.join(liveDir, LIVE_POINTER_FILE), 'utf8')) as Partial<LivePointer>;
    if (typeof v.binary === 'string' && typeof v.sha256 === 'string' && fs.existsSync(v.binary)) {
      return { binary: v.binary, sha256: v.sha256, builtAt: String(v.builtAt ?? ''), ...(typeof v.rustHash === 'string' && v.rustHash ? { rustHash: v.rustHash } : {}) };
    }
  } catch {
    // none built yet, or unreadable: the bundled binary runs
  }
  return undefined;
}

export interface LiveBinaryQuery {
  home: string;
  configuredPath: string;
  /** `jobs.expose.live` */
  liveSetting: boolean;
}

/**
 * The exposed sidecar to launch right now, or undefined for the bundled one: live mode on, the folder exposed
 * (its marker is the truth), no uninstall marker waiting (the first start after a reinstall must run the
 * contained build), and a build from an earlier session on disk.
 */
export function readLiveBinary(q: LiveBinaryQuery): string | undefined {
  if (!q.liveSetting) return undefined;
  const root = resolveRoot(q.configuredPath, q.home);
  if (!root) return undefined;
  if (!fs.existsSync(nodePath.join(root, EXPOSED_MARKER_FILE))) return undefined;
  if (fs.existsSync(nodePath.join(root, UNINSTALL_MARKER))) return undefined;
  return readLivePointer(liveDirOf(q.home))?.binary;
}

let provider: (() => string | undefined) | undefined;

/** The live engine registers itself here once it exists; before that, `readLiveBinary` answers. */
export function setLiveBinaryProvider(fn: (() => string | undefined) | undefined): void {
  provider = fn;
}

export function liveBinaryProvider(): (() => string | undefined) | undefined {
  return provider;
}
