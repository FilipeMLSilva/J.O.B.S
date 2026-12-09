// JSON-RPC 2.0 over `Content-Length`-framed stdio (LSP-style) — the TS half
// of the wire format jobs-bridge implements in Rust
// (jobs-bridge/src/frame.rs, jobs-bridge/src/message.rs). Kept free of
// `vscode` and of `child_process` so it can be unit-tested with nothing more
// than in-memory buffers (the design notes, milestone A2).

export type RpcId = number | string;

export interface RpcErrorPayload {
  code: number;
  message: string;
  data?: unknown;
}

/** Thrown when the far end answers a request with a JSON-RPC error. */
export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(payload: RpcErrorPayload) {
    super(payload.message);
    this.name = 'RpcError';
    this.code = payload.code;
    this.data = payload.data;
  }
}

interface RawEnvelope {
  jsonrpc: '2.0';
  id?: RpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: RpcErrorPayload;
}

/** Encode one JSON-RPC message body into a `Content-Length` frame. */
export function encodeFrame(body: string): Buffer {
  const bodyBuf = Buffer.from(body, 'utf8');
  const header = Buffer.from(`Content-Length: ${bodyBuf.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, bodyBuf]);
}

/**
 * Incrementally decodes a byte stream into complete frame bodies. Bytes can
 * arrive split across any number of `feed` calls — a header half-written by
 * one `write()` on the far end is a normal case, not an error.
 */
export class FrameDecoder {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

  constructor(private readonly onFrame: (body: string) => void) {}

  feed(chunk: Buffer): void {
    this.buffer = this.buffer.length > 0 ? Buffer.concat([this.buffer, chunk]) : chunk;

    for (;;) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }
      const header = this.buffer.subarray(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(header);
      if (!match) {
        // A frame we cannot parse the length of is unrecoverable — there is
        // no way to know where the next frame starts. Drop the buffer
        // rather than spin forever re-scanning the same bad header.
        this.buffer = Buffer.alloc(0);
        return;
      }
      const length = Number(match[1]);
      const bodyStart = headerEnd + 4;
      const bodyEnd = bodyStart + length;
      if (this.buffer.length < bodyEnd) {
        return; // Wait for more bytes.
      }
      const body = this.buffer.subarray(bodyStart, bodyEnd).toString('utf8');
      this.buffer = this.buffer.subarray(bodyEnd);
      this.onFrame(body);
    }
  }
}

/** Newline-delimited JSON: the framing of MCP's stdio transport (one JSON-RPC message per line, never an
 * embedded newline). The Content-Length framing above is the sidecar's; an MCP server never speaks it. */
export class LineDecoder {
  private buffer = '';

  constructor(private readonly onFrame: (body: string) => void) {}

  feed(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const nl = this.buffer.indexOf(String.fromCharCode(10));
      if (nl === -1) return;
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim().length > 0) this.onFrame(line);
    }
  }
}

export type Framing = 'content-length' | 'newline';

export type RequestHandler = (params: unknown) => unknown | Promise<unknown>;

export interface JsonRpcConnectionOptions {
  /** Write already-framed bytes to the far end (e.g. `child.stdin.write`). */
  write: (chunk: Buffer) => void;
  /** Default `content-length` (the sidecar). MCP servers use `newline`. */
  framing?: Framing;
}

/**
 * One JSON-RPC 2.0 connection over a byte pipe. Symmetric by design: both
 * ends of the sidecar link use this same class, because the sidecar is the
 * one placing the `model/request` call while the extension answers it — the
 * "client" and "server" roles swap depending on who initiates.
 */
export class JsonRpcConnection {
  private readonly decoder: FrameDecoder | LineDecoder;
  private readonly framing: Framing;
  private readonly write: (chunk: Buffer) => void;
  private nextId = 1;
  private readonly pending = new Map<
    RpcId,
    { resolve: (value: unknown) => void; reject: (reason: unknown) => void }
  >();
  private readonly handlers = new Map<string, RequestHandler>();
  private closed = false;

  constructor(options: JsonRpcConnectionOptions) {
    this.write = options.write;
    this.framing = options.framing ?? 'content-length';
    const onFrame = (body: string): void => {
      void this.handleFrame(body);
    };
    this.decoder = this.framing === 'newline' ? new LineDecoder(onFrame) : new FrameDecoder(onFrame);
  }

  /** Feed raw bytes read from the pipe (e.g. `child.stdout.on('data', ...)`). */
  feed(chunk: Buffer): void {
    this.decoder.feed(chunk);
  }

  /** Register a handler for an inbound request, e.g. `model/request`. */
  onRequest(method: string, handler: RequestHandler): void {
    this.handlers.set(method, handler);
  }

  sendNotification(method: string, params: unknown): void {
    this.sendRaw({ jsonrpc: '2.0', method, params });
  }

  sendRequest<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('JsonRpcConnection is closed'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.sendRaw({ jsonrpc: '2.0', id, method, params });
    });
  }

  /** Number of requests sent that have not yet received a response. */
  get pendingCount(): number {
    return this.pending.size;
  }

  /** Reject every outstanding call, e.g. because the sidecar process died. */
  close(reason: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const waiter of this.pending.values()) {
      waiter.reject(reason);
    }
    this.pending.clear();
  }

  private sendRaw(envelope: RawEnvelope): void {
    const body = JSON.stringify(envelope);
    this.write(this.framing === 'newline' ? Buffer.from(body + String.fromCharCode(10), 'utf8') : encodeFrame(body));
  }

  private async handleFrame(body: string): Promise<void> {
    let envelope: RawEnvelope;
    try {
      envelope = JSON.parse(body) as RawEnvelope;
    } catch {
      return; // Not valid JSON; nothing sane to reply to.
    }

    if (envelope.method !== undefined) {
      if (envelope.id !== undefined) {
        await this.handleInboundRequest(envelope.id, envelope.method, envelope.params);
      }
      // Inbound notifications are not used by any method yet; ignored.
      return;
    }

    if (envelope.id === undefined) {
      return; // Neither a request nor a response — not our concern here.
    }
    const waiter = this.pending.get(envelope.id);
    if (!waiter) {
      return; // A response to a call this side is no longer waiting on.
    }
    this.pending.delete(envelope.id);
    if (envelope.error) {
      waiter.reject(new RpcError(envelope.error));
    } else {
      waiter.resolve(envelope.result);
    }
  }

  private async handleInboundRequest(id: RpcId, method: string, params: unknown): Promise<void> {
    const handler = this.handlers.get(method);
    if (!handler) {
      this.sendRaw({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `unknown method '${method}'` },
      });
      return;
    }
    try {
      const result = await handler(params);
      this.sendRaw({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (err) {
      this.sendRaw({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
      });
    }
  }
}
