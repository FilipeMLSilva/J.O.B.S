// Owns the sidecar's lifecycle: spawns `jobs-core serve`, performs the
// `initialize` version handshake, and auto-restarts with exponential
// backoff when it exits unexpectedly. Free of `vscode` so it is unit
// testable with a plain Node fixture process standing in for jobs-core
// (the design notes, milestone A2, M2).

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as fs from 'node:fs';
import { connectLocal, listenLocal, type LocalServer, type LocalSocket } from './sidecarTransport.js';
import { FrameDecoder, JsonRpcConnection, RpcError, encodeFrame, type RequestHandler } from './rpc.js';
import { asModelRequestParams, type ModelProvider } from './modelProvider.js';
import { PROTOCOL_VERSION } from './protocol.js';
import { inScopeOf, withScope } from './sidecarScope.js';
import type { SidecarLock } from './lock.js';
import type { SidecarCommand } from './sidecarCommand.js';

export interface BackoffOptions {
  /** Delay before the first restart attempt. */
  initialMs: number;
  /** Ceiling the delay backs off to. */
  maxMs: number;
  /** Growth factor applied after each restart that happens before `stableAfterMs`. */
  multiplier: number;
  /** Uptime after which a crash is treated as a fresh problem, resetting the delay. */
  stableAfterMs: number;
}

const DEFAULT_BACKOFF: BackoffOptions = {
  initialMs: 100,
  maxMs: 2000,
  multiplier: 2,
  stableAfterMs: 5000,
};

export type SidecarState = 'starting' | 'ready' | 'restarting' | 'stopped';

export interface SidecarManagerOptions {
  resolveCommand: () => SidecarCommand;
  modelProvider: ModelProvider;
  lock?: SidecarLock;
  /** Named pipe (Windows) or Unix socket path for cross-window sharing (see `sidecarSocketPath`).
   * Without it, a window that finds the lock held simply defers (the legacy single-window behaviour). */
  socketPath?: string;
  /** How long a later window keeps trying to attach to / take over from the owner. Default 2000. */
  attachTimeoutMs?: number;
  backoff?: Partial<BackoffOptions>;
  onStateChange?: (state: SidecarState) => void;
  /** The process could not be spawned, or died at once from a signal. Reported
   * for guidance only; restart handling is unchanged. */
  onSpawnProblem?: (problem: { code?: string; message?: string; signal?: string }) => void;
  log?: (message: string) => void;
}

/** Resolves/rejects together, then gets replaced wholesale on the next disconnect. */
interface ReadyGate {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: Error) => void;
}

function freshGate(): ReadyGate {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // A gate that is rejected while nobody is awaiting it (a restart replaced it) must not
  // become an unhandled rejection; every real awaiter still sees the rejection.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

export type SpawnFailureKind = 'missing-binary' | 'permission' | 'killed' | 'exited' | 'other';

/** `start()` rejects with this when the process cannot be spawned or dies before the handshake. */
export class SidecarSpawnError extends Error {
  constructor(
    readonly kind: SpawnFailureKind,
    message: string,
    readonly problem: { code?: string; message?: string; signal?: string },
  ) {
    super(message);
    this.name = 'SidecarSpawnError';
  }
}

export function classifySpawnFailure(
  problem: { code?: string; message?: string; signal?: string },
  command: string,
): SidecarSpawnError {
  if (problem.code === 'ENOENT') {
    return new SidecarSpawnError('missing-binary', `the helper program was not found (${command}); reinstall J.O.B.S or run the build step`, problem);
  }
  if (problem.code === 'EACCES' || problem.code === 'EPERM') {
    return new SidecarSpawnError('permission', `the helper program is not allowed to run (${problem.code}: ${command})`, problem);
  }
  if (problem.signal) {
    return new SidecarSpawnError('killed', `the helper program was killed at once (${problem.signal}); the system may have blocked it`, problem);
  }
  if (problem.code === undefined && problem.message?.startsWith('sidecar exited')) {
    return new SidecarSpawnError('exited', `the helper program exited before it was ready (${problem.message})`, problem);
  }
  return new SidecarSpawnError('other', `the helper program could not be started: ${problem.message ?? problem.code ?? 'unknown error'}`, problem);
}

export class SidecarManager {
  private readonly backoff: BackoffOptions;
  private child: ChildProcessWithoutNullStreams | undefined;
  private connection: JsonRpcConnection | undefined;
  private state: SidecarState = 'stopped';
  private stopRequested = false;
  private currentBackoffMs: number;
  private spawnedAt = 0;
  private gate: ReadyGate = freshGate();
  private restartTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly crashListeners: (() => void)[] = [];
  private readonly stateListeners: ((state: SidecarState) => void)[] = [];
  /** Extra sidecar -> extension request handlers (B8's live-run ports),
   * re-applied to every fresh connection after a restart. */
  private readonly extraHandlers = new Map<string, RequestHandler>();
  /** Cross-window sharing. Owner: `server` relays attached windows' requests to the sidecar. Client: `clientSocket`
   * is the pipe to the owner's relay. Callback rule: the sidecar's outbound `model/request` (and any
   * `onSidecarRequest` method) is always answered by the OWNER window, because the sidecar's wire protocol
   * does not say which window's request caused it. */
  private server: LocalServer | undefined;
  private readonly relayClients = new Set<LocalSocket>();
  private clientSocket: LocalSocket | undefined;

  constructor(private readonly options: SidecarManagerOptions) {
    this.backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
    this.currentBackoffMs = this.backoff.initialMs;
  }

  get currentState(): SidecarState {
    return this.state;
  }

  /** Called each time the process exits without `dispose()` having asked it
   * to (B7's sidecar-crash report hangs off this). */
  onUnexpectedExit(listener: () => void): void {
    this.crashListeners.push(listener);
  }

  /** Additional state observers, beyond the constructor's `onStateChange`. */
  onStateChanged(listener: (state: SidecarState) => void): void {
    this.stateListeners.push(listener);
  }

  private setState(state: SidecarState): void {
    this.state = state;
    this.options.onStateChange?.(state);
    for (const listener of this.stateListeners) listener(state);
  }

  private log(message: string): void {
    this.options.log?.(message);
  }

  /**
   * Start the sidecar. Resolves once the `initialize` handshake succeeds.
   * If another window already owns the sidecar lock, this resolves
   * immediately without spawning a second process (item 17 of
   * the design notes's "Kinks ironed out" — cross-window attach-as-client
   * is a later milestone; for now a second window simply defers).
   */
  async start(): Promise<void> {
    this.stopRequested = false;
    if (this.options.lock) {
      const result = this.options.lock.acquire();
      if (result.status === 'held-by-other') {
        this.log(`sidecar already owned by pid ${result.owner.pid}; not spawning a second one`);
        if (this.options.socketPath) {
          if (await this.attachOrTakeOver()) return this.ready();
          this.log('could not attach to the owning window; running without a sidecar connection');
        }
        this.setState('stopped');
        return;
      }
    }
    this.becomeOwner();
    return this.ready();
  }

  private becomeOwner(): void {
    this.spawnOnce();
    if (this.options.socketPath) this.startRelay(this.options.socketPath);
  }

  /** Later-window path: connect to the owner's relay; if the owner is gone, win the lock and become owner.
   * Resolves true once attached or promoted, false when the timeout passes. */
  private async attachOrTakeOver(): Promise<boolean> {
    const socketPath = this.options.socketPath as string;
    const deadline = Date.now() + (this.options.attachTimeoutMs ?? 2000);
    while (!this.stopRequested && Date.now() < deadline) {
      const socket = await connectLocal(socketPath);
      if (socket) {
        if (this.stopRequested) {
          socket.destroy();
          return false;
        }
        this.attachClient(socket);
        return true;
      }
      if (this.options.lock?.acquire().status === 'acquired') {
        this.log('previous owner is gone; taking over the sidecar');
        this.becomeOwner();
        return true;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  private attachClient(socket: LocalSocket): void {
    this.clientSocket = socket;
    const gate = this.gate;
    const connection = new JsonRpcConnection({ write: (chunk) => void socket.write(chunk) });
    this.connection = connection;
    socket.on('data', (chunk: Buffer) => connection.feed(chunk));
    socket.on('error', () => {});
    socket.on('close', () => {
      connection.close(new Error('lost the owning window'));
      if (this.clientSocket !== socket) return;
      this.clientSocket = undefined;
      if (this.stopRequested) return;
      this.gate = freshGate();
      this.setState('restarting');
      const next = this.gate;
      void this.attachOrTakeOver().then((ok) => {
        if (!ok && !this.stopRequested) {
          next.reject(new Error('lost the owning window and could not take over'));
          this.setState('stopped');
        }
      });
    });
    this.setState('starting');
    void this.handshake(connection, gate);
  }

  /** Owner side: serve attached windows by relaying their requests through this manager. */
  private startRelay(socketPath: string): void {
    if (process.platform !== 'win32') {
      try {
        fs.unlinkSync(socketPath); // we hold the lock, so any file here is a dead owner's leftover
      } catch {
        // none there
      }
    }
    const server = listenLocal(socketPath, (sock) => {
      this.relayClients.add(sock);
      sock.on('close', () => this.relayClients.delete(sock));
      sock.on('error', () => {});
      const reply = (envelope: object): void => {
        if (!sock.destroyed) sock.write(encodeFrame(JSON.stringify({ jsonrpc: '2.0', ...envelope })));
      };
      const decoder = new FrameDecoder((body) => {
        let msg: { id?: number | string; method?: string; params?: unknown };
        try {
          msg = JSON.parse(body);
        } catch {
          return;
        }
        if (msg.method === undefined || msg.id === undefined) return;
        const id = msg.id;
        if (msg.method === 'shutdown') {
          reply({ id, error: { code: -32600, message: 'only the owning window may shut the sidecar down' } });
          return;
        }
        this.request(msg.method, msg.params).then(
          (result) => reply({ id, result: result ?? null }),
          (err) =>
            reply({
              id,
              error:
                err instanceof RpcError
                  ? { code: err.code, message: err.message, data: err.data }
                  : { code: -32603, message: err instanceof Error ? err.message : String(err) },
            }),
        );
      });
      sock.on('data', (chunk: Buffer) => decoder.feed(chunk));
    }, (message) => this.log(message));
    this.server = server;
  }

  private stopRelay(): void {
    this.server?.close();
    this.server = undefined;
    for (const sock of this.relayClients) sock.destroy();
    this.relayClients.clear();
    if (this.options.socketPath && process.platform !== 'win32') {
      try {
        fs.unlinkSync(this.options.socketPath);
      } catch {
        // already gone
      }
    }
  }

  /** Resolves when the sidecar is up and has completed its handshake. */
  ready(): Promise<void> {
    return this.gate.promise;
  }

  private spawnOnce(): void {
    this.setState(this.spawnedAt === 0 ? 'starting' : 'restarting');
    const { command, args, cwd, env } = this.options.resolveCommand();
    this.log(`spawning sidecar: ${command} ${args.join(' ')}`);

    const child = spawn(command, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: env ? { ...process.env, ...env } : undefined,
    });
    this.child = child;
    this.spawnedAt = Date.now();
    const gate = this.gate; // the gate this spawn belongs to; a restart replaces this.gate

    const connection = new JsonRpcConnection({ write: (chunk) => child.stdin.write(chunk) });
    connection.onRequest('model/request', (params) =>
      inScopeOf(params, (p) => this.options.modelProvider.requestCompletion(asModelRequestParams(p))),
    );
    for (const [method, handler] of this.extraHandlers) {
      connection.onRequest(method, handler);
    }
    child.stdout.on('data', (chunk: Buffer) => connection.feed(chunk));
    child.stderr.on('data', (chunk: Buffer) => this.log(`sidecar stderr: ${chunk.toString('utf8')}`));
    // A write can land after the process has already died (e.g. a request
    // sent in the brief window between a kill and Node delivering the
    // child's 'exit' event). Node treats an unhandled 'error' on a stream as
    // fatal, so these no-op handlers turn "the pipe broke" into what it
    // already is elsewhere here: a connection that will be closed and
    // retried, not a crashed extension host.
    child.stdin.on('error', () => {});
    child.stdout.on('error', () => {});
    child.stderr.on('error', () => {});
    this.connection = connection;

    let settled = false;
    child.on('exit', (code, signal) => {
      const exitMessage = `sidecar exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      if (this.child !== child) {
        // A hot restart replaced this process on purpose: its exit is not a crash and starts no restart.
        connection.close(new Error(exitMessage));
        settled = true;
        return;
      }
      if (!this.stopRequested) {
        gate.reject(classifySpawnFailure({ message: exitMessage, signal: signal ?? undefined }, command)); // no-op once ready
      }
      connection.close(new Error(exitMessage));
      if (signal && !this.stopRequested && Date.now() - this.spawnedAt < 3000) {
        this.options.onSpawnProblem?.({ signal });
      }
      if (!settled) {
        settled = true;
        this.handleExit();
      }
    });
    child.on('error', (err) => {
      gate.reject(classifySpawnFailure({ code: (err as NodeJS.ErrnoException).code, message: err.message }, command));
      connection.close(err);
      this.log(`sidecar spawn error: ${err.message}`);
      this.options.onSpawnProblem?.({ code: (err as NodeJS.ErrnoException).code, message: err.message });
      if (!settled) {
        settled = true;
        this.handleExit();
      }
    });

    void this.handshake(connection, gate);
  }

  private async handshake(connection: JsonRpcConnection, gate: ReadyGate): Promise<void> {
    try {
      await connection.sendRequest<{ protocolVersion: string }>('initialize', {
        protocolVersion: PROTOCOL_VERSION,
      });
      this.currentBackoffMs = this.backoff.initialMs;
      this.setState('ready');
      gate.resolve();
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.log(`handshake failed: ${error.message}`);
      gate.reject(error);
      // Falls through to the process's own exit/error handling for restart
      // scheduling — a bad handshake on a still-running process is not
      // expected, but if the far end closes the pipe after refusing us,
      // the normal exit path takes it from here.
    }
  }

  private handleExit(): void {
    if (this.stopRequested) {
      this.setState('stopped');
      return;
    }
    for (const listener of this.crashListeners) {
      try {
        listener();
      } catch (err) {
        this.log(`crash listener failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    this.gate = freshGate();
    this.setState('restarting');

    const uptime = Date.now() - this.spawnedAt;
    this.currentBackoffMs =
      uptime >= this.backoff.stableAfterMs
        ? this.backoff.initialMs
        : Math.min(this.currentBackoffMs * this.backoff.multiplier, this.backoff.maxMs);

    this.restartTimer = setTimeout(() => this.spawnOnce(), this.currentBackoffMs);
  }

  /** Answer a request the sidecar sends *to* the extension (like its
   * `model/request`). Survives sidecar restarts; a later registration for the
   * same method replaces the earlier one. */
  onSidecarRequest(method: string, handler: RequestHandler): void {
    this.extraHandlers.set(method, handler);
    this.connection?.onRequest(method, handler);
  }

  /** Send a request to the sidecar, waiting for readiness (through restarts) first. */
  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    const scoped = method === 'ping' ? params : withScope(params);
    await this.ready();
    if (!this.connection) {
      throw new Error('sidecar has no active connection');
    }
    // A request that is not a ping counts as "the sidecar is busy with it" until it answers (see busyForMs).
    const token = method === 'ping' ? undefined : ++this.busySeq;
    if (token !== undefined) this.busy.set(token, Date.now());
    try {
      return await this.connection.sendRequest<T>(method, scoped);
    } finally {
      if (token !== undefined) this.busy.delete(token);
    }
  }

  private busySeq = 0;
  private readonly busy = new Map<number, number>();

  /** How long the oldest non-ping request has been waiting for its answer (ms), or undefined when none is in flight.
   * The sidecar answers one request at a time, so a ping queued behind a long one (a diff over a freshly written source
   * tree that Windows is still scanning took 7 s) is late, not lost: the degraded monitor reads this to tell busy from dead. */
  busyForMs(): number | undefined {
    if (this.busy.size === 0) return undefined;
    return Date.now() - Math.min(...this.busy.values());
  }

  async ping(nonce?: number): Promise<{ pong: boolean; nonce?: number }> {
    return this.request('ping', { nonce });
  }

  /** Does this window own the sidecar process? A window attached to another window's sidecar has none. */
  ownsProcess(): boolean {
    return this.child !== undefined && !this.stopRequested;
  }

  /**
   * Replace the running sidecar with a fresh one started from `resolveCommand()` (which the caller has just
   * pointed at the new binary) and run the same `initialize` handshake. The old process is stopped on
   * purpose, so it is neither a crash nor a backoff restart. Resolves when the new process is ready; rejects
   * when it cannot start or fails the handshake (the caller then points `resolveCommand` back at the last
   * good binary and calls this again). Requests made meanwhile queue behind the readiness gate.
   */
  async hotRestart(): Promise<void> {
    const old = this.child;
    if (!old || this.stopRequested) throw new Error('this window does not own the sidecar process, so it cannot restart it');
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    const oldConnection = this.connection;
    this.gate = freshGate();
    const gate = this.gate;
    this.child = undefined; // the old process's exit is now "superseded" (see spawnOnce)
    oldConnection?.sendRequest('shutdown', {}).catch(() => undefined);
    old.kill();
    this.spawnOnce();
    return gate.promise;
  }

  /** Test hook: kill the live process to exercise the auto-restart path. */
  killForTest(signal: NodeJS.Signals = 'SIGKILL'): void {
    this.child?.kill(signal);
  }

  dispose(): void {
    this.stopRequested = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
    }
    this.stopRelay();
    this.clientSocket?.destroy();
    this.clientSocket = undefined;
    this.options.lock?.release();
    const child = this.child;
    if (child && !child.killed) {
      this.connection?.sendRequest('shutdown', {}).catch(() => {
        // Best effort — the process gets killed regardless, right below.
      });
      child.kill();
    }
    this.setState('stopped');
  }
}
