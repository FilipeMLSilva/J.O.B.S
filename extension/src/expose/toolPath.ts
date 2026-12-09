// Live mode and Expose builds need `node`, `npm` and `cargo`. A GUI-launched editor (macOS Dock, Linux launcher) starts with a short PATH
// that lacks them, though the person's shell has them. The PATH used to find them is: the editor's own PATH, then
// the login shell's PATH (read once, with a timeout), then the common install places that exist. Pure and cross-platform: the real
// reads (process, folders) are passed in, so a test can fake any machine.

import * as nodePath from 'node:path';

export interface ToolPathInput {
  platform: NodeJS.Platform;
  /** The editor's own PATH (`process.env.PATH`; `Path` on Windows). */
  editorPath: string | undefined;
  /** The output of `$SHELL -lc 'echo $PATH'`, when it could be read. */
  loginShellPath?: string | undefined;
  home: string;
  /** Windows: `ProgramFiles`, for `nodejs`. */
  programFiles?: string | undefined;
  exists(dir: string): boolean;
  /** Child folder names of `dir` (the nvm versions); `[]` when it cannot be listed. */
  listDirs(dir: string): string[];
}

/** The login shell's PATH from its stdout: the last non-empty line (rc files may print a banner), if it looks like a PATH. */
export function parseShellPath(stdout: string): string | undefined {
  const line = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .pop();
  return line && line.includes('/') && !/\s{2,}/.test(line) ? line : undefined;
}

/** Install places beyond PATH, existing ones only. nvm versions newest-name first. */
export function commonToolDirs(i: Pick<ToolPathInput, 'platform' | 'home' | 'programFiles' | 'exists' | 'listDirs'>): string[] {
  const p = i.platform === 'win32' ? nodePath.win32 : nodePath.posix;
  const out: string[] = [];
  if (i.platform === 'win32') {
    out.push(p.join(i.programFiles ?? 'C:\Program Files', 'nodejs'), p.join(i.home, '.cargo', 'bin'));
  } else {
    if (i.platform === 'darwin') out.push('/opt/homebrew/bin', '/opt/homebrew/sbin');
    out.push('/usr/local/bin', p.join(i.home, '.cargo', 'bin'), p.join(i.home, '.volta', 'bin'));
    const nvm = p.join(i.home, '.nvm', 'versions', 'node');
    for (const v of [...i.listDirs(nvm)].sort().reverse()) out.push(p.join(nvm, v, 'bin'));
    out.push(p.join(i.home, '.local', 'bin'));
  }
  return out.filter((d) => i.exists(d));
}

/** The PATH to run tools with: editor PATH, then the login shell's, then the common places; each folder once. */
export function resolveToolPath(i: ToolPathInput): string {
  const sep = i.platform === 'win32' ? ';' : ':';
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (dir: string): void => {
    const key = i.platform === 'win32' ? dir.toLowerCase() : dir;
    if (dir && !seen.has(key)) {
      seen.add(key);
      out.push(dir);
    }
  };
  for (const d of (i.editorPath ?? '').split(sep)) add(d);
  if (i.platform !== 'win32') for (const d of (i.loginShellPath ?? '').split(':')) add(d);
  for (const d of commonToolDirs(i)) add(d);
  return out.join(sep);
}

export interface ShellRunner {
  /** Runs `shell -lc 'echo $PATH'`; resolves its stdout, rejects on error. */
  (shell: string, timeoutMs: number): Promise<string>;
}

/** Reads the login shell's PATH once. Never throws and never waits longer than `timeoutMs`; Windows has no login shell. */
export function loginShellPathReader(deps: { platform: NodeJS.Platform; shell: string | undefined; run: ShellRunner; timeoutMs?: number }): () => Promise<string | undefined> {
  let cached: Promise<string | undefined> | undefined;
  return () => {
    cached ??= (async () => {
      if (deps.platform === 'win32' || !deps.shell) return undefined;
      const timeoutMs = deps.timeoutMs ?? 3000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const out = await Promise.race([
          deps.run(deps.shell, timeoutMs),
          new Promise<string>((_, reject) => {
            timer = setTimeout(() => reject(new Error('timed out')), timeoutMs);
          }),
        ]);
        return parseShellPath(out);
      } catch {
        return undefined;
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    return cached;
  };
}
