// Resolves how to launch the jobs-core sidecar. Kept separate from
// sidecarManager.ts so the path-resolution logic (the part that differs
// between a dev checkout and an installed VSIX) can be unit-tested without
// spawning anything.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { cargoTargetDir } from './testFixtures/sidecarBin.js';

export interface SidecarCommand {
  command: string;
  args: string[];
  cwd: string;
  /** Extra environment variables for the child process; merged over `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The platforms a universal VSIX carries a sidecar for, one folder each under
 * `bin/` (the same keys `jobs package --target` accepts). Keep in step with
 * `TARGETS` in scripts/package.mjs.
 */
export const SUPPORTED_PLATFORM_KEYS: readonly string[] = ['win32-x64', 'darwin-arm64'];

function binaryName(platform: string = process.platform): string {
  return platform === 'win32' ? 'jobs-core.exe' : 'jobs-core';
}

export type BundledTarget =
  | { supported: true; key: string; binary: string }
  | { supported: false; key: string; message: string };

/**
 * Which bundled sidecar a machine needs, decided from platform and arch alone
 * (so every combination is unit-testable without being on that machine). An
 * unsupported machine gets a message that names it and what the build covers.
 */
export function selectBundledTarget(platform: string, arch: string): BundledTarget {
  const key = `${platform}-${arch}`;
  if (SUPPORTED_PLATFORM_KEYS.includes(key)) {
    return { supported: true, key, binary: binaryName(platform) };
  }
  return {
    supported: false,
    key,
    message:
      `J.O.B.S has no helper program for this computer (${key}). ` +
      `This build includes: ${SUPPORTED_PLATFORM_KEYS.join(', ')}. ` +
      'Nothing was started; ask the J.O.B.S maintainer for a build for this platform.',
  };
}

/**
 * The platform key a packaged build is bundled under (matches the `--target`
 * values `jobs package` accepts: `darwin-arm64`, `win32-x64`, ...), derived
 * from the running process rather than hardcoded, so this resolves correctly
 * on whichever platform the installed VSIX actually runs on.
 */
export function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

/**
 * A VSIX built on Windows carries no unix mode bits, so on macOS/Linux the
 * bundled binary can arrive without its execute bit. Set it before launching;
 * harmless when already set, ignored when the file is read-only.
 */
function ensureExecutable(file: string): void {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(file, 0o755);
  } catch {
    // best effort: a real spawn failure is reported by the sidecar manager
  }
}

function findWorkspaceRoot(startDir: string): string {
  let dir = startDir;
  for (;;) {
    if (fs.existsSync(path.join(dir, 'Cargo.toml'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(`could not find the JOBS workspace root (Cargo.toml) above ${startDir}`);
    }
    dir = parent;
  }
}

/**
 * Decide how to launch `jobs-core serve`, in priority order:
 *
 * 1. `JOBS_CORE_BIN` env var — an explicit path, used by the integration
 *    test so it always exercises the freshly built binary.
 * 2. A binary bundled next to the extension at
 *    `<extensionRoot>/bin/<platformKey>/` (e.g. `bin/darwin-arm64/`) — the
 *    packaged (post-A4) shape, one subfolder per target; a universal VSIX
 *    carries several and this picks the one for the running machine. An
 *    unsupported machine, or a bin/ with no fitting binary, throws a clear error.
 * 3. A flat `<extensionRoot>/bin/` binary, for a single-platform bundle laid
 *    out without the platform subfolder.
 * 4. A dev-mode fallback: walk up from this module to the Cargo workspace
 *    root and use its already-built `target/debug` binary, or `cargo run`
 *    as a last resort if it has not been built yet.
 */
/** Windows: `jobs-helper.exe` beside the sidecar (tokens, notices, the start at sign-in). Undefined where there is none. */
export function helperPath(extensionRoot: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32') return undefined;
  const core = process.env.JOBS_CORE_BIN;
  return [path.join(extensionRoot, 'bin', platformKey(), 'jobs-helper.exe'), path.join(extensionRoot, 'bin', 'jobs-helper.exe'), ...(core ? [path.join(path.dirname(core), 'jobs-helper.exe')] : [])].find((f) => fs.existsSync(f));
}

export function resolveSidecarCommand(extensionRoot?: string): SidecarCommand {
  const envBin = process.env.JOBS_CORE_BIN;
  if (envBin) {
    return { command: envBin, args: ['serve'], cwd: path.dirname(envBin) };
  }

  if (extensionRoot) {
    const target = selectBundledTarget(process.platform, process.arch);
    const platformBundled = path.join(extensionRoot, 'bin', platformKey(), binaryName());
    if (fs.existsSync(platformBundled)) {
      ensureExecutable(platformBundled);
      return { command: platformBundled, args: ['serve'], cwd: extensionRoot };
    }

    const bundled = path.join(extensionRoot, 'bin', binaryName());
    if (fs.existsSync(bundled)) {
      ensureExecutable(bundled);
      return { command: bundled, args: ['serve'], cwd: extensionRoot };
    }

    // An installed (packaged) extension has a bin/ folder. If nothing in it fits
    // this machine, say so plainly rather than falling through to a dev lookup
    // that cannot work outside the lab.
    if (fs.existsSync(path.join(extensionRoot, 'bin'))) {
      throw new Error(
        target.supported
          ? `J.O.B.S helper program is missing from this install (expected bin/${target.key}). Reinstall the extension.`
          : target.message,
      );
    }
  }

  // `__dirname` (not `import.meta.url`): this module compiles to CommonJS
  // (tsconfig has no "type": "module" in package.json), and it resolves
  // correctly either way this file runs — as source under tsx for tests, or
  // bundled into dist/extension.js for the real extension — because both
  // live somewhere under the JOBS tree and the walk-up below only cares
  // about finding Cargo.toml above wherever that turns out to be.
  const workspaceRoot = findWorkspaceRoot(__dirname);
  const builtBinary = path.join(cargoTargetDir(workspaceRoot), 'debug', binaryName());
  if (fs.existsSync(builtBinary)) {
    return { command: builtBinary, args: ['serve'], cwd: workspaceRoot };
  }

  return {
    command: process.platform === 'win32' ? 'cargo.exe' : 'cargo',
    args: ['run', '--quiet', '-p', 'jobs-core', '--', 'serve'],
    cwd: workspaceRoot,
  };
}
