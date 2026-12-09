// The ONE table of default Copilot token rates and credit caps (Stage J item 2). Pure data, no imports, so the tunables
// registry can take its defaults from here without a cycle. Since 2026-06-01 Copilot bills token-based GitHub AI Credits
// (1 credit = $0.01), so each model has a RATE in USD per 1M tokens (input, cached input, output) and optionally a
// long-context tier, not a multiplier. The rates are from the pricing page (research, 2026-10-14); every default here,
// rates included, is UNVERIFIED until the first run at work. Never hard-code a rate in logic: read it through the table.

export interface Rates {
  /** USD per 1M uncached input tokens. */
  input: number;
  /** USD per 1M cached input tokens. */
  cachedInput: number;
  /** USD per 1M output tokens. */
  output: number;
}

export interface LongContextTier extends Rates {
  /** Applies when a call's input tokens exceed this. */
  aboveTokens: number;
}

export interface RateRow extends Rates {
  id: string;
  label: string;
  /** Lower-case fragments of a model id or name; the first row with a fragment inside the model wins. `other` has none and matches anything. */
  match: readonly string[];
  longContext?: LongContextTier;
}

/** Order matters: the first matching row wins. `other` (unknown model) uses Sonnet's rates, the dearest listed, so an unknown model is never under-counted. */
export const DEFAULT_RATE_TABLE: readonly RateRow[] = [
  { id: 'sonnet', label: 'Claude Sonnet 5.5', match: ['sonnet'], input: 2, cachedInput: 0.1, output: 10 },
  { id: 'haiku', label: 'Claude Haiku 4.5', match: ['haiku'], input: 1, cachedInput: 0.1, output: 5 },
  { id: 'grok', label: 'Grok 4.7 / 4.6', match: ['grok'], input: 2, cachedInput: 0.5, output: 6, longContext: { aboveTokens: 200_000, input: 4, cachedInput: 1, output: 12 } },
  { id: 'other', label: 'Any other model', match: [], input: 2, cachedInput: 0.1, output: 10 },
];

/** Tunables hold whole numbers, so a rate is kept in cents per 1M tokens (200 = $2.00). */
export const RATE_FIELDS = ['input', 'cachedInput', 'output'] as const;
export type RateField = (typeof RATE_FIELDS)[number];
export function rateTunableKey(rowId: string, field: RateField | `long.${RateField}` | 'long.aboveTokens'): string {
  return `budget.rate.${rowId}.${field}`;
}

/** Default caps in credits; 0 means no cap. UNVERIFIED until the first run at work. */
export const DEFAULT_CREDITS_PER_DAY = 140;
export const DEFAULT_CREDITS_PER_MONTH = 3000;
/** 's fixed per-run cap; 2.4.3 makes the per-run cap automatic unless the person sets one (`runCapFrom`). */
export const DEFAULT_CREDITS_PER_RUN = 40;
/** With a real budget read, one run may use at most this share of what is left of it. */
export const AUTO_RUN_SHARE = 0.25;

/**
 * The per-run cap.
 * Set by the person (any value, 0 = no cap): that. Otherwise automatic: with no real budget read yet there is no per-run cap (credits are still
 * counted, and the day and month caps still apply); with one (the developer portal, now or the last read kept), a quarter of what is left of
 * it, in credits ($0.01 each), so a single run can never eat the rest of the budget. Nothing left: 1 credit, so the next call stops.
 */
/** The real budget as the caps need it: what the portal said was left, when it said so, when it resets. */
export interface RealBudget {
  remainingUsd: number;
  fetchedAt?: number;
  resetAt?: string;
}

const DAY_MS = 86_400_000;

/**
 * The day and
 * month caps. Set by the person: that. Before any real budget read: the defaults. With one: the month cap stops J.O.B.S when the portal budget
 * is used up (what J.O.B.S used this month plus what is left now), and the day cap paces what is left over the days until the reset (today
 * included). "Left now" is the portal's figure minus what J.O.B.S used since that read, so the caps do not rise with every call between reads.
 */
export function periodCapsFrom(
  set: { perDay?: number; perMonth?: number },
  real: RealBudget | undefined,
  used: { today: number; month: number; sinceRead: number },
  now: number,
): { perDay: number; perMonth: number } {
  const own = (v: number | undefined): v is number => v !== undefined && Number.isFinite(v) && v >= 0;
  if (!real || !Number.isFinite(real.remainingUsd)) return { perDay: own(set.perDay) ? set.perDay : DEFAULT_CREDITS_PER_DAY, perMonth: own(set.perMonth) ? set.perMonth : DEFAULT_CREDITS_PER_MONTH };
  const leftNow = Math.max(0, Math.max(0, real.remainingUsd) / 0.01 - Math.max(0, used.sinceRead));
  const reset = real.resetAt ? Date.parse(real.resetAt) : NaN;
  const d = new Date(now);
  const end = Number.isFinite(reset) && reset > now ? reset : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  const days = Math.max(1, Math.ceil((end - now) / DAY_MS));
  // At least 1 credit, so a cap never reads as "no cap" (0).
  const autoMonth = Math.max(1, Math.floor(used.month + leftNow));
  const autoDay = Math.max(1, Math.floor((leftNow + used.today) / days));
  return { perDay: own(set.perDay) ? set.perDay : autoDay, perMonth: own(set.perMonth) ? set.perMonth : autoMonth };
}

export function runCapFrom(setByPerson: number | undefined, real: { remainingUsd: number } | undefined): number {
  if (setByPerson !== undefined && Number.isFinite(setByPerson) && setByPerson >= 0) return setByPerson;
  if (!real || !Number.isFinite(real.remainingUsd)) return 0;
  return Math.max(1, Math.floor((Math.max(0, real.remainingUsd) / 0.01) * AUTO_RUN_SHARE));
}
/** Warn at this share of a cap, stop at this share (whole percent; both are tunables). */
export const DEFAULT_WARN_PCT = 80;
export const DEFAULT_STOP_PCT = 100;
/** A "run" for the per-run cap is the calls since the last idle gap this long (model requests carry no run id). */
export const DEFAULT_RUN_IDLE_MS = 10 * 60_000;

/** What one call used. The extension cannot see Copilot's own usage (the response has no usage field), so these are J.O.B.S's own counts. */
export interface CallTokens {
  inputTokens: number;
  /** Cached input is unknown from the extension; 0 (the conservative, dearer reading) unless something reports it. */
  cachedInputTokens?: number;
  outputTokens: number;
  /** True when a figure is a chars/4 guess because `countTokens` was unavailable. */
  estimated?: boolean;
}

/** Tokens from text when `countTokens` is unavailable or fails. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}
