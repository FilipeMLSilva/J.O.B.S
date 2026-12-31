// Node-backed (but `vscode`-free) implementations of `FsPort` and
// `CommandRunner`. Safe to unit-test directly against a real temp
// directory/process if ever needed, but every wizard step test uses
// fakePorts.ts instead — this file exists for wizardPanel.ts's production
// wiring.

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import type { CommandRunner, FsPort } from './ports.js';
import type { CommandResult } from './types.js';
import { TIMED_OUT_CODE } from '../resilience/commandPolicy.js';
import { runWithPolicy } from '../resilience/commandRunner.js';
import { clearOwnIndexLock, killTree } from '../resilience/stopTree.js';
import { TOOL_NAMES, envWithToolDir, nodeResolveHost, resolveTool, type ResolveHost, type ResolvedTool, type ToolName } from './toolResolver.js';

export class NodeFsPort implements FsPort {
  async list(target: string): Promise<string[]> {
    return fs.readdir(target).catch(() => [] as string[]);
  }

  async exists(target: string): Promise<boolean> {
    try {
      await fs.access(target);
      return true;
    } catch {
      return false;
    }
  }

  async readFile(target: string): Promise<string> {
    return fs.readFile(target, 'utf8');
  }

  async writeFile(target: string, content: string): Promise<void> {
    await fs.writeFile(target, content, 'utf8');
  }

  async mkdirp(target: string): Promise<void> {
    await fs.mkdir(target, { recursive: true });
  }
}

/** Output a command may print before it is stopped. Node's default is 1 MB, which Copilot's JSON event stream and a
 * large Jira search can pass; an overflow must say so, never read as "not installed". */
export const COMMAND_MAX_BUFFER = 64 * 1024 * 1024;

/** A spawn failure that really means the program is not there (everything else has its own message). */
const NOT_INSTALLED_CODES = new Set(['ENOENT', 'EACCES', 'EPERM', 'ENOTDIR']);

export class NodeCommandRunner implements CommandRunner {
  constructor(
    private readonly host: ResolveHost = nodeResolveHost(),
    private readonly maxBuffer: number = COMMAND_MAX_BUFFER,
  ) {}

  resolve(name: string): Promise<ResolvedTool> {
    return resolveTool(name, this.host);
  }

  /**
   * Every `gh` and `git` call in the editor and the headless host goes through here, so this is where they get a time limit,
   * a bounded retry on a transient failure, a next step in the error, and a report (resilience/commandRunner.ts). Any other
   * program (uv, uvx) runs once, as before.
   */
  run(command: string, args: string[], opts?: { env?: Record<string, string>; cwd?: string }): Promise<CommandResult> {
    return runWithPolicy(command, args, (timeoutMs) => this.runOnce(command, args, opts, timeoutMs));
  }

  /** One try of the command, no retry. `timeoutMs` stops it with code 124. */
  protected async runOnce(
    command: string,
    args: string[],
    opts?: { env?: Record<string, string>; cwd?: string },
    timeoutMs?: number,
  ): Promise<CommandResult> {
    // A bare gh / uv / uvx is resolved to an absolute path first (the host's PATH may be stale).
    let file = command;
    let baseEnv: Record<string, string | undefined> = process.env;
    if ((TOOL_NAMES as readonly string[]).includes(command)) {
      const found = await this.resolve(command as ToolName);
      if (!found.path) {
        return { code: 127, stdout: '', stderr: `${command} is not installed (not on PATH and not in any usual install folder)` };
      }
      file = found.path;
      baseEnv = envWithToolDir(found.path, process.env, this.host.platform);
    }
    return new Promise((resolve) => {
      const started = Date.now();
      let stopped = false;
      let timer: NodeJS.Timeout | undefined;
      const child = execFile(
        file,
        args,
        { env: opts?.env ? { ...baseEnv, ...opts.env } : baseEnv, cwd: opts?.cwd, windowsHide: true, maxBuffer: this.maxBuffer },
        (err, stdout, stderr) => {
          clearTimeout(timer);
          if (!err) {
            resolve({ code: 0, stdout, stderr });
            return;
          }
          const errno = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string };
          if (timeoutMs && stopped) {
            // The limit passed and the command was stopped: not "not installed", and not an exit code of its own.
            if (command === 'git') clearOwnIndexLock(args, opts?.cwd ?? process.cwd(), started);
            resolve({ code: TIMED_OUT_CODE, stdout: stdout ?? '', stderr: `${command} did not finish within ${Math.round(timeoutMs / 1000)} s and was stopped` });
            return;
          }
          if (typeof errno.code === 'number') {
            // The process ran and exited non-zero.
            resolve({ code: errno.code, stdout: stdout ?? '', stderr: stderr ?? '' });
            return;
          }
          if (errno.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            // The program ran and printed more than we keep: it is not missing.
            resolve({ code: 1, stdout: stdout ?? '', stderr: `${command} printed more than ${Math.round(this.maxBuffer / (1024 * 1024))} MB, more than J.O.B.S reads in one go (${errno.code})` });
            return;
          }
          if (typeof errno.code === 'string' && !NOT_INSTALLED_CODES.has(errno.code)) {
            // Some other spawn error: say what it was instead of calling the tool missing.
            resolve({ code: 1, stdout: stdout ?? '', stderr: `${command} could not run (${errno.code}): ${errno.message}` });
            return;
          }
          // Spawn itself failed because the command isn't there (ENOENT and friends).
          resolve({ code: 127, stdout: stdout ?? '', stderr: stderr || errno.message });
        },
      );
      // The whole tree, not only the program: a hook's test run would work on unseen after its git is gone.
      if (timeoutMs) {
        timer = setTimeout(() => {
          stopped = true;
          killTree(child.pid);
        }, timeoutMs);
      }
    });
  }
}

// No HTTP probe: J.O.B.S has no network path of its own ("nothing leaves except via gh, the Atlassian MCP, Copilot").
// The `/jira` and `/confluence` context paths are detected through the connector (atlassianProbe.ts).

export function defaultMcpConfigPath(userDataDir: string): string {
  return path.join(userDataDir, 'mcp.json');
}
