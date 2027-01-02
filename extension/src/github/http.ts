// The shared HTTP layer of J.O.B.S's own API clients (GitHub now, Jira in stage J). vscode-free.
//
//  - One attempt is a `HttpTransport.send`; `HttpClient.request` wraps it with a timeout, retries with backoff on a 5xx, a dropped
//    connection and a SHORT secondary rate limit, and the diagnoses people need at work: an HTML answer where JSON was expected
//    ("probably a proxy or a login page"), a refused TLS certificate, a proxy that refused.
//  - A long rate limit is NOT waited out here: it is thrown as `RateLimitError` so the caller's backoff (the RefreshController)
//    owns the wait.
//  - Proxy: VS Code's `http.proxy` setting, else HTTPS_PROXY / HTTP_PROXY, with NO_PROXY. HTTPS goes through a CONNECT tunnel.
//    CA: Node already reads NODE_EXTRA_CA_CERTS; `ca` adds more (VS Code's `http.proxyStrictSSL=false` becomes `strictSsl: false`).
//  - A token is passed in a header and is never written to an error message or a log line.

import * as http from 'node:http';
import * as https from 'node:https';
import * as tls from 'node:tls';
import { RateLimitError } from '../inbox/feedTypes.js';
import { inBackground, type Ask, type Pace, type Seen, type Service } from '../pace/pace.js';
import type { HttpEpisode } from './episodes.js';

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** Bytes sent instead of `body` (a multipart upload: a Jira attachment). */
  bytes?: Uint8Array;
  timeoutMs?: number;
  /** Overrides the client's inline rate-limit wait for this request (0 = never wait here, throw RateLimitError at once). */
  maxInlineWaitMs?: number;
  /** Overrides the client's retries for this request. A write that must not be sent twice passes 0. */
  retries?: number;
}

export interface HttpResponse {
  status: number;
  /** Lowercase names. */
  headers: Record<string, string>;
  text: string;
}

/** One attempt, no policy. A network failure rejects with an `HttpNetworkError`. */
export interface HttpTransport {
  send(req: HttpRequest): Promise<HttpResponse>;
}

export class HttpNetworkError extends Error {
  constructor(
    message: string,
    readonly code: string | undefined,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'HttpNetworkError';
  }
}

/** The answer was a web page (or anything but JSON) where JSON was expected. */
export class HtmlInsteadOfJsonError extends Error {
  constructor(
    readonly host: string,
    readonly status: number,
  ) {
    super(
      `${host} answered with a web page instead of JSON (HTTP ${status}). This usually means a proxy, a VPN portal or a single-sign-on page is in the way: sign in there in a browser, or set the proxy (http.proxy / HTTPS_PROXY) and try again.`,
    );
    this.name = 'HtmlInsteadOfJsonError';
  }
}

// ------------------------------------------------------------------------------------------------------------------- proxy

export interface ProxyConfig {
  /** `http.proxy`; empty means "use the environment". */
  setting?: string;
  env?: Record<string, string | undefined>;
}

function envOf(env: Record<string, string | undefined>, name: string): string | undefined {
  return env[name] ?? env[name.toLowerCase()];
}

/** True when NO_PROXY names the host (exact, or a `.suffix` / bare suffix domain, or `*`). */
export function bypassesProxy(host: string, noProxy: string | undefined): boolean {
  if (!noProxy) return false;
  const bare = host.toLowerCase().replace(/:\d+$/, '');
  for (const raw of noProxy.split(',')) {
    const e = raw.trim().toLowerCase().replace(/:\d+$/, '');
    if (!e) continue;
    if (e === '*') return true;
    const suffix = e.startsWith('.') ? e.slice(1) : e;
    if (bare === suffix || bare.endsWith(`.${suffix}`)) return true;
  }
  return false;
}

/** The proxy URL to use for `target`, or undefined. */
export function resolveProxy(target: string, cfg: ProxyConfig = {}): URL | undefined {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return undefined;
  }
  const env = cfg.env ?? process.env;
  if (bypassesProxy(url.host, envOf(env, 'NO_PROXY'))) return undefined;
  const raw = (cfg.setting ?? '').trim() || (url.protocol === 'https:' ? envOf(env, 'HTTPS_PROXY') ?? envOf(env, 'HTTP_PROXY') : envOf(env, 'HTTP_PROXY')) || '';
  if (!raw.trim()) return undefined;
  try {
    return new URL(/^[a-z]+:\/\//i.test(raw.trim()) ? raw.trim() : `http://${raw.trim()}`);
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------------------------------------------------------- the real transport

export interface NodeTransportOptions {
  proxy?: ProxyConfig;
  /** Extra CA certificates (PEM). */
  ca?: string | string[];
  /** false when VS Code's `http.proxyStrictSSL` is off. */
  strictSsl?: boolean;
}

function readBody(res: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on('data', (c: Buffer) => chunks.push(c));
    res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    res.on('error', reject);
    res.on('aborted', () => reject(new Error('the connection closed before the answer ended')));
  });
}

function headersOf(res: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  // Set-Cookie lines stay apart (a newline cannot be in a header value; a comma is in every Expires date)
  for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(k.toLowerCase() === 'set-cookie' ? '\n' : ', ') : v;
  return out;
}

const TLS_CODES = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'CERT_HAS_EXPIRED', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID']);
const RETRYABLE_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH']);

export function networkError(err: unknown, host: string): HttpNetworkError {
  const code = (err as { code?: string } | null)?.code;
  const text = err instanceof Error ? err.message : String(err);
  if (code && TLS_CODES.has(code)) {
    return new HttpNetworkError(`${host}: the TLS certificate was not accepted (${code}). Behind a company proxy this is usually its own certificate: point NODE_EXTRA_CA_CERTS at the company CA file, or turn http.proxyStrictSSL off in VS Code.`, code, false);
  }
  if (code === 'ENOTFOUND') return new HttpNetworkError(`${host}: the name could not be resolved (ENOTFOUND). Check the host name and the VPN.`, code, false);
  if (code === 'ECONNREFUSED') return new HttpNetworkError(`${host}: the connection was refused (ECONNREFUSED).`, code, true);
  return new HttpNetworkError(`${host}: ${text.slice(0, 200)}`, code, (code !== undefined && RETRYABLE_CODES.has(code)) || /timed out|closed before/i.test(text));
}

export class NodeTransport implements HttpTransport {
  constructor(private readonly opts: NodeTransportOptions = {}) {}

  send(req: HttpRequest): Promise<HttpResponse> {
    const target = new URL(req.url);
    const proxy = resolveProxy(req.url, this.opts.proxy);
    return new Promise<HttpResponse>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void): void => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          fn();
        }
      };
      let cancel: () => void = () => undefined;
      const timer = setTimeout(() => {
        cancel();
        done(() => reject(new HttpNetworkError(`${target.host}: no answer within ${Math.round((req.timeoutMs ?? 30_000) / 1000)} s`, 'ETIMEDOUT', true)));
      }, req.timeoutMs ?? 30_000);
      const fail = (err: unknown): void => done(() => reject(networkError(err, target.host)));
      const headers: Record<string, string> = { 'user-agent': 'jobs-vscode', accept: 'application/json', ...(req.headers ?? {}) };
      const payload = req.bytes ?? req.body;
      if (payload !== undefined) headers['content-length'] = String(Buffer.byteLength(payload));
      const respond = (res: http.IncomingMessage): void => {
        readBody(res).then(
          (text) => done(() => resolve({ status: res.statusCode ?? 0, headers: headersOf(res), text })),
          fail,
        );
      };
      const tlsOptions = { ...(this.opts.ca ? { ca: this.opts.ca } : {}), ...(this.opts.strictSsl === false ? { rejectUnauthorized: false } : {}) };
      try {
        if (target.protocol === 'http:' && proxy) {
          // Plain HTTP through a proxy: the absolute URI goes on the request line.
          const pr = http.request({ host: proxy.hostname, port: proxy.port || 80, method: req.method, path: req.url, headers: { ...headers, host: target.host, ...proxyAuth(proxy) } }, respond);
          cancel = () => pr.destroy();
          pr.on('error', fail);
          pr.end(payload);
        } else if (target.protocol === 'http:') {
          const r = http.request({ host: target.hostname, port: target.port || 80, method: req.method, path: `${target.pathname}${target.search}`, headers }, respond);
          cancel = () => r.destroy();
          r.on('error', fail);
          r.end(payload);
        } else if (proxy) {
          // HTTPS through a proxy: CONNECT, then TLS over the tunnel.
          const connect = http.request({ host: proxy.hostname, port: proxy.port || 80, method: 'CONNECT', path: `${target.hostname}:${target.port || 443}`, headers: { host: `${target.hostname}:${target.port || 443}`, ...proxyAuth(proxy) } });
          cancel = () => connect.destroy();
          connect.on('error', fail);
          connect.on('connect', (cres, socket) => {
            if (cres.statusCode !== 200) {
              socket.destroy();
              done(() => reject(new HttpNetworkError(`the proxy ${proxy.host} refused the tunnel to ${target.host} (HTTP ${cres.statusCode}). Check http.proxy and the proxy's sign-in.`, 'EPROXY', false)));
              return;
            }
            const agent = new https.Agent({ keepAlive: false });
            (agent as unknown as { createConnection: unknown }).createConnection = () => tls.connect({ socket, servername: target.hostname, ...tlsOptions });
            const r = https.request({ host: target.hostname, port: target.port || 443, method: req.method, path: `${target.pathname}${target.search}`, headers, agent }, respond);
            cancel = () => r.destroy();
            r.on('error', fail);
            r.end(payload);
          });
          connect.end();
        } else {
          const r = https.request({ host: target.hostname, port: target.port || 443, method: req.method, path: `${target.pathname}${target.search}`, headers, ...tlsOptions }, respond);
          cancel = () => r.destroy();
          r.on('error', fail);
          r.end(payload);
        }
      } catch (err) {
        fail(err);
      }
    });
  }
}

function proxyAuth(proxy: URL): Record<string, string> {
  if (!proxy.username) return {};
  return { 'proxy-authorization': `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}` };
}

// ------------------------------------------------------------------------------------------------------------------ the policy

export interface HttpClientOptions {
  transport: HttpTransport;
  /** When a request may go (pace/pace.ts), one for every client of the service. Absent: at once. */
  pace?: { pace: Pace; service: Service };
  /** Attempts after the first. Default 3. */
  retries?: number;
  /** First backoff; doubles each time. Default 400 ms. */
  baseDelayMs?: number;
  /** A rate-limit wait up to this long is waited out here; a longer one is thrown. Default 5 s. */
  maxInlineWaitMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called on each retry, for the trace. Never receives a header. */
  onRetry?: (info: { url: string; attempt: number; reason: string; waitMs: number }) => void;
  /** Called at most once per `request()` that retried, waited on a rate limit or gave up: the the maintainers report hook. It carries a status word, never a message. */
  onEpisode?: (episode: HttpEpisode) => void;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Milliseconds from `Retry-After` (seconds, or a date) or `X-RateLimit-Reset` (epoch seconds, or a date); undefined when neither is there. */
export function waitFromHeaders(headers: Record<string, string>, now: number): number | undefined {
  const raw = headers['retry-after']?.trim();
  if (raw) {
    const after = Number(raw);
    if (Number.isFinite(after)) return Math.max(0, after) * 1000;
    if (Number.isFinite(Date.parse(raw))) return Math.max(0, Date.parse(raw) - now);
  }
  const reset = resetOf(headers);
  return reset === undefined ? undefined : Math.max(0, reset - now);
}
function resetOf(headers: Record<string, string>): number | undefined {
  const raw = headers['x-ratelimit-reset']?.trim();
  if (!raw) return undefined;
  const at = Number.isFinite(Number(raw)) ? Number(raw) * 1000 : Date.parse(raw);
  return Number.isFinite(at) && at > 0 ? at : undefined;
}
const num = (v: string | undefined): number | undefined => (v?.trim() && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** What an answer says about the allowance: GitHub and Jira Cloud name when it is whole again, Jira Data Center how fast it grows back. */
export function seenIn(res: Pick<HttpResponse, 'status' | 'headers' | 'text'>, now: number): Seen {
  const h = res.headers;
  if (isRateLimited(res) || (res.status === 503 && h['retry-after'] !== undefined)) {
    const waitMs = waitFromHeaders(h, now);
    return { limited: true, ...(waitMs !== undefined ? { waitMs } : {}) };
  }
  const limit = num(h['x-ratelimit-limit']);
  const remaining = num(h['x-ratelimit-remaining']);
  if (limit === undefined || remaining === undefined) return {};
  const resetAt = resetOf(h);
  const every = num(h['x-ratelimit-interval-seconds']);
  const fill = num(h['x-ratelimit-fillrate']);
  if (every && fill) return { limit, remaining, refillPerMs: fill / (every * 1000) };
  return resetAt === undefined ? {} : { limit, remaining, resetAt };
}

/** What a request is, for its pace: a question sent by POST (GraphQL, a search) is a read. */
export function askOf(service: Service, req: Pick<HttpRequest, 'method' | 'url' | 'body'>): Ask {
  const u = new URL(req.url);
  const graphql = /\/graphql$/.test(u.pathname);
  const read = req.method === 'GET' || (graphql ? !/^\s*\{\s*"query"\s*:\s*"\s*mutation\b/.test(req.body ?? '') : /\/search(\/jql)?$/.test(u.pathname));
  const resource = service !== 'github' ? undefined : graphql ? 'graphql' : /\/search\//.test(u.pathname) ? 'search' : 'core';
  return { service, host: u.host.replace(/^api\./, ''), ...(resource ? { resource } : {}), ...(read ? {} : { write: true }) };
}

/** True when a 403 / 429 is a rate limit rather than a refusal. */
export function isRateLimited(res: Pick<HttpResponse, 'status' | 'headers' | 'text'>): boolean {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  return res.headers['retry-after'] !== undefined || res.headers['x-ratelimit-remaining'] === '0' || /rate limit|abuse|secondary/i.test(res.text);
}

export function looksLikeHtml(res: Pick<HttpResponse, 'headers' | 'text'>): boolean {
  const type = (res.headers['content-type'] ?? '').toLowerCase();
  if (type.includes('json')) return false;
  if (type.includes('html')) return true;
  return /^\s*<(!doctype|html|head|body)/i.test(res.text);
}

/** HTTP 999 is not a GitHub status: it is what a proxy, a gateway or a bot filter answers when it blocks a request.
 * It is a network block like a login page: never retried as a server fault, and reported as the proxy kind. */
export function isProxyBlock(res: Pick<HttpResponse, 'status' | 'headers' | 'text'>): boolean {
  return res.status === 999 || looksLikeHtml(res);
}

export class HttpClient {
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly opts: HttpClientOptions) {
    this.sleep = opts.sleep ?? defaultSleep;
    this.now = opts.now ?? Date.now;
  }

  /** The same question asked while the first is under way gets the first one's answer. */
  private readonly asking = new Map<string, Promise<HttpResponse>>();

  /** The final response (any status the policy does not retry), or a thrown RateLimitError / HttpNetworkError. */
  async request(req: HttpRequest): Promise<HttpResponse> {
    if (!this.opts.pace || req.method !== 'GET' || req.body !== undefined || req.bytes) return this.ask(req);
    // what runs in the background may wait long, so a person never shares its turn
    const key = JSON.stringify([!!inBackground(), req]);
    const same = this.asking.get(key);
    if (same) return same;
    const mine = this.ask(req).finally(() => this.asking.delete(key));
    this.asking.set(key, mine);
    return mine;
  }

  private async ask(req: HttpRequest): Promise<HttpResponse> {
    const retries = req.retries ?? this.opts.retries ?? 3;
    const base = this.opts.baseDelayMs ?? 400;
    const inline = req.maxInlineWaitMs ?? this.opts.maxInlineWaitMs ?? 5000;
    const host = new URL(req.url).host;
    let trouble: 'transient' | 'rate_limit' | undefined;
    let lastWord = '';
    const say = (outcome: HttpEpisode['outcome'], attempts: number, topic: 'transient' | 'rate_limit', sample: string, stage?: string): void => {
      try {
        this.opts.onEpisode?.({ topic, outcome, attempts, sample, ...(stage ? { stage } : {}) });
      } catch {
        // reporting never breaks the request
      }
    };
    const paced = this.opts.pace;
    for (let attempt = 0; ; attempt++) {
      const done = await paced?.pace.enter({ ...askOf(paced.service, req), inlineMs: inline });
      let res: HttpResponse | undefined;
      let netErr: HttpNetworkError | undefined;
      try {
        const { maxInlineWaitMs: _ignored, retries: _retries, ...wire } = req;
        res = await this.opts.transport.send({ timeoutMs: this.opts.timeoutMs ?? 30_000, ...wire });
      } catch (err) {
        netErr = err instanceof HttpNetworkError ? err : networkError(err, host);
      } finally {
        done?.(res && seenIn(res, this.now()));
      }
      // In the background a limit is waited out, however long, and uses up no try. Nothing was done with the request, so a write may be sent again too.
      if (paced && res && isRateLimited(res) && inBackground()) {
        trouble = 'rate_limit';
        lastWord = `HTTP ${res.status}`;
        attempt -= 1;
        continue;
      }
      const backoff = base * 2 ** attempt;
      if (netErr) {
        if (!netErr.retryable || attempt >= retries) {
          say('gave-up', attempt + 1, 'transient', netErr.code ?? 'network', netErr.retryable ? 'network' : 'network-fatal');
          throw netErr;
        }
        trouble = 'transient';
        lastWord = netErr.code ?? 'network';
        this.opts.onRetry?.({ url: req.url, attempt: attempt + 1, reason: netErr.message, waitMs: backoff });
        await this.sleep(backoff);
        continue;
      }
      const r = res!;
      if (r.status >= 500 && r.status !== 501 && attempt < retries && !isProxyBlock(r)) {
        trouble = 'transient';
        lastWord = `HTTP ${r.status}`;
        this.opts.onRetry?.({ url: req.url, attempt: attempt + 1, reason: `HTTP ${r.status}`, waitMs: backoff });
        await this.sleep(backoff);
        continue;
      }
      if (isRateLimited(r)) {
        const wait = waitFromHeaders(r.headers, this.now());
        if (wait !== undefined && wait <= inline && attempt < retries) {
          trouble = 'rate_limit';
          lastWord = `HTTP ${r.status}`;
          this.opts.onRetry?.({ url: req.url, attempt: attempt + 1, reason: 'rate limit', waitMs: Math.max(wait, 1) });
          if (!paced) await this.sleep(Math.max(wait, 1)); // the pace keeper holds the next try back by itself
          continue;
        }
        say('gave-up', attempt + 1, 'rate_limit', `HTTP ${r.status}`, 'rate-limit');
        throw new RateLimitError(`HTTP ${r.status}: ${messageOf(r.text) || 'rate limit'}`, wait, r.status);
      }
      if (r.status >= 500 && r.status !== 501 && !isProxyBlock(r)) say('gave-up', attempt + 1, 'transient', `HTTP ${r.status}`, 'http-5xx');
      else if (trouble && r.status < 500) say('recovered', attempt + 1, trouble, lastWord);
      return r;
    }
  }
}

/** The `message` of a GitHub JSON error body, or ''. */
export function messageOf(text: string): string {
  try {
    const m = (JSON.parse(text) as { message?: unknown }).message;
    return typeof m === 'string' ? m.slice(0, 200) : '';
  } catch {
    return '';
  }
}

/**
 * A read a background run needs waits out the
 * service's rate limit (what it asked for, else 30 s) and asks again, up to `maxMs` in all; any other failure, or one past the budget, is thrown.
 */
export async function waitOutRateLimit<T>(read: () => Promise<T>, opts: { maxMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number; trace?: (line: string) => void; what?: string } = {}): Promise<T> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? defaultSleep;
  const until = now() + (opts.maxMs ?? 120_000);
  for (;;) {
    try {
      return await read();
    } catch (err) {
      const limited = err instanceof RateLimitError || /\bHTTP 429\b|rate limit/i.test(err instanceof Error ? err.message : String(err));
      if (!limited) throw err;
      const wait = Math.max(1_000, (err instanceof RateLimitError ? err.retryAfterMs : undefined) ?? 30_000);
      if (now() + wait > until) throw err;
      opts.trace?.(`[jobs-jira] ${opts.what ?? 'a read'} was rate-limited; waiting ${Math.ceil(wait / 1000)} s and asking again`);
      await sleep(wait);
    }
  }
}
