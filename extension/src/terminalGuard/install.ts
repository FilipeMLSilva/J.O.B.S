// Installs and probes the J.O.B.S terminal guard, a Copilot Chat PreToolUse hook. `vscode`-free (ports for the home folder,
// the shipped script and running `node`); vscodeGuard.ts wires it to the editor.
//
// Where VS Code 1.147 reads hooks (workbench.desktop.main.js line 671): the USER folder `~/.copilot/hooks` (every *.json in it), format
// `{ "version": 1, "hooks": { "preToolUse": [ { "type": "command", "command": "...", "cwd": "...", "env": {...}, "timeout": n } ] } }` (line 707, BAn/wPt/YXr/PAn).
// The script is copied to a STABLE folder (`~/.jobs/terminal-guard`), because a hook whose script path went stale (an extension update) would ERROR, and an
// erroring hook denies every tool call. The command is `node terminal-guard.js` with `cwd` set (no quotes, no spaces: it runs under cmd, PowerShell and sh), so
// node must be on PATH; the probe checks that, and when it is not, NOTHING is installed.
//
// Honesty rule: `protectedNow` is true only when the hook file is registered, `chat.useHooks` is not off and the registered script, run exactly as VS Code runs it,
// denies `git push` and allows `git status`. Whether VS Code has actually loaded and fired it is proven by `fired.json` (written by the script on a real call);
// until then the report says "not yet seen firing in a chat", and the 2.5.0 release E2E must prove it on a real window.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const GUARD_RULE = 'terminal-guard-hook';
export const GUARD_FILE = 'terminal-guard.js';
export const GUARD_HOOK_FILE = 'jobs-terminal-guard.json';
export type GuardMode = 'enforce' | 'warn';

export interface RunResult {
  status: number | null;
  stdout: string;
}
export type RunPort = (cmd: string, args: string[], opts: { cwd?: string; input?: string; env?: Record<string, string>; timeoutMs: number }) => RunResult;

const realRun: RunPort = (cmd, args, o) => {
  try {
    const r = spawnSync(cmd, args, { cwd: o.cwd, input: o.input, encoding: 'utf8', timeout: o.timeoutMs, windowsHide: true, env: { ...process.env, ...(o.env ?? {}) } });
    return { status: r.status, stdout: r.stdout ?? '' };
  } catch {
    return { status: null, stdout: '' };
  }
};

export interface GuardEnv {
  home: string;
  /** The shipped `hooks/terminal-guard.js` (install only). */
  hookSource?: string;
  mode: GuardMode;
  /** The user's `chat.useHooks` (undefined = VS Code's default, true). */
  chatUseHooks: boolean | undefined;
  run?: RunPort;
}

export interface GuardReport {
  protectedNow: boolean;
  /** The hook file or script was (re)written by this call. */
  changed: boolean;
  firedCount: number;
  lastFiredAt?: string;
  lines: string[];
  /** Set exactly when `protectedNow` is false: the plain note for Needs you. */
  needsYou?: string;
}

export const guardDir = (home: string): string => join(home, '.jobs', 'terminal-guard');
export const guardHookPath = (home: string): string => join(home, '.copilot', 'hooks', GUARD_HOOK_FILE);

function hookConfig(home: string, mode: GuardMode): string {
  return `${JSON.stringify({ version: 1, hooks: { preToolUse: [{ type: 'command', command: `node ${GUARD_FILE}`, cwd: guardDir(home), env: { JOBS_TERMINAL_GUARD_MODE: mode }, timeout: 10 }] } }, null, 2)}\n`;
}

function writeIfChanged(file: string, text: string): boolean {
  try {
    if (readFileSync(file, 'utf8') === text) return false;
  } catch {
    // not there yet
  }
  mkdirSync(join(file, '..'), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  if (!readFileSync(tmp, 'utf8').length) throw new Error(`refusing to replace ${file} with an empty file`);
  renameSync(tmp, file);
  return true;
}

function fired(home: string): { count: number; lastAt?: string } {
  try {
    const j = JSON.parse(readFileSync(join(guardDir(home), 'fired.json'), 'utf8')) as { count?: unknown; lastAt?: unknown };
    return { count: typeof j.count === 'number' ? j.count : 0, ...(typeof j.lastAt === 'string' ? { lastAt: j.lastAt } : {}) };
  } catch {
    return { count: 0 };
  }
}

const NOTE_TAIL = ' Until it is fixed, J.O.B.S cannot stop a terminal `git push`, `gh pr merge`, an approval or an AWS change under Allow all (see KNOWN-LIMITATIONS).';

function notProtected(why: string, lines: string[], changed: boolean, home: string): GuardReport {
  const f = fired(home);
  return { protectedNow: false, changed, firedCount: f.count, ...(f.lastAt ? { lastFiredAt: f.lastAt } : {}), lines: [...lines, `Terminal guard: not protected. ${why}`], needsYou: `The J.O.B.S terminal guard is not protecting this machine: ${why}${NOTE_TAIL}` };
}

/** Checks the registered guard WITHOUT changing anything: file present and well formed, hooks not switched off, the script answers as it must. */
export function probeTerminalGuard(env: GuardEnv): GuardReport {
  const run = env.run ?? realRun;
  const lines: string[] = [];
  const hookFile = guardHookPath(env.home);
  if (!existsSync(hookFile)) return notProtected('the hook file is not registered (no hook file in ~/.copilot/hooks).', lines, false, env.home);
  let entry: { type?: unknown; command?: unknown; cwd?: unknown; env?: Record<string, unknown> } | undefined;
  try {
    entry = (JSON.parse(readFileSync(hookFile, 'utf8')) as { hooks?: { preToolUse?: Array<typeof entry> } }).hooks?.preToolUse?.[0];
  } catch {
    entry = undefined;
  }
  if (!entry || entry.type !== 'command' || typeof entry.command !== 'string' || typeof entry.cwd !== 'string') return notProtected('the hook file is not in the shape VS Code reads.', lines, false, env.home);
  if (!existsSync(join(entry.cwd, GUARD_FILE))) return notProtected(`the guard script is missing (${join(entry.cwd, GUARD_FILE)}).`, lines, false, env.home);
  lines.push('Terminal guard: registered in ~/.copilot/hooks.');
  const mode: GuardMode = entry.env?.JOBS_TERMINAL_GUARD_MODE === 'warn' ? 'warn' : 'enforce';
  const ask = (command: string): string => {
    const r = run('node', [GUARD_FILE], { cwd: entry!.cwd as string, input: JSON.stringify({ jobs_probe: true, command }), env: { JOBS_TERMINAL_GUARD_MODE: mode, JOBS_TERMINAL_GUARD_STATE: 'off' }, timeoutMs: 15_000 });
    try {
      return (JSON.parse(r.stdout) as { decision?: string }).decision ?? '';
    } catch {
      return '';
    }
  };
  const pushed = ask('git push origin main');
  const status = ask('git status');
  const wantPush = mode === 'warn' ? 'ask' : 'deny';
  if (pushed !== wantPush || status !== 'allow') {
    return notProtected(`the guard script did not answer as it must (git push -> "${pushed || 'nothing'}", wanted "${wantPush}"; git status -> "${status || 'nothing'}", wanted "allow").`, lines, false, env.home);
  }
  lines.push(`Terminal guard: the script answers correctly (${mode === 'warn' ? 'Warn: it asks instead of denying' : 'Enforce: it denies'}).`);
  if (env.chatUseHooks === false) return notProtected('chat.useHooks is switched off in your user settings, so VS Code ignores every hook. Turn it on (it is on by default).', lines, false, env.home);
  const f = fired(env.home);
  lines.push(f.count > 0 ? `Terminal guard: seen firing in a chat ${f.count} time(s), last ${f.lastAt ?? 'at an unknown time'}.` : 'Terminal guard: not yet seen firing in a chat (it is proven by the first terminal call of a chat; the release E2E proves it on a real window).');
  if (mode === 'warn') lines.push('Terminal guard: the rule is on Warn (jobs.rules.warn), so VS Code asks you instead of refusing.');
  return { protectedNow: true, changed: false, firedCount: f.count, ...(f.lastAt ? { lastFiredAt: f.lastAt } : {}), lines };
}

/** Installs (or updates) the guard, then probes it. Writes nothing when node cannot run or the shipped script is missing. */
export function installTerminalGuard(env: GuardEnv): GuardReport {
  const run = env.run ?? realRun;
  const lines: string[] = [];
  if (!env.hookSource || !existsSync(env.hookSource)) return notProtected('the guard script that ships with J.O.B.S was not found, so nothing was installed.', lines, false, env.home);
  const v = run('node', ['--version'], { timeoutMs: 10_000 });
  if (v.status !== 0) return notProtected('node is not on your PATH, and the guard runs as a node script, so nothing was installed (a hook that cannot run would block every tool call). Install Node.js, then reopen the Setup Wizard.', lines, false, env.home);
  let changed = false;
  try {
    changed = writeIfChanged(join(guardDir(env.home), GUARD_FILE), readFileSync(env.hookSource, 'utf8'));
    changed = writeIfChanged(guardHookPath(env.home), hookConfig(env.home, env.mode)) || changed;
  } catch (e) {
    return notProtected(`writing the hook failed (${e instanceof Error ? e.message.slice(0, 120) : 'unknown error'}).`, lines, changed, env.home);
  }
  if (changed) lines.push('Terminal guard: installed in ~/.copilot/hooks (user scope), script in ~/.jobs/terminal-guard.');
  const probed = probeTerminalGuard(env);
  return { ...probed, changed, lines: [...lines, ...probed.lines] };
}
