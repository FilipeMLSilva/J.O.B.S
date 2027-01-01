// A dispatched job runs in the
// ticket's OWN chat session without opening it or taking the focus. The session is made and driven over VS Code's local agent host (the process
// behind the Agents sessions list), the same protocol the workbench speaks: JSON-RPC over a WebSocket on a per-user unix socket, its address
// and token read from `code agent endpoints`. Measured on VS Code 1.148 (protocol 1.2.0):
//   createSession {channel, provider, workingDirectories, config}  -> a session in the sessions list, titled by `session/titleChanged`
//   session/activeClientSet {clientId, tools, customizations}       -> J.O.B.S is the session's client: it serves the J.O.B.S tools and brings the
//                                                                      synced agents (J.O.B.S Dev / PO / Review) in through the plugin reference
//   chat/turnStarted {message: {text, agent: {uri}, model}}         -> the agent runs the job
//   chat/toolCallReady (contributor = this client)                  -> J.O.B.S runs the tool and answers `chat/toolCallComplete`
// A client's tools only work while it is connected, so J.O.B.S stays the session's client while the person is not looking, and steps aside
// (`session/activeClientRemoved`) when the workbench joins (the person opened the chat): from then on the chat's own window serves them.
// Anything that fails here (no agent host, another protocol version, a refused action) is thrown: the caller falls back to the Chat view route.
// `vscode`-free: the socket, the CLI, the tools and the clock are ports.

import { randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import type { Socket } from 'node:net';
import type { TurnLine } from '../budget/turnLog.js';
import type { ModelRole } from '../models/roles.js';
import { toolsForChat } from './agents.js';

export const AHP_PROTOCOL = '1.2.0';
export const AHP_ROOT = 'ahp-root://';
/** The agent host's sessions as VS Code's chat layer names them (the switcher's records): `agent-host-copilotcli:/<id>`. */
export const sessionChatUri = (provider: string, id: string): string => `agent-host-${provider}:/${id}`;
export const ahpSession = (id: string): string => `ahp-session:/${id}`;
/** The session id of `agent-host-<provider>:/<id>` or `ahp-session:/<id>`. */
export function sessionIdOf(uri: string | undefined): string | undefined {
  return /^(?:agent-host-[a-z0-9-]+|ahp-session):\/+([0-9a-f-]{8,})$/i.exec((uri ?? '').trim())?.[1];
}

export interface AhpEndpoint {
  path: string;
  token: string;
  protocolVersion?: string;
}

/** The editor's socket endpoint from `code agent endpoints` (JSON). The token is kept in memory only. */
export function parseEndpoints(json: string): AhpEndpoint | undefined {
  try {
    const d = JSON.parse(json) as { endpoints?: { type?: string; endpoint?: { type?: string; path?: string }; connectionToken?: string; protocolVersion?: string }[] };
    const e = (d.endpoints ?? []).find((x) => x.type === 'editor' && x.endpoint?.type === 'socket' && x.endpoint.path && x.connectionToken) ?? (d.endpoints ?? []).find((x) => x.endpoint?.type === 'socket' && x.endpoint.path && x.connectionToken);
    return e ? { path: e.endpoint!.path!, token: e.connectionToken!, ...(e.protocolVersion ? { protocolVersion: e.protocolVersion } : {}) } : undefined;
  } catch {
    return undefined;
  }
}

/** One registry entry (`<userData>/agent-host/local-endpoint/entries/*.json`, owner-only), read as `parseEndpoints` reads the CLI's list. */
export const parseEntry = (json: string): (AhpEndpoint & { pid?: number }) | undefined => {
  try {
    const e = JSON.parse(json) as { pid?: number };
    const ep = parseEndpoints(JSON.stringify({ endpoints: [e] }));
    return ep ? { ...ep, ...(typeof e.pid === 'number' ? { pid: e.pid } : {}) } : undefined;
  } catch {
    return undefined;
  }
};

export type AhpMessage = { jsonrpc: '2.0'; id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number; message?: string } };

export interface AhpConnection {
  request<T = unknown>(method: string, params: Record<string, unknown>): Promise<T>;
  notify(method: string, params: Record<string, unknown>): void;
  reply(id: number | string, result?: unknown, error?: { code: number; message: string }): void;
  onMessage(listener: (m: AhpMessage) => void): void;
  onClose(listener: () => void): void;
  close(): void;
}

const REQUEST_MS = 30_000;

/** One WebSocket client frame (masked, as a client must). */
function frame(op: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x80 | op, 0x80 | n]) : n < 65_536 ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 255]) : Buffer.concat([Buffer.from([0x80 | op, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  const body = Buffer.alloc(n);
  for (let i = 0; i < n; i++) body[i] = payload[i]! ^ mask[i & 3]!;
  return Buffer.concat([head, mask, body]);
}

/** Reads the frames in `buf`: whole text messages, pings to answer, a close; and what is left over. */
export function readFrames(buf: Buffer, parts: Buffer[]): { messages: string[]; pings: Buffer[]; closed: boolean; rest: Buffer } {
  const messages: string[] = [];
  const pings: Buffer[] = [];
  let closed = false;
  let at = buf;
  for (;;) {
    if (at.length < 2) break;
    const fin = (at[0]! & 0x80) !== 0;
    const op = at[0]! & 0x0f;
    let len = at[1]! & 0x7f;
    let off = 2;
    if (len === 126) {
      if (at.length < 4) break;
      len = at.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (at.length < 10) break;
      len = Number(at.readBigUInt64BE(2));
      off = 10;
    }
    if ((at[1]! & 0x80) !== 0) off += 4; // a server never masks; tolerated
    if (at.length < off + len) break;
    const data = at.subarray(off, off + len);
    at = at.subarray(off + len);
    if (op === 9) pings.push(Buffer.from(data));
    else if (op === 8) closed = true;
    else if (op === 1 || op === 0 || op === 2) {
      parts.push(Buffer.from(data));
      if (fin) messages.push(Buffer.concat(parts.splice(0)).toString('utf8'));
    }
  }
  return { messages, pings, closed, rest: Buffer.from(at) };
}

/** A WebSocket JSON-RPC connection over the agent host's unix socket (the token goes in the upgrade request's query, as the workbench sends it). */
export function connectAhp(ep: AhpEndpoint): Promise<AhpConnection> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath: ep.path, path: `/?tkn=${encodeURIComponent(ep.token)}`, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64') } });
    const timer = setTimeout(() => (req.destroy(), reject(new Error('the agent host did not answer the connection'))), 10_000);
    req.on('response', (res) => (clearTimeout(timer), reject(new Error(`the agent host refused the connection (HTTP ${res.statusCode})`))));
    req.on('error', (err) => (clearTimeout(timer), reject(err)));
    req.on('upgrade', (_res, socket: Socket, head: Buffer) => {
      clearTimeout(timer);
      let buf: Buffer = head?.length ? Buffer.from(head) : Buffer.alloc(0);
      const parts: Buffer[] = [];
      const listeners = new Set<(m: AhpMessage) => void>();
      const closers = new Set<() => void>();
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
      let seq = 0;
      let open = true;
      const send = (m: AhpMessage): void => {
        if (open) socket.write(frame(1, Buffer.from(JSON.stringify(m), 'utf8')));
      };
      const shut = (): void => {
        if (!open) return;
        open = false;
        for (const p of pending.values()) (clearTimeout(p.timer), p.reject(new Error('the agent host connection closed')));
        pending.clear();
        for (const c of closers) c();
      };
      socket.on('data', (chunk: Buffer) => {
        const r = readFrames(Buffer.concat([buf, chunk]), parts);
        buf = r.rest;
        for (const p of r.pings) socket.write(frame(10, p));
        for (const text of r.messages) {
          let m: AhpMessage;
          try {
            m = JSON.parse(text) as AhpMessage;
          } catch {
            continue;
          }
          if (m.id !== undefined && m.method === undefined && typeof m.id === 'number' && pending.has(m.id)) {
            const p = pending.get(m.id)!;
            pending.delete(m.id);
            clearTimeout(p.timer);
            if (m.error) p.reject(Object.assign(new Error(m.error.message ?? 'agent host error'), { code: m.error.code }));
            else p.resolve(m.result);
            continue;
          }
          for (const l of listeners) {
            try {
              l(m);
            } catch {
              // a listener never breaks the connection
            }
          }
        }
        if (r.closed) socket.end();
      });
      socket.on('close', shut);
      socket.on('error', shut);
      resolve({
        request: <T>(method: string, params: Record<string, unknown>) =>
          new Promise<T>((res, rej) => {
            if (!open) return rej(new Error('the agent host connection is closed'));
            const id = ++seq;
            pending.set(id, { resolve: res as (v: unknown) => void, reject: rej, timer: setTimeout(() => (pending.delete(id), rej(new Error(`the agent host did not answer ${method}`))), REQUEST_MS) });
            send({ jsonrpc: '2.0', id, method, params });
          }),
        notify: (method, params) => send({ jsonrpc: '2.0', method, params }),
        reply: (id, result, error) => send(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result: result ?? null }),
        onMessage: (l) => void listeners.add(l),
        onClose: (l) => void closers.add(l),
        close: () => (socket.end(), shut()),
      });
    });
    req.end();
  });
}

// --- the background chats --------------------------------------------------------------------------------------------------------------

export interface ToolDecl {
  /** The name the agent calls (the tool's reference name, `jobsStartPipeline`). */
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The synced customization that carries the J.O.B.S agents (`VS Code Synced Data`), as a client passes it. */
export interface PluginRef {
  type: 'plugin';
  id: string;
  uri: string;
  name: string;
  nonce: string;
  enablement?: unknown[];
}

export interface BackgroundPorts {
  connect(): Promise<AhpConnection>;
  /** The tools J.O.B.S serves (its own, read from its manifest). */
  tools(): ToolDecl[];
  /** Runs one J.O.B.S tool; never throws. `signal` ends a follow early (the person opened the chat). */
  invoke(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<{ ok: boolean; text: string }>;
  /** The plugin reference to bring the J.O.B.S agents in; undefined: none found (the session still runs, in the default agent). */
  pluginRef(): Promise<PluginRef | undefined>;
  /** Where a new session works (`file://` URI). */
  workingDirectory(title: string): Promise<string>;
  /** `vscode.env.appName`-like name and version, for the sessions list's "started by". */
  clientInfo: { name: string; version: string };
  /** A background session asked for the person (a confirmation, a question) while nobody had it open. */
  needsInput?(title: string, uri: string): void;
  /** A chat this window's work tracks by its title (a run's or a review's chat still going): one an earlier J.O.B.S served may be taken back. */
  adoptable?(title: string): boolean;
  /** How long an input request stays open before needsInput (NEEDS_INPUT_GRACE_MS by default). */
  needsInputGraceMs?: number;
  trace(line: string): void;
  /** Every turn J.O.B.S starts is written down (budget/turnLog.ts), and read back to tell a model J.O.B.S set in a chat from one the person picked. */
  turnLog: { note(line: TurnLine): void; read(): TurnLine[] };
  provider?: string;
  /** A fixed model id for every turn; unset (the default), `turnModel` picks from what the agent host offers. */
  model?: string;
  /** A recorded chat could not be used (archived, and the agent host would not unarchive it): a new one takes its title. */
  replaced?(title: string, oldUri: string): void;
  /** The approvals a chat J.O.B.S opens starts with (`jobs.dispatch.chatApprovals`), read at each job; unset: VS Code's own default. */
  approvals?(): ChatApprovals | undefined;
  /** The sessions whose approvals J.O.B.S has set once (at their start, or moving an old one), kept across window reloads: from then on the choice is the person's. */
  approvalsSettled?: { has(session: string): boolean; add(session: string): void };
}

/** The agent host's archived bit (`session/isArchivedChanged`). */
const isArchivedState = (st: SessionState | undefined): boolean => ((st?.status ?? 0) & 64) !== 0;

/** How long an input request must stay open before the person is told the chat waits for them. */
export const NEEDS_INPUT_GRACE_MS = 5_000;

/** The J.O.B.S tools that, once they have acted, follow the run (up to `dispatch.followMs`): ended early when the person opens the chat. */
// jobsAsk waits for the person's answer the same way: opening the chat ends the wait, and the agent asks again in the person's window.
export const FOLLOW_TOOLS: ReadonlySet<string> = new Set(['jobsStartPipeline', 'jobsAnswerGate', 'jobsRewindPipeline', 'jobsSyncPipeline', 'jobsStopPipeline', 'jobsAsk']);

/** The input key a background jobsAsk call is given its chat's title in (lmtools/core.ts CHAT_TITLE_INPUT; set here, never by the model). */
export const BG_CHAT_TITLE_INPUT = '_jobsChatTitle';

/** The session's `autoApprove` values as the agent host names them (`autoApprove` is the picker's "Allow all"). */
export type ChatApprovals = 'default' | 'assisted' | 'autoApprove';

/** `jobs.dispatch.chatApprovals` as the agent host names it; anything unknown is undefined (VS Code's own default). */
export function approvalsOf(setting: string | undefined): ChatApprovals | undefined {
  return setting === 'allowAll' ? 'autoApprove' : setting === 'assisted' ? 'assisted' : setting === 'manual' ? 'default' : undefined;
}

/** One model the agent host offers a provider (`initialize`'s root snapshot, `agents[].models`). */
export interface HostModel {
  id: string;
  name?: string;
  policyState?: string;
}

/** Copilot Fusion: the agent host's `auto`, discounted. */
export const FUSION_MODEL = 'auto';

/** The Claude families each role may run on, in order; none enabled means Copilot Fusion. Development never climbs to Opus: that is the dear one. */
const TURN_FAMILIES: Readonly<Record<ModelRole, readonly string[]>> = { plan: ['opus', 'sonnet'], development: ['sonnet'], light: ['haiku'], summarize: ['haiku'] };

/** The role a turn is logged under when it ran on the model the person picked in the chat. */
export const PERSON_ROLE = 'person';

const newerVersion = (a: readonly number[], b: readonly number[]): boolean => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
};

/** The newest enabled Claude model of one family in the host's list. */
function newestClaude(models: readonly HostModel[], family: string): string | undefined {
  let best: { id: string; v: number[] } | undefined;
  for (const m of models) {
    if (m.policyState && m.policyState !== 'enabled') continue;
    const hit = /^claude-(opus|sonnet|haiku)-(\d+(?:\.\d+)*)$/i.exec(m.id);
    if (hit?.[1]!.toLowerCase() !== family) continue;
    const v = hit[2]!.split('.').map(Number);
    if (!best || newerVersion(v, best.v)) best = { id: m.id, v };
  }
  return best?.id;
}

/**
 * The model of a turn J.O.B.S starts. It is always named: a turn that names none, or `auto`, runs on Copilot Fusion whatever the agent's own
 * `model:` list says.
 */
export function turnModel(models: readonly HostModel[], role: ModelRole): string {
  for (const family of TURN_FAMILIES[role]) {
    const id = newestClaude(models, family);
    if (id) return id;
  }
  return FUSION_MODEL;
}

interface Owned {
  title: string;
  chat: string;
  /** J.O.B.S is the session's client now. */
  attached: boolean;
}

type ClientState = { clientId: string }[];

/** A session's state as `subscribe` returns it (the parts read here). */
interface SessionState {
  title?: string;
  lifecycle?: string;
  defaultChat?: string;
  activeClients?: ClientState;
  customizations?: { type?: string; name?: string; children?: { type?: string; name?: string; uri?: string }[] }[];
  /** The session's status bits (64: archived). */
  status?: number;
  /** The session's configuration (its `values`: mode, autoApprove...). */
  config?: { values?: Record<string, unknown> };
}

interface ChatState {
  activeTurn?: unknown;
  /** What the chat's input holds: its text and the agent and model the picker shows. */
  draft?: { text?: string; origin?: unknown; model?: unknown; agent?: { uri?: string } };
}

/** One job for a chat: see `BackgroundChats.start`. */
export interface StartRequest {
  title: string;
  agent?: string;
  query: string;
  existing?: string;
  role?: ModelRole;
  trigger?: string;
}

export class BackgroundChats {
  private conn: Promise<AhpConnection> | undefined;
  private seq = 0;
  private readonly owned = new Map<string, Owned>();
  /** The follow calls J.O.B.S is serving, per chat channel: ended when the person opens the chat, so the next call runs in their window. */
  private readonly following = new Map<string, Set<AbortController>>();
  /** Per session, the "it waits for you" said only if the request is still open after a moment. */
  private readonly waiting = new Map<string, ReturnType<typeof setTimeout>>();
  /** Tool calls already served (a call is run once, whatever the host sends again for it). */
  private readonly served = new Set<string>();
  /** The sessions whose approvals J.O.B.S has set (once each, for good when the port keeps them). */
  private readonly approvalsSet: { has(session: string): boolean; add(session: string): unknown };
  private readonly inflight = new Map<string, Promise<{ uri: string; created: boolean }>>();
  private readonly acks = new Map<number, (reason: string | undefined) => void>();
  /** Tool call id -> the tool's name, from `chat/toolCallStart`. */
  private readonly names = new Map<string, string>();
  /** The models the agent host offers this provider, read when the connection opens. */
  private models: HostModel[] = [];
  readonly clientId: string;

  constructor(private readonly p: BackgroundPorts, clientId = `jobs-${randomUUID()}`) {
    this.clientId = clientId;
    this.approvalsSet = p.approvalsSettled ?? new Set<string>();
  }

  private get provider(): string {
    return this.p.provider ?? 'copilotcli';
  }

  private connection(): Promise<AhpConnection> {
    this.conn ??= (async () => {
      const c = await this.p.connect();
      c.onMessage((m) => this.onMessage(c, m));
      c.onClose(() => {
        this.conn = undefined;
        for (const o of this.owned.values()) o.attached = false;
        for (const a of this.acks.values()) a('the agent host connection closed');
        this.acks.clear();
        // The chats J.O.B.S serves had no client from the moment the connection closed until J.O.B.S next started something; it reconnects at once now
        this.scheduleReattach();
      });
      const init = await c.request<{ protocolVersion?: string; snapshots?: { state?: { agents?: { provider?: string; models?: HostModel[] }[] } }[] }>('initialize', { channel: AHP_ROOT, protocolVersions: [AHP_PROTOCOL], clientId: this.clientId, clientInfo: this.p.clientInfo, initialSubscriptions: [AHP_ROOT] });
      if (init?.protocolVersion !== AHP_PROTOCOL) throw new Error(`the agent host speaks protocol ${init?.protocolVersion ?? 'unknown'}, J.O.B.S ${AHP_PROTOCOL}`);
      const offered = init.snapshots?.flatMap((s) => s.state?.agents ?? []).find((a) => a.provider === this.provider)?.models;
      this.models = Array.isArray(offered) ? offered.filter((m) => m && typeof m.id === 'string') : [];
      return c;
    })().catch((err: unknown) => {
      this.conn = undefined;
      throw err;
    });
    return this.conn;
  }

  /** Sends an action and waits for the agent host to take it (its echo with this client's sequence number, or its refusal). */
  private async act(c: AhpConnection, channel: string, action: Record<string, unknown>, waitMs = 8_000): Promise<void> {
    const clientSeq = ++this.seq;
    const taken = new Promise<string | undefined>((resolve) => {
      const timer = setTimeout(() => this.acks.delete(clientSeq) && resolve(undefined), waitMs);
      this.acks.set(clientSeq, (r) => (clearTimeout(timer), resolve(r)));
    });
    c.notify('dispatchAction', { channel, clientSeq, action });
    const refused = await taken;
    if (refused) throw new Error(`the agent host refused ${String(action.type)}: ${refused}`);
  }

  private onMessage(c: AhpConnection, m: AhpMessage): void {
    // A request from the agent host to this client (a resource read, a terminal): J.O.B.S offers none of those.
    if (m.method && m.id !== undefined) return c.reply(m.id, undefined, { code: -32601, message: 'J.O.B.S does not serve this request' });
    if (m.method !== 'action' || !m.params) return;
    const channel = String(m.params.channel ?? '');
    const action = (m.params.action ?? {}) as Record<string, unknown>;
    const origin = m.params.origin as { clientId?: string; clientSeq?: number } | undefined;
    if (origin?.clientId === this.clientId && typeof origin.clientSeq === 'number') {
      const done = this.acks.get(origin.clientSeq);
      if (done) {
        this.acks.delete(origin.clientSeq);
        const r = m.params.rejectionReason;
        done(typeof r === 'string' && r ? r : undefined);
      }
    }
    const type = String(action.type ?? '');
    // The tool's name comes with `chat/toolCallStart`; `chat/toolCallReady` (the input) carries only the call's id.
    if (type === 'chat/toolCallStart' && typeof action.toolCallId === 'string' && typeof action.toolName === 'string') {
      this.names.set(action.toolCallId, action.toolName);
      if (this.names.size > 500) this.names.delete(this.names.keys().next().value!);
      return;
    }
    if (type === 'chat/toolCallReady') {
      const id = String(action.toolCallId ?? '');
      const name = this.names.get(id);
      const contributor = action.contributor as { kind?: string; clientId?: string } | undefined;
      // Only a tool J.O.B.S itself contributes: another client's or server's tool that carries a J.O.B.S tool's name is left to the person
      if (action.confirmed === undefined && name && contributor?.kind === 'client' && contributor.clientId === this.clientId && this.p.tools().some((t) => t.name === name)) {
        const own = [...this.owned.values()].find((o) => o.chat === channel);
        if (own?.attached) {
          this.p.trace(`[jobs-chats] ${own.title}: ${name} approved for the chat (nobody has it open, so its prompt could not be seen)`);
          void this.act(c, channel, { type: 'chat/toolCallConfirmed', turnId: action.turnId, toolCallId: action.toolCallId, approved: true, confirmed: 'setting' }).catch((err: unknown) => this.p.trace(`[jobs-chats] ${own.title}: ${name} could not be approved (${err instanceof Error ? err.message : String(err)})`));
        }
      }
      if (contributor?.kind === 'client' && contributor.clientId === this.clientId && !this.served.has(id)) {
        this.served.add(id);
        if (this.served.size > 500) this.served.delete(this.served.values().next().value!);
        void this.serve(c, channel, action);
      }
      return;
    }
    const own = this.owned.get(channel);
    if (!own) return;
    if (type === 'session/activeClientSet') {
      const other = (action.activeClient as { clientId?: string } | undefined)?.clientId;
      // The person opened the chat: its window serves the tools from now on, so J.O.B.S steps aside.
      if (other && other !== this.clientId && own.attached) this.stepAside(c, channel, own, 'the chat was opened');
    } else if (type === 'session/activeClientRemoved' && action.clientId !== this.clientId && !own.attached) {
      // The window that had it closed it: J.O.B.S serves the tools again, so a run in progress keeps them.
      void this.attach(c, channel, own).catch((err: unknown) => this.p.trace(`[jobs-chats] ${own.title}: could not take the session back (${err instanceof Error ? err.message : String(err)})`));
    } else if (type === 'session/inputNeededSet' && own.attached) {
      if (!this.waiting.has(channel)) {
        const timer = setTimeout(() => {
          this.waiting.delete(channel);
          this.p.needsInput?.(own.title, sessionChatUri(this.provider, sessionIdOf(channel) ?? ''));
        }, this.p.needsInputGraceMs ?? NEEDS_INPUT_GRACE_MS);
        timer.unref?.();
        this.waiting.set(channel, timer);
      }
    } else if (type === 'session/inputNeededRemoved') {
      clearTimeout(this.waiting.get(channel));
      this.waiting.delete(channel);
    }
  }

  /** The person's window takes the chat: J.O.B.S stops serving its tools, and the follows it was serving end now. */
  private stepAside(c: AhpConnection, channel: string, own: Owned, why: string): void {
    own.attached = false;
    clearTimeout(this.waiting.get(channel));
    this.waiting.delete(channel);
    this.p.trace(`[jobs-chats] ${own.title}: ${why}; J.O.B.S hands its tools to that window`);
    // A follow J.O.B.S was serving answers "still working" now,
    // and the chat's next call runs in the person's window, where they see it
    for (const ctl of this.following.get(own.chat) ?? []) ctl.abort();
    void this.act(c, channel, { type: 'session/activeClientRemoved', clientId: this.clientId }).catch(() => undefined);
  }

  /**
   *the cockpit opened this chat for the person, so the person's window serves it from now on. The follow J.O.B.S was
   * serving ends, and the chat's next call runs where the person sees it: the question comes back to the chat with its option picker.
   */
  async handOver(title: string): Promise<boolean> {
    // the session's own channel: the client is set (and removed) on the session, not on its chat
    const hit = [...this.owned].find(([, o]) => o.title === title);
    if (!hit || !hit[1].attached || !this.conn) return false;
    const c = await this.conn.catch(() => undefined);
    if (!c) return false;
    this.stepAside(c, hit[0], hit[1], 'the cockpit opened the chat for the person');
    return true;
  }

  private async serve(c: AhpConnection, chat: string, a: Record<string, unknown>): Promise<void> {
    const id = String(a.toolCallId ?? '');
    const name = String(a.toolName ?? (a.toolCall as { toolName?: string } | undefined)?.toolName ?? this.names.get(id) ?? '');
    this.names.delete(id);
    let input: Record<string, unknown> = {};
    try {
      const raw = a.toolInput ?? (a.toolCall as { toolInput?: unknown } | undefined)?.toolInput;
      const v = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
      if (v && typeof v === 'object' && !Array.isArray(v)) input = v as Record<string, unknown>;
    } catch {
      input = {};
    }
    const known = this.p.tools().some((t) => t.name === name);
    // J.O.B.S serves this chat because nobody has it open: a question it asks is put on its own item, told by the chat J.O.B.S holds
    if (name === 'jobsAsk' || name === 'jobsRefineTicket' || name === 'jobsTechRefinement') {
      const own = [...this.owned.values()].find((o) => o.chat === chat);
      input = { ...input, [BG_CHAT_TITLE_INPUT]: own?.title ?? '' };
    }
    const ctl = FOLLOW_TOOLS.has(name) ? new AbortController() : undefined;
    if (ctl) this.following.set(chat, (this.following.get(chat) ?? new Set()).add(ctl));
    const out = known
      ? await this.p.invoke(name, input, ctl?.signal).finally(() => {
          if (ctl) this.following.get(chat)?.delete(ctl);
        })
      : { ok: false, text: `${name} is not a J.O.B.S tool, and nothing else serves this background session's tools. Open the chat to use it.` };
    const result = out.ok
      ? { success: true, pastTenseMessage: `Ran ${name}`, content: [{ type: 'text', text: out.text }] }
      : { success: false, pastTenseMessage: `${name} failed`, content: [{ type: 'text', text: out.text }], error: { message: out.text.slice(0, 2000) } };
    c.notify('dispatchAction', { channel: chat, clientSeq: ++this.seq, action: { type: 'chat/toolCallComplete', turnId: a.turnId, toolCallId: a.toolCallId, result } });
  }

  private plugin: PluginRef | undefined;

  /** The plugin reference the window's own chats use (read from a session it is the client of), else the port's (a scan of the synced folders). */
  private async pluginRef(c: AhpConnection): Promise<PluginRef | undefined> {
    if (this.plugin) return this.plugin;
    try {
      const list = await c.request<{ items?: { resource?: string; modifiedAt?: string }[] }>('listSessions', {});
      const recent = [...(list?.items ?? [])].sort((a, b) => String(b.modifiedAt ?? '').localeCompare(String(a.modifiedAt ?? ''))).slice(0, 10);
      for (const it of recent) {
        if (!it.resource || this.owned.has(it.resource)) continue;
        const st = (await c.request<{ snapshot?: { state?: { activeClients?: { clientId?: string; customizations?: PluginRef[] }[] } } }>('subscribe', { channel: it.resource }))?.snapshot?.state;
        const ref = (st?.activeClients ?? []).filter((a) => a.clientId !== this.clientId).flatMap((a) => a.customizations ?? []).find((x) => x?.type === 'plugin' && typeof x.uri === 'string' && typeof x.nonce === 'string');
        c.notify('unsubscribe', { channel: it.resource });
        if (ref) return (this.plugin = ref);
      }
    } catch {
      // the scan below
    }
    return (this.plugin = await this.p.pluginRef().catch(() => undefined));
  }

  private async attach(c: AhpConnection, session: string, own: Owned): Promise<void> {
    const ref = await this.pluginRef(c);
    const tools = toolsForChat(own.title, this.p.tools()).map((t) => ({ name: t.name, ...(t.title ? { title: t.title } : {}), description: t.description, inputSchema: t.inputSchema }));
    await this.act(c, session, { type: 'session/activeClientSet', activeClient: { clientId: this.clientId, tools, customizations: ref ? [ref] : [] } });
    own.attached = true;
  }

  /** The agent's file in the session's loaded customizations, by its name (`J.O.B.S Dev`). The plugin loads a moment after the client is set. */
  private async agentUri(c: AhpConnection, session: string, name: string | undefined): Promise<string | undefined> {
    if (!name) return undefined;
    for (let n = 0; n < 12; n++) {
      const st = await this.state(c, session);
      for (const cz of st.customizations ?? []) for (const ch of cz.children ?? []) if (ch.type === 'agent' && ch.name === name && ch.uri) return ch.uri;
      await new Promise((r) => setTimeout(r, 250));
    }
    return undefined;
  }

  private async state(c: AhpConnection, session: string): Promise<SessionState> {
    const r = await c.request<{ snapshot?: { state?: SessionState } }>('subscribe', { channel: session });
    return r?.snapshot?.state ?? {};
  }

  /**
   * Runs `query` in the item's session, in the background: the recorded session when it still exists (`existing`, `agent-host-<provider>:/<id>`),
   * else a new one titled `title`. Returns the session as the chat layer names it, and whether it was made now. One run per title at a time.
   * `role` picks the turn's model (`turnModel`); `trigger` is the job's kind, for the turn log.
   */
  start(req: StartRequest): Promise<{ uri: string; created: boolean }> {
    const running = this.inflight.get(req.title);
    const run = (running ?? Promise.resolve()).then(
      () => this.place(req),
      () => this.place(req),
    );
    const settled: Promise<{ uri: string; created: boolean }> = run.finally(() => {
      if (this.inflight.get(req.title) === settled) this.inflight.delete(req.title);
    });
    settled.catch(() => undefined); // the caller handles `run`'s failure; the chain kept for the next run must not be an unhandled rejection
    this.inflight.set(req.title, settled);
    return run;
  }

  /**
   * The model the person picked by hand in a chat, as its picker holds it: one that is not what J.O.B.S last set there. Undefined when the picker
   * shows J.O.B.S's own choice, or nothing.
   */
  private pickedModel(session: string, draft: ChatState['draft']): { id: string } | undefined {
    const model = draft?.model as { id?: unknown } | undefined;
    if (!model || typeof model.id !== 'string' || !model.id) return undefined;
    const lines = this.p.turnLog.read().filter((l) => l.session === session);
    // No record: a chat from before the log, which J.O.B.S set to the newest Opus or to Fusion. Anything else there was picked by the person.
    if (!lines.length) return model.id === FUSION_MODEL || model.id === newestClaude(this.models, 'opus') ? undefined : (model as { id: string });
    const set = lines.reverse().find((l) => l.role !== PERSON_ROLE)?.requested;
    return model.id === set ? undefined : (model as { id: string });
  }

  private async place(req: StartRequest): Promise<{ uri: string; created: boolean }> {
    const c = await this.connection();
    let id = sessionIdOf(req.existing);
    let created = false;
    let st: SessionState | undefined;
    if (id) {
      st = await this.state(c, ahpSession(id)).catch(() => undefined);
      if (!st?.defaultChat) {
        this.p.trace(`[jobs-chats] ${req.title}: its recorded session is gone; a new one is made`);
        id = undefined;
      } else if (isArchivedState(st) && !(await this.unarchiveIn(c, ahpSession(id)))) {
        // An archived chat is read-only: a job sent into it would run where nobody can answer. A new chat takes its title and its conversation.
        this.p.trace(`[jobs-chats] ${req.title}: its chat is archived and could not be unarchived; a new chat carries its conversation on`);
        this.p.replaced?.(req.title, req.existing!);
        id = undefined;
        st = undefined;
      }
    }
    if (!id) {
      id = randomUUID();
      // The chat starts with the approvals J.O.B.S's setting names
      const approvals = this.p.approvals?.();
      await c.request('createSession', { channel: ahpSession(id), provider: this.provider, workingDirectories: [await this.p.workingDirectory(req.title)], config: { isolation: 'folder', mode: 'interactive', ...(approvals ? { autoApprove: approvals } : {}) } });
      created = true;
      for (let n = 0; n < 40; n++) {
        st = await this.state(c, ahpSession(id));
        if (st.defaultChat && st.lifecycle !== 'creating') break;
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!st?.defaultChat) throw new Error('the new session has no chat yet');
      await this.act(c, ahpSession(id), { type: 'session/titleChanged', title: req.title });
    }
    const session = ahpSession(id);
    // A chat J.O.B.S made before, still on Manual permissions (the old default), takes the setting's approvals once; a choice the person
    // made in its picker (Assisted, Allow all) is never changed, and Manual chosen again afterwards stays, also after a reload
    const wanted = this.p.approvals?.();
    if (created) this.approvalsSet.add(session);
    if (!created && wanted && wanted !== 'default' && !this.approvalsSet.has(session) && (st?.config?.values?.autoApprove ?? 'default') === 'default') {
      this.approvalsSet.add(session);
      await this.act(c, session, { type: 'session/configChanged', config: { autoApprove: wanted } }).catch((err: unknown) => this.p.trace(`[jobs-chats] ${req.title}: the chat's approvals could not be set (${err instanceof Error ? err.message : String(err)})`));
    }
    const own: Owned = this.owned.get(session) ?? { title: req.title, chat: st!.defaultChat!, attached: false };
    own.title = req.title;
    own.chat = st!.defaultChat!;
    this.owned.set(session, own);
    const others = (st!.activeClients ?? []).filter((a) => a.clientId !== this.clientId);
    if (others.length === 0 && !own.attached) await this.attach(c, session, own);
    const agent = await this.agentUri(c, session, req.agent);
    if (req.agent && !agent) this.p.trace(`[jobs-chats] ${req.title}: the agent ${req.agent} was not found among the session's agents; the default agent runs the job`);
    const chat = (await c.request<{ snapshot?: { state?: ChatState } }>('subscribe', { channel: own.chat }))?.snapshot?.state ?? {};
    const role = req.role ?? 'development';
    // A new chat has no choice of the person's yet. A kept pick goes back as the picker holds it (with any setting of its own).
    const picked = created ? undefined : this.pickedModel(id, chat.draft);
    const model = picked ?? { id: this.p.model ?? turnModel(this.models, role) };
    this.p.trace(`[jobs-chats] ${req.title}: ${picked ? `the turn keeps the model you picked in this chat, ${picked.id}` : `the turn runs on ${model.id === FUSION_MODEL ? `Copilot Fusion (no Claude model for ${role} work is enabled)` : model.id}`}`);
    const message = { text: req.query, origin: { kind: 'user' }, model, ...(agent ? { agent: { uri: agent } } : {}) };
    // A chat in the middle of a turn takes the job as its next message, as a person's message typed meanwhile would be.
    if (chat.activeTurn) await this.act(c, own.chat, { type: 'chat/pendingMessageSet', id: randomUUID(), kind: 'queued', message });
    else await this.act(c, own.chat, { type: 'chat/turnStarted', turnId: randomUUID(), startedAt: new Date().toISOString(), message });
    this.p.turnLog.note({ at: Date.now(), title: req.title, session: id, trigger: req.trigger ?? 'chat', ...(agent && req.agent ? { agent: req.agent } : {}), requested: model.id, role: picked ? PERSON_ROLE : role });
    this.p.trace(`[jobs-chats] ${req.title}: the job ${chat.activeTurn ? 'was queued in' : 'started in'} ${created ? 'a new' : 'its'} session, in the background${agent ? ` (${req.agent})` : ''}`);
    // The agent is the chat's own too, not only this turn's. VS Code's
    // picker reads it from the chat's draft, so the chat opens on it and what the person types next goes to it. A draft's text is kept as it is.
    // The draft's model follows the turn's too, or a model J.O.B.S set earlier would stay in the picker and later pass for the person's pick.
    const shown = (chat.draft?.model as { id?: unknown } | undefined)?.id;
    if ((agent && chat.draft?.agent?.uri !== agent) || (shown !== undefined && shown !== model.id)) {
      const draft = { text: chat.draft?.text ?? '', origin: { kind: 'user' }, model, ...(agent ? { agent: { uri: agent } } : chat.draft?.agent ? { agent: chat.draft.agent } : {}) };
      await this.act(c, own.chat, { type: 'chat/draftChanged', draft }).catch((err: unknown) => this.p.trace(`[jobs-chats] ${req.title}: the chat's agent could not be set (${err instanceof Error ? err.message : String(err)})`));
    }
    return { uri: sessionChatUri(this.provider, id), created };
  }

  /** Unarchives an agent-host chat (as the sessions list's Unarchive does); true when it is not archived afterwards. Never throws. */
  async unarchive(uri: string): Promise<boolean> {
    const id = sessionIdOf(uri);
    if (!id) return false;
    try {
      const c = await this.connection();
      const st = await this.state(c, ahpSession(id));
      return isArchivedState(st) ? await this.unarchiveIn(c, ahpSession(id)) : true;
    } catch {
      return false;
    }
  }

  /** Archives an agent-host chat (as the sessions list's Archive does); true when it is archived afterwards. Never throws. */
  async archive(uri: string): Promise<boolean> {
    const id = sessionIdOf(uri);
    if (!id) return false;
    try {
      const c = await this.connection();
      const session = ahpSession(id);
      if (isArchivedState(await this.state(c, session).catch(() => ({}) as SessionState))) return true;
      await this.act(c, session, { type: 'session/isArchivedChanged', isArchived: true }).catch(() => undefined);
      return isArchivedState(await this.state(c, session).catch(() => ({}) as SessionState));
    } catch {
      return false;
    }
  }

  private async unarchiveIn(c: AhpConnection, session: string): Promise<boolean> {
    await this.act(c, session, { type: 'session/isArchivedChanged', isArchived: false }).catch(() => undefined);
    const after = await this.state(c, session).catch(() => ({}) as SessionState);
    return !isArchivedState(after);
  }

  /**
   * Each window's
   * J.O.B.S is a new client, so the chats the earlier one served had nobody to run their J.O.B.S tools. Those this window's work tracks (`adoptable`), served by
   * another J.O.B.S client and not open in a window, are taken back: J.O.B.S is their client again. Answers how many. Never throws.
   */
  async readopt(): Promise<number> {
    if (!this.p.adoptable) return 0;
    try {
      const c = await this.connection();
      const list = await c.request<{ items?: { resource?: string; modifiedAt?: string }[] }>('listSessions', {});
      const recent = [...(list?.items ?? [])].filter((i) => i.resource && !this.owned.has(i.resource)).sort((a, b) => String(b.modifiedAt ?? '').localeCompare(String(a.modifiedAt ?? ''))).slice(0, 40);
      let n = 0;
      for (const it of recent) {
        const session = it.resource!;
        const st = await this.state(c, session).catch(() => undefined);
        const clients = st?.activeClients ?? [];
        const stale = clients.filter((a) => a.clientId.startsWith('jobs-') && a.clientId !== this.clientId);
        const window = clients.some((a) => !a.clientId.startsWith('jobs-'));
        if (!st?.defaultChat || !st.title || !stale.length || window || isArchivedState(st) || !this.p.adoptable(st.title)) {
          c.notify('unsubscribe', { channel: session });
          continue;
        }
        for (const a of stale) await this.act(c, session, { type: 'session/activeClientRemoved', clientId: a.clientId }).catch(() => undefined);
        const own: Owned = { title: st.title, chat: st.defaultChat, attached: false };
        this.owned.set(session, own);
        await this.attach(c, session, own);
        await c.request('subscribe', { channel: own.chat }).catch(() => undefined);
        this.p.trace(`[jobs-chats] ${own.title}: taken back after a reload; J.O.B.S serves its tools again`);
        n++;
      }
      return n;
    } catch (err) {
      this.p.trace(`[jobs-chats] the chats of an earlier window could not be taken back (${err instanceof Error ? err.message : String(err)})`);
      return 0;
    }
  }

  private disposed = false;
  private reattachTimer: ReturnType<typeof setTimeout> | undefined;
  private reattachTries = 0;

  /** Reconnects with a growing wait (0.5 s, 1 s, 2 s ... at most 30 s) while J.O.B.S serves a chat, and takes those chats back. */
  private scheduleReattach(): void {
    if (this.disposed || this.reattachTimer || this.owned.size === 0) return;
    const wait = Math.min(30_000, 500 * 2 ** this.reattachTries++);
    this.reattachTimer = setTimeout(() => {
      this.reattachTimer = undefined;
      void this.reattachAll();
    }, wait);
    (this.reattachTimer as { unref?: () => void }).unref?.();
  }

  /**
   * The chats J.O.B.S served before the connection closed get J.O.B.S as their client again, with its tools, unless a window has the chat open (the
   * person's window then serves it, as on a first attach). Answers how many. Never throws; a failure tries again later.
   */
  async reattachAll(): Promise<number> {
    if (this.disposed) return 0;
    try {
      const c = await this.connection();
      let n = 0;
      for (const [session, own] of this.owned) {
        if (own.attached) continue;
        const st = await this.state(c, session).catch(() => undefined);
        if (!st || isArchivedState(st)) continue;
        if ((st.activeClients ?? []).some((a) => a.clientId !== this.clientId && !a.clientId.startsWith('jobs-'))) continue;
        for (const a of (st.activeClients ?? []).filter((x) => x.clientId.startsWith('jobs-') && x.clientId !== this.clientId)) await this.act(c, session, { type: 'session/activeClientRemoved', clientId: a.clientId }).catch(() => undefined);
        await this.attach(c, session, own);
        await c.request('subscribe', { channel: own.chat }).catch(() => undefined);
        n++;
      }
      this.reattachTries = 0;
      if (n) this.p.trace(`[jobs-chats] the agent host connection came back: J.O.B.S serves ${n} chat(s) again, with its tools`);
      return n;
    } catch (err) {
      this.p.trace(`[jobs-chats] the agent host connection could not be made again yet (${err instanceof Error ? err.message : String(err)}); trying again`);
      this.scheduleReattach();
      return 0;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.reattachTimer) clearTimeout(this.reattachTimer);
    this.reattachTimer = undefined;
    void this.conn?.then((c) => c.close(), () => undefined);
    this.conn = undefined;
  }
}
