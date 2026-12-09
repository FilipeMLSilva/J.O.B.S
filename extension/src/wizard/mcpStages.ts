// Staged, time-limited, cancellable use of an MCP connection (F3). Pure (no `vscode`, no `child_process`).
//
// Why this exists: Connect used to disable the whole page and wait on a child that could take forever
// (uvx downloading `mcp-atlassian` on a network that blocks PyPI, an `initialize` nobody answers, a call that
// never returns). Now every wait has a limit, says which stage it is in, can be cancelled, and the child is killed
// when it is given up on.

import type { McpConnection } from './ports.js';

import { tunable } from '../resilience/tunables.js';
export interface McpTimeouts {
  /** First start of the connector: includes `uvx` downloading `mcp-atlassian`. */
  downloadMs: number;
  /** `initialize` once the connector has started before in this session. */
  initializeMs: number;
  /** Every later call (a Jira or Confluence request). */
  callMs: number;
  /** The person set `jobs.atlassian.initializeTimeoutSeconds` themselves: it then bounds the FIRST start too, not only later
   * ones (J18: a limit you chose is a limit you get; the longer download allowance is only for the default). */
  initializeExplicit?: boolean;
}

/** The defaults are tunables (resilience/tunables.ts: mcp.downloadMs, mcp.initializeMs, mcp.callMs), read when a value is asked for. */
export const DEFAULT_MCP_TIMEOUTS: McpTimeouts = {
  get downloadMs() {
    return tunable('mcp.downloadMs');
  },
  get initializeMs() {
    return tunable('mcp.initializeMs');
  },
  get callMs() {
    return tunable('mcp.callMs');
  },
};

/** The `jobs.atlassian.*` settings that tune this (seconds), plus the package index. */
export const ATLASSIAN_SETTING_KEYS = {
  download: 'jobs.atlassian.downloadTimeoutSeconds',
  initialize: 'jobs.atlassian.initializeTimeoutSeconds',
  call: 'jobs.atlassian.callTimeoutSeconds',
  indexUrl: 'jobs.atlassian.indexUrl',
} as const;

export interface AtlassianConnectOptions {
  timeouts: McpTimeouts;
  /** Passed to uvx as UV_INDEX_URL: an internal PyPI mirror, for a network that blocks pypi.org. */
  indexUrl?: string;
}

export const DEFAULT_CONNECT_OPTIONS: AtlassianConnectOptions = { timeouts: DEFAULT_MCP_TIMEOUTS };

/** Reads the settings through any `get(key)`; a missing, non-numeric or non-positive value falls back to the default. */
export function atlassianOptionsFrom(get: (key: string) => unknown): AtlassianConnectOptions {
  const secs = (key: string, fallbackMs: number): number => {
    const v = get(key);
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v * 1000) : fallbackMs;
  };
  const index = get(ATLASSIAN_SETTING_KEYS.indexUrl);
  return {
    timeouts: {
      downloadMs: secs(ATLASSIAN_SETTING_KEYS.download, DEFAULT_MCP_TIMEOUTS.downloadMs),
      initializeMs: secs(ATLASSIAN_SETTING_KEYS.initialize, DEFAULT_MCP_TIMEOUTS.initializeMs),
      callMs: secs(ATLASSIAN_SETTING_KEYS.call, DEFAULT_MCP_TIMEOUTS.callMs),
      ...(typeof get(ATLASSIAN_SETTING_KEYS.initialize) === 'number' && (get(ATLASSIAN_SETTING_KEYS.initialize) as number) > 0 ? { initializeExplicit: true } : {}),
    },
    indexUrl: typeof index === 'string' && index.trim().length > 0 ? index.trim() : undefined,
  };
}

export type McpStage = 'download' | 'initialize' | 'call';

export class McpTimeoutError extends Error {
  constructor(
    readonly stage: McpStage,
    readonly ms: number,
    message: string,
  ) {
    super(message);
    this.name = 'McpTimeoutError';
  }
}

export class CancelledError extends Error {
  constructor() {
    super('Cancelled.');
    this.name = 'CancelledError';
  }
}

export const STAGE_TEXT = {
  start: 'Starting the Atlassian connector (the first run downloads it — can take a minute)…',
  jira: 'Connecting to Jira…',
  confluence: 'Checking Confluence…',
} as const;

/** Whether the connector has started at least once in this session (so a slow first start is a download, and a
 * later one is just a slow start). One object per engine; the live path shares a module-level one. */
export interface ConnectorState {
  warm: boolean;
}

export const SESSION_CONNECTOR_STATE: ConnectorState = { warm: false };

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

function tailNote(connection: McpConnection): string {
  const tail = connection.stderrTail?.().trim();
  return tail ? ` Last output from it: ${tail.slice(-300)}` : '';
}

/** J18: every timeout names its value and its setting and says it is a timeout, not a credentials failure. A cold
 * `uvx mcp-atlassian` start was measured at about 13 s to answer `initialize`, so a short limit fails every first try. */
export function timeoutAdvice(ms: number, setting: string): string {
  return ` This is a timeout (${setting} = ${Math.round(ms / 1000)} s), not a problem with your token or address: try again, since the connector starts faster once it has run, or raise that setting.`;
}

/** The message for an `initialize` the connector never answered within its limit. */
export function initializeTimeoutMessage(ms: number, tail: string): string {
  return `The Atlassian connector started but did not answer within ${seconds(ms)}.${timeoutAdvice(ms, ATLASSIAN_SETTING_KEYS.initialize)}${tail ? ` Last output from it: ${tail.slice(-300)}` : ''}`;
}

/** What to say when the very first start never answered: a download that cannot finish. */
export function downloadTimeoutMessage(ms: number, tail: string): string {
  return (
    `Couldn't download the Atlassian connector within ${seconds(ms)} — your network may block PyPI. ` +
    `Ask IT, or set ${ATLASSIAN_SETTING_KEYS.indexUrl} to your internal package index (it is passed to uvx as UV_INDEX_URL).` +
    (tail ? ` Last output from it: ${tail.slice(-300)}` : '') +
    timeoutAdvice(ms, ATLASSIAN_SETTING_KEYS.download)
  );
}

/** Wraps a connection so each call has a time limit by stage. A timeout on `initialize` closes the connection
 * (which kills the child); the error carries the child's stderr tail. */
export class TimedMcpConnection implements McpConnection {
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(
    private readonly inner: McpConnection,
    private readonly timeouts: McpTimeouts,
    private readonly state: ConnectorState = { warm: false },
  ) {}

  async call<T = unknown>(method: string, params?: unknown): Promise<T> {
    const isInit = method === 'initialize';
    const stage: McpStage = isInit ? (this.state.warm || this.timeouts.initializeExplicit ? 'initialize' : 'download') : 'call';
    const ms = stage === 'download' ? this.timeouts.downloadMs : stage === 'initialize' ? this.timeouts.initializeMs : this.timeouts.callMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const tail = this.inner.stderrTail?.().trim() ?? '';
        let error: McpTimeoutError;
        if (stage === 'download') {
          error = new McpTimeoutError(stage, ms, downloadTimeoutMessage(ms, tail));
        } else if (stage === 'initialize') {
          error = new McpTimeoutError(stage, ms, initializeTimeoutMessage(ms, tail));
        } else {
          const name = method === 'tools/call' && params && typeof params === 'object' ? String((params as { name?: unknown }).name ?? method) : method;
          error = new McpTimeoutError(stage, ms, `No answer within ${seconds(ms)} (${name}). The server may be slow or unreachable from this network.${tailNote(this.inner)}`);
        }
        if (isInit) this.inner.close();
        reject(error);
      }, ms);
      timer.unref?.();
      this.timers.add(timer);
    });
    try {
      const result = await Promise.race([this.inner.call<T>(method, params), timeout]);
      if (isInit) this.state.warm = true;
      return result;
    } finally {
      if (timer) {
        clearTimeout(timer);
        this.timers.delete(timer);
      }
    }
  }

  notify(method: string, params?: unknown): void {
    this.inner.notify?.(method, params);
  }

  stderrTail(): string {
    return this.inner.stderrTail?.() ?? '';
  }

  close(): void {
    // A call that is still waiting must not leave its timer behind (it could outlive the page by minutes).
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.inner.close();
  }
}

/** Resolves with `work`, or rejects with CancelledError the moment `signal` aborts (calling `onAbort` first,
 * which is where the caller kills the child). `work` is left to settle on its own; its late result is dropped. */
export function raceAbort<T>(work: Promise<T>, signal: AbortSignal | undefined, onAbort?: () => void): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => {
      try {
        onAbort?.();
      } finally {
        reject(new CancelledError());
      }
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', abort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', abort);
        reject(e);
      },
    );
  });
}
