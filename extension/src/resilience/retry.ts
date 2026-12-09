//
// `retryTransient` runs an operation up to `attempts` times. After each try the caller's `transient` says whether what came
// back (a value, or an error) is worth another try; anything else stops at once. The wait doubles from `baseMs` up to `capMs`
// with a little jitter. It returns what happened (how many tries, whether a later try worked) and never reports or throws on
// its own: the caller decides what to raise and what to report. The sleeper and the random source are injectable, so a test
// takes no time. `vscode`-free.

import { tunable } from './tunables.js';

export interface Outcome<T> {
  value?: T;
  error?: unknown;
}

export interface RetryResult<T> extends Outcome<T> {
  /** Tries made in all (the first included). */
  attempts: number;
  /** The last try worked after at least one earlier try had failed transiently. */
  recovered: boolean;
  /** The tries ran out while the last outcome was still a transient failure. */
  exhausted: boolean;
  /** True when the last outcome is an error (a thrown one); false for a value, even a failing one. */
  threw: boolean;
}

export interface RetryOptions<T> {
  /** Tries in all, the first included. */
  attempts: number;
  baseMs?: number;
  capMs?: number;
  /** Fraction of the wait added or removed at random; 0.2 by default. */
  jitter?: number;
  /** Is this outcome a transient failure (so: try again)? A success, and a failure a repeat cannot fix, answer false. */
  transient: (outcome: Outcome<T>) => boolean;
  /** Did the last try work? Default: it threw nothing and `transient` says no. */
  succeeded?: (outcome: Outcome<T>) => boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Called before each wait: the failed try's number and the wait. */
  onRetry?: (info: { attempt: number; waitMs: number; outcome: Outcome<T> }) => void;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The wait before try number `nextAttempt` (2 for the first repeat): base, doubled each time, capped, jittered. */
export function backoffMs(nextAttempt: number, baseMs: number, capMs: number, jitter = 0.2, random: () => number = Math.random): number {
  const raw = Math.min(capMs, baseMs * 2 ** Math.max(0, nextAttempt - 2));
  const spread = raw * jitter * (random() * 2 - 1);
  return Math.max(0, Math.round(raw + spread));
}

export async function retryTransient<T>(run: (attempt: number) => Promise<T>, opts: RetryOptions<T>): Promise<RetryResult<T>> {
  const attempts = Math.max(1, Math.floor(opts.attempts));
  const baseMs = opts.baseMs ?? tunable('retry.baseMs');
  const capMs = opts.capMs ?? tunable('retry.capMs');
  const sleep = opts.sleep ?? realSleep;
  let outcome: Outcome<T> = {};
  let threw = false;
  let failedBefore = false;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    threw = false;
    try {
      outcome = { value: await run(attempt) };
    } catch (error) {
      outcome = { error };
      threw = true;
    }
    const transient = opts.transient(outcome);
    const succeeded = opts.succeeded ? opts.succeeded(outcome) : !threw && !transient;
    if (succeeded) return { ...outcome, attempts: attempt, recovered: failedBefore, exhausted: false, threw };
    if (!transient) return { ...outcome, attempts: attempt, recovered: false, exhausted: false, threw };
    failedBefore = true;
    if (attempt === attempts) break;
    const waitMs = backoffMs(attempt + 1, baseMs, capMs, opts.jitter, opts.random);
    opts.onRetry?.({ attempt, waitMs, outcome });
    await sleep(waitMs);
  }
  return { ...outcome, attempts, recovered: false, exhausted: true, threw };
}

/**
 * Does this error or output text describe a failure that a repeat can fix? A 5xx from the host, a timeout, a dropped
 * connection, a name that would not resolve for a moment. NOT a 401/403/404, not "rate limit" (waiting minutes inside a call
 * is wrong; the Inbox waits between polls), not a validation error, not a refusal.
 */
export function isTransientText(text: string): boolean {
  return TRANSIENT.some((re) => re.test(text));
}

const TRANSIENT: RegExp[] = [
  /\bHTTP\/?[\d.]*\s*5\d\d\b|returned error:\s*5\d\d\b|status(?: code)?:?\s*5\d\d\b/i,
  /bad gateway|service unavailable|gateway time-?out|temporarily unavailable|server (is )?(busy|overloaded)/i,
  /\b(ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH)\b/,
  /connection (was )?(reset|refused|closed|aborted|timed out)|unexpected eof|early eof|tls handshake|i\/o timeout|network is unreachable|temporary failure in name resolution|could not resolve host|no such host/i,
  /timed? ?out|did not (answer|finish|respond) within/i,
  /stream (error|ended|was closed)|socket hang up|request aborted/i,
  /RPC failed|the remote end hung up unexpectedly/i,
];
