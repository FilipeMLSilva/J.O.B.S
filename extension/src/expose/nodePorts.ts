// The real process and file-watcher ports of Expose (build steps, live mode). `vscode`-free, so the sandbox's live
// scenarios (x01 to x03) run the very same code the extension does. Never opens a console window.

import * as fs from 'node:fs';
import * as os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { loginShellPathReader, resolveToolPath } from './toolPath.js';
import type { LivePorts } from './live.js';
import type { BuildPorts, BuildStep } from './source.js';

/** Quote an argument for a Windows shell (npm and npx are .cmd shims there, so they need one). */
function shellQuote(s: string): string {
  return /\s/.test(s) ? `"${s}"` : s;
}

/** The PATH node, npm and cargo are found with: the editor's, the login shell's (read once) and the common install places. */
const loginPath = loginShellPathReader({
  platform: process.platform,
  shell: process.env.SHELL,
  run: (shell, timeoutMs) =>
    new Promise((resolve, reject) => {
      execFile(shell, ['-lc', 'echo $PATH'], { timeout: timeoutMs, windowsHide: true }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    }),
});
const dirExists = (d: string): boolean => {
  try {
    return fs.statSync(d).isDirectory();
  } catch {
    return false;
  }
};
const listDirNames = (d: string): string[] => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};
async function toolPathFor(stepEnv: Record<string, string> | undefined): Promise<{ key: string; value: string }> {
  const key = Object.keys({ ...process.env, ...stepEnv }).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
  const editorPath = stepEnv?.[key] ?? process.env[key];
  const value = resolveToolPath({ platform: process.platform, editorPath, loginShellPath: await loginPath(), home: os.homedir(), programFiles: process.env.ProgramFiles, exists: dirExists, listDirs: listDirNames });
  return { key, value };
}

/** The real process port: streams each output line, never throws, and never opens a console window. */
export function realBuildPorts(): BuildPorts {
  const win = process.platform === 'win32';
  const start = async (step: BuildStep, onLine: (line: string) => void): Promise<number> => {
    const tp = await toolPathFor(step.env);
    const env = { ...process.env, ...step.env, [tp.key]: tp.value };
    return new Promise((resolve) => {
      let pending = '';
      const feed = (chunk: Buffer) => {
        pending += chunk.toString('utf8');
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? '';
        lines.forEach(onLine);
      };
      const child = win
        ? spawn(shellQuote(step.cmd), step.args.map(shellQuote), { cwd: step.cwd, env, shell: true, windowsHide: true })
        : spawn(step.cmd, step.args, { cwd: step.cwd, env });
      child.stdout?.on('data', feed);
      child.stderr?.on('data', feed);
      child.on('error', (err) => {
        onLine(`could not start ${step.cmd}: ${err.message}`);
        resolve(127);
      });
      child.on('close', (code) => {
        if (pending) onLine(pending);
        resolve(code ?? 1);
      });
    });
  };
  return {
    probe: async (cmd) => {
      let first: string | undefined;
      const code = await start({ cmd, args: ['--version'], cwd: os.homedir() }, (l) => (first ??= l.trim()));
      return code === 0 ? first || cmd : undefined;
    },
    run: start,
  };
}

/** The real ports of live mode: the build process port above, a recursive file watcher, the environment and timers. */
export function realLivePorts(): LivePorts {
  return {
    ...realBuildPorts(),
    watch: (dir, onChange) => {
      let watcher: fs.FSWatcher | undefined;
      try {
        // The long, real path: on Windows a short (8.3) alias makes libuv's recursive watcher abort the whole process.
        watcher = fs.watch(fs.realpathSync.native(dir), { recursive: true }, (_event, name) => {
          if (name) onChange(String(name));
        });
        watcher.on('error', () => undefined);
      } catch (err) {
        console.log(`[jobs-live] could not watch ${dir}: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { close: () => watcher?.close() };
    },
    env: () => process.env,
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
}
