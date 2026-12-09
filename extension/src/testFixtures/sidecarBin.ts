// Where the debug `jobs-core` sidecar lives. Honours CARGO_TARGET_DIR (set to keep one
// run's builds off another's: concurrent cargo builds lock jobs-core.exe on Windows), so
// no test or spawn helper hard-codes `target/debug`. A relative CARGO_TARGET_DIR is
// relative to the cargo invocation's cwd, which is the workspace root everywhere here.

import * as path from 'node:path';

export function cargoTargetDir(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const t = env.CARGO_TARGET_DIR;
  return t ? path.resolve(workspaceRoot, t) : path.join(workspaceRoot, 'target');
}

export function debugSidecarPath(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string {
  return path.join(cargoTargetDir(workspaceRoot, env), 'debug', platform === 'win32' ? 'jobs-core.exe' : 'jobs-core');
}
