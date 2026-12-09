// Production wiring for `McpLauncher` (ports.ts): spawns the pinned `uvx`
// MCP server (or, in tests, the mock fixture under
// test-fixtures/mock-mcp/) as a real child process and speaks the same
// Content-Length-framed JSON-RPC 2.0 that jobs-bridge/rpc.ts already
// implement — MCP's stdio transport is JSON-RPC 2.0 too, so reusing that
// framing is a deliberate choice, not a shortcut. This is the one file in
// the wizard allowed to import `node:child_process`; atlassianStep.ts only
// ever sees the `McpConnection` interface.
//
// Two rules that came from a real install:
//  - `uvx` is spawned by the absolute path the shared resolver found (the
//    extension host's PATH is often stale), and a missing uv is reported
//    before anything is spawned, with the install command.
//  - A child that fails to start or dies reports that ONE root error. The
//    second call on a dead connection used to say "JsonRpcConnection is
//    closed", which hid the cause; now every later call repeats the root error.

import { spawn } from 'node:child_process';
import { JsonRpcConnection } from '../rpc.js';
import type { McpConnection, McpLauncher } from './ports.js';
import { envWithToolDir, nodeResolveHost, resolveTool, uvMissingMessage, type ResolveHost } from './toolResolver.js';

const RESOLVED_COMMANDS = new Set(['uv', 'uvx']);

export class NodeMcpLauncher implements McpLauncher {
  /** `command`/`args` are pinned once at construction — production wiring
   * pins `uvx mcp-atlassian`; tests pin the mock fixture
   * (`process.execPath`, `[serverPath]`) instead. Either way, nothing about
   * *what* gets spawned varies per call. */
  constructor(
    private readonly command: string = 'uvx',
    private readonly args: string[] = ['mcp-atlassian'],
    private readonly host: ResolveHost = nodeResolveHost(),
    /** Only tests replace this: it lets them see exactly which file was spawned. */
    private readonly spawner: typeof spawn = spawn,
  ) {}

  async launch(env?: Record<string, string>): Promise<McpConnection> {
    let file = this.command;
    let baseEnv: Record<string, string | undefined> = process.env;
    if (RESOLVED_COMMANDS.has(this.command)) {
      const found = await resolveTool(this.command, this.host);
      if (!found.path) throw new Error(uvMissingMessage(this.host.platform));
      file = found.path;
      baseEnv = envWithToolDir(found.path, process.env, this.host.platform);
    }

    const child = this.spawner(file, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env ? { ...baseEnv, ...env } : baseEnv,
      windowsHide: true,
    });

    let rootError: Error | undefined;
    let stderrTail = '';
    // MCP's stdio transport is newline-delimited JSON. (This used to send Content-Length frames, which a real
    // mcp-atlassian never answers: the connect then waited forever.)
    const connection = new JsonRpcConnection({ write: (chunk) => child.stdin.write(chunk), framing: 'newline' });
    const fail = (err: Error): void => {
      rootError ??= err;
      connection.close(rootError);
    };
    child.stdout.on('data', (chunk: Buffer) => connection.feed(chunk));
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + String(chunk)).slice(-400);
    });
    // Same rationale as sidecarManager.ts: a write/pipe error after the
    // child has died must not become an unhandled 'error' crash.
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    child.on('exit', (code, signal) => {
      const why = stderrTail.trim();
      fail(new Error(`mcp server exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${why ? `: ${why}` : ''}`));
    });

    // Wait until the process really started: a spawn failure (ENOENT, EACCES) is reported here, once.
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', (err: NodeJS.ErrnoException) => {
        const root =
          err.code === 'ENOENT' && RESOLVED_COMMANDS.has(this.command)
            ? new Error(uvMissingMessage(this.host.platform))
            : new Error(`could not start ${this.command}: ${err.message}`);
        fail(root);
        reject(root);
      });
    });
    child.on('error', (err) => fail(err));

    return {
      call: async <T = unknown>(method: string, params?: unknown): Promise<T> => {
        try {
          return await connection.sendRequest<T>(method, params);
        } catch (err) {
          // A dead connection says why it died, not "JsonRpcConnection is closed".
          if (rootError && err instanceof Error && /JsonRpcConnection is closed/.test(err.message)) throw rootError;
          throw err;
        }
      },
      notify: (method: string, params?: unknown) => connection.sendNotification(method, params),
      stderrTail: () => stderrTail.trim(),
      close: () => {
        // Fail anything still waiting, then kill the child (uvx, and with it the server).
        connection.close(rootError ?? new Error('the connection was closed'));
        if (!child.killed) {
          child.kill();
        }
      },
    };
  }
}
