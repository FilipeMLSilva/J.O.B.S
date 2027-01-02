// The model seam of the headless host. The E3 decision
// (the design notes): the Copilot CLI
// in programmatic mode, spawned as a child process, with a fake for tests.
// Rust never touches the network; this is the only place a model call leaves,
// and it leaves through a subprocess, never fetch/http.

import { spawn } from 'node:child_process';
import { aiTurn } from '../../extension/src/pace/ai.js';
import { background } from '../../extension/src/pace/pace.js';
import { tunable } from '../../extension/src/resilience/tunables.js';
import { retryEmptyOutput } from '../../extension/src/modelProvider.js';

/** J6: a checker reads the real files. Its working directory is the checkout, `addDirs` are extra repos, and the
 * tools are exactly view, grep and glob: no shell, no edits. */
export interface CheckoutAccess {
  cwd: string;
  addDirs?: string[];
}

export interface CompleteOptions {
  checkout?: CheckoutAccess;
  /** The model for this call (`--model`); unset leaves it to the transport's own `model`, then the CLI's default. */
  model?: string;
}

export interface ModelTransport {
  complete(prompt: string, options?: CompleteOptions): Promise<string>;
}

/** Deterministic stand-in; by default echoes the prompt, like the golden fixtures' recorder. */
export class FakeModelTransport implements ModelTransport {
  readonly prompts: string[] = [];
  constructor(private readonly responder: (prompt: string) => string | Promise<string> = (p) => p) {}
  readonly options: (CompleteOptions | undefined)[] = [];
  async complete(prompt: string, options?: CompleteOptions): Promise<string> {
    this.prompts.push(prompt);
    this.options.push(options);
    return this.responder(prompt);
  }
}

export interface CopilotCliOptions {
  /** Executable name or path; default `copilot`. */
  command?: string;
  /** Arguments placed before the fixed ones (for `npx`-style launchers and tests). */
  commandArgs?: string[];
  model?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  cwd?: string;
}

/** The one tool name no install has. `--available-tools=<this>` leaves the model with nothing it can call. */
export const NO_TOOLS = 'none_such_tool';

/** `copilot -s --no-ask-user --available-tools=none_such_tool [--model m]` with the prompt on stdin, for every
 * text-only call (J16).
 * Non-interactive mode does NOT deny every tool: with no tool option the model ran `bash` in 3 of 8 calls (field
 * run, 2026-10-06). `--available-tools=` with an EMPTY value is ignored (it removes nothing; deny rules beat
 * allow rules), but a list holding only a name that matches no tool leaves the model with none: 0 of 9 calls ran
 * one. List options must be written `--flag=value`, never `--flag value`. No `--allow-tool` either.
 * Re-check this after every Copilot CLI upgrade. */
export function copilotArgs(model?: string): string[] {
  return ['-s', '--no-ask-user', `--available-tools=${NO_TOOLS}`, ...(model ? ['--model', model] : [])];
}

/** The read-only tool list a checker is given (J6). */
export const CHECKER_TOOLS = 'view,grep,glob';

/** `copilot -s --no-ask-user --available-tools=view,grep,glob --add-dir <checkout> [--add-dir <repo>]... [--model m]`,
 * run with the checkout as its working directory. The model can read and search files and can do nothing else: no
 * shell, no edit tool, no `--allow-tool`. */
export function checkerArgs(access: CheckoutAccess, model?: string): string[] {
  const dirs = [access.cwd, ...(access.addDirs ?? [])].filter((d, i, all) => d && all.indexOf(d) === i);
  return ['-s', '--no-ask-user', `--available-tools=${CHECKER_TOOLS}`, ...dirs.flatMap((d) => ['--add-dir', d]), ...(model ? ['--model', model] : [])];
}

export class CopilotCliTransport implements ModelTransport {
  constructor(private readonly options: CopilotCliOptions = {}) {}

  /** J13: the CLI sometimes exits 0 with no output (its stdout is lost at shutdown). A blank answer is asked for
   * again, 3 attempts in all; an error (not installed, non-zero exit, timeout) is never retried. */
  complete(prompt: string, options?: CompleteOptions): Promise<string> {
    // Nobody clicked here, so a limit is waited out (pace/ai.ts)
    return background({ what: 'headless' }, () => retryEmptyOutput(() => aiTurn(() => this.completeOnce(prompt, options)), 'the Copilot CLI'));
  }

  /** One spawn. Resolves with the trimmed stdout, which may be empty. */
  private completeOnce(prompt: string, call?: CompleteOptions): Promise<string> {
    const { command = 'copilot', commandArgs = [], env, timeoutMs = tunable('timeout.model.cliMs'), cwd } = this.options;
    const model = call?.model ?? this.options.model;
    const access = call?.checkout;
    return new Promise<string>((resolve, reject) => {
      const child = spawn(command, [...commandArgs, ...(access ? checkerArgs(access, model) : copilotArgs(model))], {
        cwd: access ? access.cwd : cwd,
        env: env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      let out = '';
      let err = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(`the Copilot CLI did not answer within ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);
      // Streamed to the end (no buffer cap, nothing read only after exit). A decoder keeps a multi-byte character
      // that straddles two chunks whole; `chunk.toString()` per chunk would corrupt it.
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c: string) => (out += c));
      child.stderr.on('data', (c: string) => (err += c));
      child.stdin.on('error', () => {});
      child.on('error', (e: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        reject(
          new Error(
            e.code === 'ENOENT'
              ? `the Copilot CLI ('${command}') is not installed or not on PATH (npm install -g @github/copilot)`
              : `the Copilot CLI could not start: ${e.message}`,
          ),
        );
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`the Copilot CLI exited with code ${code}: ${err.trim().slice(0, 300)}`));
          return;
        }
        resolve(out.trim());
      });
      child.stdin.end(prompt);
    });
  }
}
