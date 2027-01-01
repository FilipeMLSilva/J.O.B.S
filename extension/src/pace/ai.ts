// Every call of a model goes through here: at most a few at once, and when Copilot says to slow down it waits for the time it names and asks again by itself.
// A used-up budget is not that: no waiting brings it back, so it is thrown as it is (budget/blocked.ts). Free of `vscode`.
import { isAdminBudgetBlock } from '../budget/blocked.js';
import { inBackground, type Pace } from './pace.js';
import { pace } from './shared.js';

const LIMIT = /rate.?limit|too many requests|\b429\b|try(?:ing)? again (?:in|after) |slow down|over(?:loaded| capacity)|at capacity/i;
const UNIT: Readonly<Record<string, number>> = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/** How long a sentence like "Please try again in 1 hour 5 minutes" asks to wait. */
export function waitInWords(text: string): number | undefined {
  const at = /\b(?:in|after|wait|for)\s+(?:about |approximately |another )?((?:\d+(?:\.\d+)?\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b[\s,and]*)+)/i.exec(text)?.[1];
  if (!at) return undefined;
  let ms = 0;
  for (const m of at.matchAll(/(\d+(?:\.\d+)?)\s*([smhd])/gi)) ms += Number(m[1]) * UNIT[m[2]!.toLowerCase()]!;
  return ms > 0 ? ms : undefined;
}

/** Undefined: this is not a limit that passes by itself. */
export function aiLimit(err: unknown): { waitMs?: number } | undefined {
  if (isAdminBudgetBlock(err)) return undefined;
  const e = err as { message?: unknown; code?: unknown; cause?: { message?: unknown } } | undefined;
  const text = [e?.code, e?.message ?? err, e?.cause?.message].filter((x) => typeof x === 'string').join(' ');
  if (!LIMIT.test(text)) return undefined;
  const waitMs = waitInWords(text);
  return waitMs === undefined ? {} : { waitMs };
}

/** Somebody who clicked waits this long for a model before being told. */
export const CLICK_WAITS_MS = 60_000;

/** One call of a model, done again when a limit stopped it. `send` must give nothing away before it is complete. */
export async function aiTurn<T>(send: () => Promise<T>, p: Pace = pace()): Promise<T> {
  for (;;) {
    const done = await p.enter({ service: 'ai', inlineMs: CLICK_WAITS_MS });
    try {
      const out = await send();
      done({});
      return out;
    } catch (err) {
      const lim = aiLimit(err);
      done(lim ? { limited: true, ...lim } : undefined);
      if (!lim || (!inBackground() && p.coolingFor({ service: 'ai' }) > CLICK_WAITS_MS)) throw err;
    }
  }
}

/** A chat's answer, shown as it is written: it takes its turn and tells what it met, and is not done again once words were shown. */
export async function aiStream<P>(open: () => Promise<AsyncIterable<P>>, p: Pace = pace()): Promise<AsyncIterable<P>> {
  const done = await p.enter({ service: 'ai', inlineMs: CLICK_WAITS_MS });
  const no = (err: unknown): never => {
    const lim = aiLimit(err);
    done(lim ? { limited: true, ...lim } : undefined);
    throw err;
  };
  const parts = await open().catch(no);
  return (async function* () {
    try {
      yield* parts;
      done({});
    } catch (err) {
      no(err);
    } finally {
      done(); // the reader left early
    }
  })();
}
