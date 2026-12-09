// Opens the Atlassian MCP connection on first use (which is when the user is
// asked for the token) and reuses it for the session. If the server process
// dies, the next call reconnects instead of failing forever. Free of
// `vscode`; the production `connect` (wizard launcher + secret prompt) is
// supplied by panel.ts.
//

import { RpcError } from '../rpc.js';
import { McpTimeoutError } from '../wizard/mcpStages.js';
import type { McpConnection } from '../wizard/ports.js';
import { resilience, type ResilienceSink } from '../resilience/report.js';
import { backoffMs, isTransientText } from '../resilience/retry.js';
import { tunable } from '../resilience/tunables.js';
import { McpConnectionToolCaller } from './mcpTools.js';
import type { McpToolCaller } from './ports.js';

/** A tool that only reads. Anything else is treated as a write, and a write is never repeated. */
export function isReadTool(name: string): boolean {
  return /^confluence_(get|search|list|find|read|batch_get)/.test(name);
}

/** The text of a tool result that says it failed (`isError: true`), or undefined when it did not. */
function toolErrorText(result: unknown): string | undefined {
  if (!result || typeof result !== 'object' || (result as { isError?: unknown }).isError !== true) return undefined;
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return 'the tool reported an error';
  const text = content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join(' ').trim();
  return text || 'the tool reported an error';
}

export interface LazyMcpDeps {
  now?: () => number;
  sink?: ResilienceSink;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One connection and what is using it. */
interface Conn {
  promise: Promise<McpConnectionToolCaller>;
  /** Calls running on it now. */
  active: number;
  /** No new call may start on it; it is closed when the last running call ends. */
  retired: boolean;
  /** When the connect finished (ms); undefined while it is still connecting. */
  settledAt?: number;
  closed?: boolean;
}

/** What `restart` did, for the log and the tests. */
export type RestartOutcome = 'restarted' | 'not-connected' | 'still-connecting' | 'newer-than-change';

export class LazyMcpTools implements McpToolCaller {
  private conn: Conn | undefined;
  private readonly deps: LazyMcpDeps;

  constructor(
    private readonly connect: () => Promise<McpConnection>,
    deps: LazyMcpDeps = {},
  ) {
    this.deps = deps;
  }

  /** True once a connection has been opened (or is opening) this session, so a caller can avoid triggering the token prompt. */
  get connected(): boolean {
    return this.conn !== undefined;
  }

  /**
   * The token or the `mcp.json` config changed, so the running connector (its child process holds the OLD environment) must go.
   * New calls start a fresh one at once; a call that is running on the old one is allowed to finish, and then it is closed (a write in
   * flight is never cut off). A connector that is still starting is left alone: it reads the config and the token as it starts, so it
   * already has the new ones. `changedAt` is when the change happened: a connection that finished connecting after it is already new.
   */
  restart(changedAt?: number): RestartOutcome {
    const conn = this.conn;
    if (!conn) return 'not-connected';
    if (conn.settledAt === undefined) return 'still-connecting';
    if (changedAt !== undefined && conn.settledAt >= changedAt) return 'newer-than-change';
    this.conn = undefined;
    conn.retired = true;
    this.closeIfIdle(conn);
    return 'restarted';
  }

  private closeIfIdle(conn: Conn): void {
    if (conn.retired && conn.active === 0) this.close(conn);
  }

  private close(conn: Conn): void {
    if (conn.closed) return;
    conn.closed = true;
    void conn.promise.then((c) => c.close()).catch(() => undefined);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const read = isReadTool(name);
    const maxRepeats = read ? Math.max(0, tunable('retry.mcp.attempts') - 1) : 0;
    const maxRestarts = read ? tunable('retry.mcp.restarts') : 0;
    const sink = this.deps.sink ?? resilience;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let repeats = 0;
    let restarts = 0;
    let first: string | undefined;
    for (;;) {
      try {
        const result = await this.once(name, args);
        const bad = toolErrorText(result);
        if (bad !== undefined && read && isTransientText(bad) && repeats < maxRepeats) {
          first ??= bad;
          repeats++;
          await sleep(backoffMs(repeats + 1, tunable('retry.baseMs'), tunable('retry.capMs'), 0.2, this.deps.random));
          continue;
        }
        if (repeats + restarts > 0 && bad === undefined) {
          sink.report({ kind: restarts > 0 ? 'mcp_restart' : 'mcp_tool_retry', outcome: 'recovered', attempts: repeats + restarts + 1, subject: name, via: restarts > 0 ? 'restart' : 'retry', stage: 'call', ...(first ? { sample: first } : {}) });
        }
        return result;
      } catch (err) {
        const text = message(err);
        first ??= text;
        const kind = classify(err);
        if (err instanceof ConnectFailure) throw err.original;
        if (kind === 'connect') throw err; // the token prompt was dismissed, the connector never offered the tool: the person fixes it, a repeat cannot
        const transport = kind === 'transport' || kind === 'start-timeout';
        if (read && transport && restarts < maxRestarts) {
          restarts++; // `once` already dropped the dead connection; the next try starts a fresh one
          await sleep(backoffMs(2, tunable('retry.baseMs'), tunable('retry.capMs'), 0.2, this.deps.random));
          continue;
        }
        if (read && !transport && isTransientText(text) && repeats < maxRepeats) {
          repeats++;
          await sleep(backoffMs(repeats + 1, tunable('retry.baseMs'), tunable('retry.capMs'), 0.2, this.deps.random));
          continue;
        }
        const tried = repeats + restarts + 1;
        if (transport || (read && isTransientText(text))) {
          sink.report({ kind: restarts > 0 || transport ? 'mcp_restart' : 'mcp_tool_retry', outcome: 'gave-up', attempts: tried, subject: name, via: restarts > 0 ? 'restart' : repeats > 0 ? 'retry' : 'none', stage: 'call', sample: first ?? text });
          throw withNextStep(err, read, tried, restarts);
        }
        throw err;
      }
    }
  }

  /** One try: connect if needed, call once. A transport failure drops the dead connection so the next try reconnects. */
  private async once(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.conn) {
      const fresh: Conn = { promise: undefined as never, active: 0, retired: false };
      fresh.promise = this.connect().then((connection) => {
        fresh.settledAt = (this.deps.now ?? Date.now)();
        return new McpConnectionToolCaller(connection);
      });
      this.conn = fresh;
    }
    const conn = this.conn;
    let caller: McpConnectionToolCaller;
    try {
      caller = await conn.promise;
    } catch (err) {
      if (this.conn === conn) this.conn = undefined; // e.g. the token prompt was dismissed; ask again next time
      throw new ConnectFailure(err);
    }
    conn.active++;
    try {
      return await caller.callTool(name, args);
    } catch (err) {
      if (!(err instanceof RpcError)) {
        // Transport failure (server exited, pipe closed, a start that did not finish): reconnect next time.
        if (this.conn === conn) this.dispose();
      }
      throw err;
    } finally {
      conn.active--;
      this.closeIfIdle(conn);
    }
  }

  dispose(): void {
    const conn = this.conn;
    this.conn = undefined;
    if (!conn) return;
    conn.retired = true;
    this.close(conn);
  }
}

/** The connect step failed (token, launcher, J17 tool check): not a transport failure, never repeated. Unwrapped before it leaves. */
class ConnectFailure extends Error {
  constructor(readonly original: unknown) {
    super(message(original));
  }
}

type FailureKind = 'connect' | 'transport' | 'start-timeout' | 'answered';

function classify(err: unknown): FailureKind {
  if (err instanceof ConnectFailure) return 'connect';
  if (err instanceof RpcError) return 'answered';
  // A start that did not finish in the person's time limit is not started again: the message already says it is a timeout and what to raise.
  if (err instanceof McpTimeoutError) return err.stage === 'call' ? 'answered' : 'connect';
  return 'transport';
}

function withNextStep(err: unknown, read: boolean, tried: number, restarts: number): Error {
  const base = message(err);
  const tail = read
    ? ` J.O.B.S ${restarts > 0 ? `started the connector again ${restarts} time${restarts === 1 ? '' : 's'} and ` : ''}tried ${tried} time${tried === 1 ? '' : 's'}. Next step: check that Confluence is reachable (VPN) and that uvx can start the connector, then run it again.`
    : ' This was a WRITE, so J.O.B.S did not repeat it: it may or may not have been applied. Next step: look in Confluence to see whether it was, and only then do it again.';
  const out = new Error(`${base}${base.endsWith('.') ? '' : '.'}${tail}`);
  (out as { cause?: unknown }).cause = err;
  return out;
}
