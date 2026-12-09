// One resolver for the external tools the wizard needs (`gh`, `uv`, `uvx`),
// used by the scan, every step that runs them, and the MCP spawn. An extension
// host's PATH is often stale or minimal: on Windows a tool installed after VS
// Code started is not on it; on macOS a VS Code launched from the Dock lacks
// /opt/homebrew/bin, /usr/local/bin and ~/.local/bin. So a tool is looked for
// in this order, and the first hit wins:
//   1. the process PATH
//   2. a freshly read PATH (Windows: the User and Machine `Path` from the
//      registry via `reg query`; macOS/Linux: the login shell,
//      `$SHELL -ilc 'command -v <tool>'`, with a timeout)
//   3. known install locations for the OS
// The result is an absolute path to spawn. Nothing is cached: "Detect again"
// after an install must see the new tool without restarting VS Code.

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type ToolName = 'gh' | 'uv' | 'uvx';
export const TOOL_NAMES: readonly ToolName[] = ['gh', 'uv', 'uvx'];
export type ResolvedVia = 'process-path' | 'fresh-path' | 'known-location';

export interface ResolvedTool {
  name: string;
  /** Absolute path, when found. */
  path?: string;
  via?: ResolvedVia;
}

export type Platform = 'win32' | 'darwin' | 'linux';

/** Everything the resolver touches outside itself, so tests can fake each one. */
export interface ResolveHost {
  platform: Platform;
  env: Record<string, string | undefined>;
  home: string;
  /** True when `file` is an existing file. */
  isFile(file: string): boolean;
  /** Runs a command to completion; undefined on spawn failure or timeout. */
  capture(command: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string } | undefined>;
}

export function nodeResolveHost(): ResolveHost {
  return {
    platform: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
    env: process.env,
    home: process.env.USERPROFILE || process.env.HOME || '',
    isFile(file) {
      try {
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    },
    capture(command, args, timeoutMs) {
      return new Promise((resolve) => {
        execFile(command, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
          if (!err) return resolve({ code: 0, stdout: String(stdout) });
          const code = (err as NodeJS.ErrnoException & { code?: number | string }).code;
          resolve(typeof code === 'number' ? { code, stdout: String(stdout ?? '') } : undefined);
        });
      });
    },
  };
}

const pathFor = (p: Platform) => (p === 'win32' ? path.win32 : path.posix);
const delimiterFor = (p: Platform) => (p === 'win32' ? ';' : ':');

function envGet(host: ResolveHost, key: string): string | undefined {
  if (host.platform !== 'win32') return host.env[key];
  const hit = Object.keys(host.env).find((k) => k.toLowerCase() === key.toLowerCase());
  return hit ? host.env[hit] : undefined;
}

/** `%NAME%` references in a registry Path value, expanded from the environment. */
export function expandWindowsVars(value: string, host: ResolveHost): string {
  return value.replace(/%([^%]+)%/g, (whole, name: string) => envGet(host, name) ?? whole);
}

function fileNames(name: string, host: ResolveHost): string[] {
  if (host.platform !== 'win32') return [name];
  const exts = (envGet(host, 'PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  // `.exe` first: gh, uv and uvx all ship as executables.
  const ordered = ['.exe', ...exts.map((e) => e.toLowerCase()).filter((e) => e !== '.exe')];
  return ordered.map((e) => name + e);
}

function findIn(dirs: readonly string[], name: string, host: ResolveHost): string | undefined {
  const p = pathFor(host.platform);
  for (const dir of dirs) {
    if (!dir) continue;
    for (const file of fileNames(name, host)) {
      const candidate = p.join(dir.replace(/^"|"$/g, ''), file);
      if (host.isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

/** Directories to look in after PATH, per OS. */
export function knownLocations(host: ResolveHost): string[] {
  const p = pathFor(host.platform);
  const home = host.home;
  if (host.platform === 'win32') {
    const local = envGet(host, 'LOCALAPPDATA') ?? (home ? p.join(home, 'AppData', 'Local') : '');
    const programFiles = envGet(host, 'ProgramFiles') ?? 'C:\\Program Files';
    const programFiles86 = envGet(host, 'ProgramFiles(x86)') ?? 'C:\\Program Files (x86)';
    return [
      p.join(programFiles, 'GitHub CLI'), // winget / MSI gh
      p.join(programFiles86, 'GitHub CLI'),
      p.join(programFiles, 'Amazon', 'AWSCLIV2'), // the AWS CLI v2 installer
      local && p.join(local, 'Programs', 'GitHub CLI'),
      home && p.join(home, '.local', 'bin'), // uv's installer
      local && p.join(local, 'Microsoft', 'WinGet', 'Links'), // winget portable links
      home && p.join(home, '.cargo', 'bin'),
      home && p.join(home, 'scoop', 'shims'),
    ].filter(Boolean) as string[];
  }
  const dirs =
    host.platform === 'darwin'
      ? ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin']
      : ['/usr/local/bin', '/usr/bin', '/home/linuxbrew/.linuxbrew/bin', '/snap/bin'];
  if (home) dirs.push(p.join(home, '.local', 'bin'), p.join(home, '.cargo', 'bin'));
  return dirs;
}

/** The User and Machine `Path` straight from the registry, so a tool installed after VS Code started is seen. */
async function freshWindowsDirs(host: ResolveHost): Promise<string[]> {
  const keys = ['HKCU\\Environment', 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'];
  const dirs: string[] = [];
  for (const key of keys) {
    const r = await host.capture('reg', ['query', key, '/v', 'Path'], 5000);
    if (!r || r.code !== 0) continue;
    const m = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.*)$/im.exec(r.stdout);
    if (m?.[1]) dirs.push(...expandWindowsVars(m[1].trim(), host).split(';').filter(Boolean));
  }
  return dirs;
}

/** The login shell's own answer, for a Dock-launched VS Code that never read ~/.zprofile. */
async function freshUnixPath(name: string, host: ResolveHost): Promise<string | undefined> {
  const shell = host.env.SHELL || (host.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
  const r = await host.capture(shell, ['-ilc', `command -v ${name}`], 5000);
  if (!r || r.code !== 0) return undefined;
  // rc files may print noise: take the last absolute path line.
  const line = r.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('/'))
    .pop();
  return line && host.isFile(line) ? line : undefined;
}

export async function resolveTool(name: string, host: ResolveHost = nodeResolveHost()): Promise<ResolvedTool> {
  const sep = delimiterFor(host.platform);
  const fromProcess = findIn((envGet(host, 'PATH') ?? '').split(sep), name, host);
  if (fromProcess) return { name, path: fromProcess, via: 'process-path' };

  if (host.platform === 'win32') {
    const fresh = findIn(await freshWindowsDirs(host), name, host);
    if (fresh) return { name, path: fresh, via: 'fresh-path' };
  } else {
    const fresh = await freshUnixPath(name, host);
    if (fresh) return { name, path: fresh, via: 'fresh-path' };
  }

  const known = findIn(knownLocations(host), name, host);
  if (known) return { name, path: known, via: 'known-location' };
  return { name };
}

/** The command that installs a tool on this OS. Shown to the person, never run silently. */
export function installCommand(tool: 'gh' | 'uv', platform: Platform = nodeResolveHost().platform): string {
  if (tool === 'gh') {
    if (platform === 'win32') return 'winget install --id GitHub.cli';
    if (platform === 'darwin') return 'brew install gh';
    return 'sudo apt install gh   (or see https://github.com/cli/cli#installation)';
  }
  if (platform === 'win32') return 'winget install --id astral-sh.uv';
  if (platform === 'darwin') return 'brew install uv   (or: curl -LsSf https://astral.sh/uv/install.sh | sh)';
  return 'curl -LsSf https://astral.sh/uv/install.sh | sh';
}

/** The sentence used wherever uvx is missing, before anything tries to spawn it. */
export function uvMissingMessage(platform?: Platform): string {
  return `uv isn't installed — install it: ${installCommand('uv', platform)}`;
}

/** Put the tool's own folder first on PATH for a child, so `uvx` finds its sibling `uv`. */
export function envWithToolDir(toolPath: string, base: Record<string, string | undefined>, platform: Platform = nodeResolveHost().platform): Record<string, string> {
  const p = pathFor(platform);
  // The PATH key, whatever its case (P3, 2026-10-16): Windows names it `Path` in PowerShell and `PATH` in Git Bash, and Node's own
  // `process.env` hides the difference (its `hasOwn('PATH')` is true even when the real key is `Path`) but a copied plain object does
  // not, so the key is taken from the keys the copy really has. An exact `PATH` wins when both exist.
  const keys = Object.keys(base);
  const key = keys.includes('PATH') ? 'PATH' : (keys.find((k) => k.toLowerCase() === 'path') ?? (platform === 'win32' ? 'Path' : 'PATH'));
  const dir = p.dirname(toolPath);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) out[k] = v;
  const current = out[key] ?? '';
  out[key] = current ? `${dir}${delimiterFor(platform)}${current}` : dir;
  return out;
}
