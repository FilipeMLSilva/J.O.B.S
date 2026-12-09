// `gh api` GET with conditional requests, through the guarded runner (live/allowList.ts names the read-only routes;
// nothing else gets through). `--include` puts the status line and headers in front of the body, which is how a
// 304, an `ETag`, a `Last-Modified`, an `X-Poll-Interval` and a `Retry-After` reach this side. The host travels in
// `--hostname`, the way F4's capability probe passes it for GitHub Enterprise.

import type { CommandRunner } from '../live/ports.js';
import { AccessDeniedError, RateLimitError } from './feedTypes.js';

export interface GhResponse {
  /** 200 or 304; every other status throws. */
  status: number;
  headers: Record<string, string>;
  body: unknown;
}

export interface Conditional {
  etag?: string;
  lastModified?: string;
}

export interface GhApiPort {
  get(path: string, cond?: Conditional): Promise<GhResponse>;
}

/** Splits `gh api --include` output into its status, lowercase header map and body text. */
export function parseInclude(stdout: string): { status: number; headers: Record<string, string>; body: string } | undefined {
  const text = stdout.replace(/^﻿/, '');
  const status = /^HTTP\/[\d.]+ (\d{3})/.exec(text);
  if (!status) return undefined;
  const split = /\r?\n\r?\n/.exec(text);
  const head = split ? text.slice(0, split.index) : text;
  const body = split ? text.slice(split.index + split[0].length) : '';
  const headers: Record<string, string> = {};
  for (const line of head.split(/\r?\n/).slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  return { status: Number(status[1]), headers, body };
}

/** Milliseconds to wait: `Retry-After` seconds, else the `X-RateLimit-Reset` epoch minus now, else unknown. */
export function retryAfterMs(headers: Record<string, string>, now: number): number | undefined {
  const after = Number(headers['retry-after']);
  if (Number.isFinite(after) && headers['retry-after'] !== undefined && headers['retry-after'] !== '') return Math.max(0, after) * 1000;
  const reset = Number(headers['x-ratelimit-reset']);
  if (Number.isFinite(reset) && headers['x-ratelimit-reset'] !== undefined && reset > 0) return Math.max(0, reset * 1000 - now);
  return undefined;
}

function errorMessage(body: string, stderr: string, status: number): string {
  try {
    const message = (JSON.parse(body) as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return `HTTP ${status}: ${message.slice(0, 200)}`;
  } catch {
    // Not JSON: fall through to stderr.
  }
  return `HTTP ${status}: ${stderr.trim().slice(0, 200) || 'no message'}`;
}

export class GhCliApi implements GhApiPort {
  constructor(
    private readonly runner: CommandRunner,
    private readonly host: string,
    private readonly cwd: string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  async get(path: string, cond: Conditional = {}): Promise<GhResponse> {
    const args = ['api', '--include', '--hostname', this.host];
    if (cond.etag) args.push('-H', `If-None-Match: ${cond.etag}`);
    if (cond.lastModified) args.push('-H', `If-Modified-Since: ${cond.lastModified}`);
    args.push(path);
    const result = await this.runner.run('gh', args, { cwd: this.cwd });
    const parsed = parseInclude(result.stdout);
    if (!parsed) {
      // gh could not reach the host at all (not signed in, not installed, offline): no HTTP status to read.
      throw new Error(`gh api ${path.split('?')[0]} failed: ${result.stderr.trim().slice(0, 300) || `exit ${result.code}`}`);
    }
    const { status, headers, body } = parsed;
    if (status === 304) return { status, headers, body: undefined };
    if (status >= 200 && status < 300) {
      let json: unknown;
      try {
        json = body.trim().length === 0 ? null : JSON.parse(body);
      } catch {
        throw new Error(`gh api ${path.split('?')[0]} did not return JSON`);
      }
      return { status, headers, body: json };
    }
    const limited = status === 429 || (status === 403 && (headers['retry-after'] !== undefined || headers['x-ratelimit-remaining'] === '0' || /rate limit|abuse|secondary/i.test(body)));
    if (limited) {
      throw new RateLimitError(errorMessage(body, result.stderr, status), retryAfterMs(headers, this.now()), status);
    }
    // Any other 403 is a refusal of this account, not a rate limit: a plain message, and no backoff.
    if (status === 403) {
      const detail = errorMessage(body, '', status);
      throw new AccessDeniedError(403, this.host, /^\/?repos\/([^/?]+\/[^/?]+)/.exec(path)?.[1], /saml|sso/i.test(detail) || headers['x-github-sso'] !== undefined, detail);
    }
    throw new Error(errorMessage(body, result.stderr, status));
  }
}
