// Item 2: the budget in Copilot credits (1 credit = $0.01). Since 2026-06-01 Copilot bills tokens, so a call's credits are
//   100 x (uncached_in x r_in + cached_in x r_cached + out x r_out) / 1,000,000, with the model's rates in USD per 1M tokens
// (and its long-context rates when the input is over its threshold). The extension sees no usage figure from Copilot, so the
// tokens are J.O.B.S's own counts (`countTokens`, else chars/4) and every row is marked an estimate. Rows are kept per role and
// per model in `credits.jsonl`; the CLI's own units (premium requests, nano-AIU) stay in the sidecar spend log as before.
// `vscode`-free.
//
// Rates are NEVER written into logic: defaults are in creditTable.ts, `jobs.budget.rates` overrides them, and the same numbers
// are tunables (Expose) in cents per 1M tokens. ALL DEFAULTS ARE UNVERIFIED until the first run at work.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { retryFsSync } from '../resilience/storage.js';
import { ticketInScope } from '../projects/projects.js';
import { tunable, type TunableKey } from '../resilience/tunables.js';
import { DEFAULT_RATE_TABLE, DEFAULT_RUN_IDLE_MS, rateTunableKey, type CallTokens, type LongContextTier, type Rates, type RateRow } from './creditTable.js';

export { DEFAULT_RATE_TABLE, DEFAULT_CREDITS_PER_RUN, DEFAULT_RUN_IDLE_MS, DEFAULT_STOP_PCT, DEFAULT_WARN_PCT, estimateTokens, type CallTokens, type Rates, type RateRow } from './creditTable.js';

export const CREDITS_FILE = 'credits.jsonl';

export interface CreditCaps {
  perDay: number;
  perMonth: number;
  perRun: number;
}

/** `jobs.budget.rates`: model fragment -> rates in USD per 1M tokens. Wins over the default table. */
export interface UserRate extends Partial<Rates> {
  longContext?: Partial<LongContextTier>;
}
export type UserRates = Record<string, UserRate> | undefined;

export interface ResolvedRates {
  rates: Rates;
  longContext?: LongContextTier;
  /** Where it came from: the setting's key, or the table row id. */
  source: string;
}

function isRate(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

type Read = (key: TunableKey) => number;
const cents = (read: Read, id: string, field: Parameters<typeof rateTunableKey>[1]): number => read(rateTunableKey(id, field) as TunableKey) / 100;

function fromRow(row: RateRow, read: Read): ResolvedRates {
  const out: ResolvedRates = {
    rates: { input: cents(read, row.id, 'input'), cachedInput: cents(read, row.id, 'cachedInput'), output: cents(read, row.id, 'output') },
    source: row.id,
  };
  if (row.longContext) {
    out.longContext = {
      aboveTokens: read(rateTunableKey(row.id, 'long.aboveTokens') as TunableKey),
      input: cents(read, row.id, 'long.input'),
      cachedInput: cents(read, row.id, 'long.cachedInput'),
      output: cents(read, row.id, 'long.output'),
    };
  }
  return out;
}

/** The rates for a model id or name. A setting entry wins over the table (and its tunables); an unknown model uses the `other` row. */
export function resolveRates(model: string | undefined, user?: UserRates, read: Read = tunable): ResolvedRates {
  const m = (model ?? '').toLowerCase();
  const base = (): ResolvedRates => {
    for (const row of DEFAULT_RATE_TABLE) if (row.match.length > 0 && m && row.match.some((f) => m.includes(f))) return fromRow(row, read);
    return fromRow(DEFAULT_RATE_TABLE.find((r) => r.id === 'other')!, read);
  };
  if (user && m) {
    const key = Object.keys(user)
      .filter((k) => k.trim() && m.includes(k.trim().toLowerCase()))
      .sort((a, b) => b.length - a.length)[0];
    if (key) {
      const u = user[key]!;
      const b = base();
      const rates: Rates = {
        input: isRate(u.input) ? u.input : b.rates.input,
        cachedInput: isRate(u.cachedInput) ? u.cachedInput : b.rates.cachedInput,
        output: isRate(u.output) ? u.output : b.rates.output,
      };
      const lc = u.longContext;
      const longContext: LongContextTier | undefined =
        lc && isRate(lc.aboveTokens)
          ? { aboveTokens: lc.aboveTokens, input: isRate(lc.input) ? lc.input : rates.input, cachedInput: isRate(lc.cachedInput) ? lc.cachedInput : rates.cachedInput, output: isRate(lc.output) ? lc.output : rates.output }
          : b.longContext;
      return { rates, ...(longContext ? { longContext } : {}), source: `jobs.budget.rates["${key}"]` };
    }
  }
  return base();
}

/** Credits for one call: 100 x (uncached x r_in + cached x r_cached + out x r_out) / 1M. The long-context rates apply when the input is over the tier's threshold. */
export function creditsFor(resolved: ResolvedRates, t: CallTokens): number {
  const cached = Math.min(Math.max(0, t.cachedInputTokens ?? 0), t.inputTokens);
  const uncached = Math.max(0, t.inputTokens - cached);
  const r = resolved.longContext && t.inputTokens > resolved.longContext.aboveTokens ? resolved.longContext : resolved.rates;
  return (100 * (uncached * r.input + cached * r.cachedInput + Math.max(0, t.outputTokens) * r.output)) / 1_000_000;
}

export interface CreditRow {
  at: number;
  role: string;
  /** The exact model id that answered, or the model asked for, or `unknown`. */
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Credits for the call (rates x tokens). Fractions are kept; the view rounds. */
  credits: number;
  /** The rate row used. */
  rates: string;
  /** Always true today: the extension counts its own tokens (Copilot reports none). */
  estimated: boolean;
  /** The ticket the call was made for (the one in scope), when there is one: runs side by side each count their own calls. */
  key?: string;
}

export type CreditScope = 'run' | 'day' | 'month';

export interface CreditBreach {
  scope: CreditScope;
  limit: number;
  used: number;
}

export function describeBreach(b: CreditBreach): string {
  const word = b.scope === 'run' ? 'per-run' : b.scope === 'day' ? 'per-day' : 'per-month';
  return `credit budget: ${word} cap of ${round(b.limit)} credits reached (${round(b.used)} used)`;
}

export function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}
function utcMonth(at: number): string {
  return new Date(at).toISOString().slice(0, 7);
}

export interface Usage {
  credits: number;
  calls: number;
}

/** Appends one row per call to `credits.jsonl`, shared by every window; keeps the current month in memory and reads it again when the file changed. A full disk never stops a model call. */
export class CreditLedger {
  private rows: CreditRow[] = [];
  /** Rows this window could not write: kept beside what is read from the file. */
  private unsaved: CreditRow[] = [];
  /** Size and time of the file as last read, so another window's rows are picked up. */
  private stamp = '';

  constructor(
    private readonly storagePath: string | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  private file(): string | undefined {
    return this.storagePath ? path.join(this.storagePath, CREDITS_FILE) : undefined;
  }

  private load(): void {
    const f = this.file();
    if (!f) return;
    let stamp: string;
    try {
      const s = fs.statSync(f);
      stamp = `${s.size}:${s.mtimeMs}`;
    } catch {
      return; // no file yet, or not reachable for a moment: keep what is in memory
    }
    if (stamp === this.stamp) return;
    const month = utcMonth(this.now());
    try {
      const read = fs
        .readFileSync(f, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .flatMap((l) => {
          try {
            return [JSON.parse(l) as CreditRow];
          } catch {
            return [];
          }
        })
        .filter((r) => typeof r.at === 'number' && typeof r.credits === 'number' && utcMonth(r.at) === month);
      this.rows = [...read, ...this.unsaved].sort((a, b) => a.at - b.at);
      this.stamp = stamp;
    } catch {
      // keep what is in memory and try again next time
    }
  }

  record(row: CreditRow): void {
    this.load();
    this.rows.push(row);
    const f = this.file();
    if (!f) return;
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      retryFsSync('credit ledger', () => fs.appendFileSync(f, `${JSON.stringify(row)}\n`, 'utf8'));
    } catch {
      this.unsaved.push(row);
    }
  }

  private inScope(scope: CreditScope, runIdleMs: number, key?: string): CreditRow[] {
    this.load();
    const now = this.now();
    if (scope === 'month') return this.rows.filter((r) => utcMonth(r.at) === utcMonth(now));
    const day = this.rows.filter((r) => utcDay(r.at) === utcDay(now));
    if (scope === 'day') return day;
    // run: the trailing calls with no idle gap longer than runIdleMs, still alive now. for a ticket, its own calls and the calls made for no
    // ticket (they may be its own: the sidecar's writer calls carry none), never another ticket's: runs side by side do not share one run's cap.
    const k = key?.trim().toUpperCase();
    const rows = k ? this.rows.filter((r) => !r.key || r.key.toUpperCase() === k) : this.rows;
    const out: CreditRow[] = [];
    let edge = now;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i]!;
      if (edge - r.at > runIdleMs) break;
      out.push(r);
      edge = r.at;
    }
    return out;
  }

  /** `key` (the run scope only): that ticket's run (see `inScope`). */
  used(scope: CreditScope, runIdleMs = DEFAULT_RUN_IDLE_MS, key?: string): number {
    return round(this.inScope(scope, runIdleMs, key).reduce((n, r) => n + r.credits, 0));
  }

  /** Credits used after `at` (what the portal's last read cannot know yet). */
  usedSince(at: number): number {
    this.load();
    return round(this.rows.filter((r) => r.at > at).reduce((n, r) => n + r.credits, 0));
  }

  /** Credits per role and per model for a scope. */
  breakdown(scope: Exclude<CreditScope, 'run'>): { byRole: Record<string, Usage>; byModel: Record<string, Usage> } {
    const byRole: Record<string, Usage> = {};
    const byModel: Record<string, Usage> = {};
    for (const r of this.inScope(scope, 0)) {
      for (const [map, key] of [[byRole, r.role], [byModel, r.model]] as const) {
        const u = (map[key] ??= { credits: 0, calls: 0 });
        u.credits = round(u.credits + r.credits);
        u.calls++;
      }
    }
    return { byRole, byModel };
  }
}

/** What the sidecar's `control/stopAll` does: cancel running pipelines and latch the kill switch. */
export interface CreditKillSwitch {
  stopAll(reason: string): Promise<void>;
}

export interface CreditServiceDeps {
  ledger: CreditLedger;
  /** Read per call, so a changed setting applies at once. */
  caps: () => CreditCaps;
  userRates: () => UserRates;
  /** A non-blocking notice at the warn share of a cap (once per scope and period). */
  warn?: (scope: CreditScope, used: number, limit: number) => void;
  /** Write a breakage report (a ResilienceEvent sink in production). */
  report?: (breach: CreditBreach, role: string | undefined) => void;
  kill?: CreditKillSwitch;
  now?: () => number;
  /** `jobs.budget.enforce` (default true). False: credits are still counted and shown, but no cap warns, refuses a call, latches or fires the kill switch. */
  enforce?: () => boolean;
  /** B3: told every recorded call (its role, model and credits), so the run it belongs to can be charged. Never throws into a call. */
  onRow?: (row: CreditRow) => void;
}

/** The credit budget: records calls, answers "may I call?", and acts at a cap (report, runaway guard, kill switch). */
export class CreditService {
  private acted = new Set<string>();

  constructor(private readonly deps: CreditServiceDeps) {}

  get ledger(): CreditLedger {
    return this.deps.ledger;
  }

  caps(): CreditCaps {
    return this.deps.caps();
  }

  /** Whether the caps act at all (`jobs.budget.enforce`); read per call. Counting and showing never depend on it. */
  enforcing(): boolean {
    try {
      return this.deps.enforce ? this.deps.enforce() !== false : true;
    } catch {
      return true;
    }
  }

  ratesFor(model: string | undefined): ResolvedRates {
    return resolveRates(model, this.deps.userRates());
  }

  /** Records one call: credits from the model's rates and the counted tokens. `key`: the ticket it was made for. Never throws. */
  record(role: string, model: string | undefined, tokens: CallTokens, key?: string): CreditRow {
    const resolved = this.ratesFor(model);
    const row: CreditRow = {
      at: (this.deps.now ?? Date.now)(),
      role,
      model: model?.trim() || 'unknown',
      inputTokens: tokens.inputTokens,
      cachedInputTokens: tokens.cachedInputTokens ?? 0,
      outputTokens: tokens.outputTokens,
      credits: creditsFor(resolved, tokens),
      rates: resolved.source,
      estimated: true,
      ...(key && key.trim() ? { key: key.trim().toUpperCase() } : {}),
    };
    try {
      this.deps.ledger.record(row);
    } catch {
      // accounting never breaks a call
    }
    try {
      this.deps.onRow?.(row);
    } catch {
      // nor does the run ledger
    }
    return row;
  }

  private runIdleMs(): number {
    return tunable('budget.credit.runIdleMinutes') * 60_000;
  }

  /** The first cap already at its stop share (default 100%), or undefined. Also raises the warn notice at the warn share. A cap of 0 is no cap. `key`: the ticket the call is for (its own run cap). */
  check(key?: string): CreditBreach | undefined {
    if (!this.enforcing()) return undefined;
    const caps = this.caps();
    const idle = this.runIdleMs();
    const warnAt = tunable('budget.credit.warnPct') / 100;
    const stopAt = tunable('budget.credit.stopPct') / 100;
    const now = (this.deps.now ?? Date.now)();
    const scopes: [CreditScope, number][] = [['run', caps.perRun], ['day', caps.perDay], ['month', caps.perMonth]];
    for (const [scope, cap] of scopes) {
      if (cap <= 0) continue;
      const used = this.deps.ledger.used(scope, idle, scope === 'run' ? key : undefined);
      if (used >= cap * stopAt) return { scope, limit: round(cap * stopAt), used };
      if (used >= cap * warnAt) {
        const key = `warn:${this.periodKey(scope, now)}`;
        if (!this.acted.has(key)) {
          this.acted.add(key);
          try {
            this.deps.warn?.(scope, used, cap);
          } catch {
            // a notice never blocks a call
          }
        }
      }
    }
    return undefined;
  }

  private periodKey(scope: CreditScope, now: number): string {
    return `${scope}:${scope === 'month' ? utcMonth(now) : scope === 'day' ? utcDay(now) : Math.floor(now / this.runIdleMs())}`;
  }

  /**
   * At a cap: write the breakage report and, at the day or month cap, stop running work (once per scope and period, so a refusal loop does not
   * repeat it).the per-run cap ends THAT run (its calls are refused, it
   * stops with the reason) and does not latch the kill switch for everything else. Never throws.
   */
  async act(breach: CreditBreach, role?: string): Promise<void> {
    if (!this.enforcing()) return;
    const now = (this.deps.now ?? Date.now)();
    const key = `stop:${this.periodKey(breach.scope, now)}`;
    if (this.acted.has(key)) return;
    this.acted.add(key);
    try {
      this.deps.report?.(breach, role);
    } catch {
      // reporting never breaks the call it reports on
    }
    if (breach.scope === 'run') return;
    try {
      await this.deps.kill?.stopAll(describeBreach(breach));
    } catch {
      // the refusal still stands even if the stop could not be sent
    }
  }

  /** Credits used this UTC month up to `at` (what a portal read made at `at` could already count). */
  usedMonthUpTo(at: number): number {
    return round(this.deps.ledger.used('month') - this.deps.ledger.usedSince(at));
  }

  summary(): CreditsSummary {
    const caps = this.caps();
    return {
      usedToday: this.deps.ledger.used('day'),
      capDay: caps.perDay > 0 ? caps.perDay : undefined,
      usedMonth: this.deps.ledger.used('month'),
      capMonth: caps.perMonth > 0 ? caps.perMonth : undefined,
    };
  }
}

export interface CreditsSummary {
  usedToday: number;
  capDay: number | undefined;
  usedMonth: number;
  capMonth: number | undefined;
}

export class CreditCapError extends Error {
  constructor(readonly breach: CreditBreach) {
    super(`${describeBreach(breach)}. Nothing was sent. Raise jobs.budget.creditsPer* or wait for the period to roll over.`);
    this.name = 'CreditCapError';
  }
}

let active: CreditService | undefined;

export function setCreditService(service: CreditService | undefined): void {
  active = service;
}

export function getCreditService(): CreditService | undefined {
  return active;
}

export function currentCreditsSummary(): CreditsSummary {
  return active ? active.summary() : { usedToday: 0, capDay: undefined, usedMonth: 0, capMonth: undefined };
}

const BAR = 0.8;

/** Lines for the budget view: used and remaining per period, then credits per role and per model today. */
export function creditLines(service: CreditService): { lines: string[]; level: 'ok' | 'near' | 'breached' } {
  const caps = service.caps();
  const idle = tunable('budget.credit.runIdleMinutes') * 60_000;
  const enforcing = service.enforcing();
  let level: 'ok' | 'near' | 'breached' = 'ok';
  const period = (name: string, used: number, cap: number): string => {
    if (cap <= 0) return `Credits ${name}: ${round(used)} (no cap)`;
    // Not enforcing: the numbers are shown as they are, but nothing is flagged near or breached (no colour, no alarm).
    if (enforcing && used >= cap) level = 'breached';
    else if (enforcing && used >= cap * BAR && level === 'ok') level = 'near';
    return `Credits ${name}: ${round(used)} of ${round(cap)}, ${round(Math.max(0, cap - used))} remaining`;
  };
  const lines = [
    period('today', service.ledger.used('day'), caps.perDay),
    period('this month', service.ledger.used('month'), caps.perMonth),
    period('this run', service.ledger.used('run', idle), caps.perRun),
  ];
  const today = service.ledger.breakdown('day');
  const fmt = (m: Record<string, Usage>): string =>
    Object.entries(m)
      .sort((a, b) => b[1].credits - a[1].credits)
      .map(([k, u]) => `${k} ${round(u.credits)} (${u.calls} call${u.calls === 1 ? '' : 's'})`)
      .join(', ');
  if (!enforcing) lines.push('Credit caps are not enforced (jobs.budget.enforce is off): credits are counted and shown, but no cap warns, refuses a call or stops work. A block from Copilot or your administrator still applies.');
  lines.push(`Credits by role today: ${fmt(today.byRole) || 'none yet'}`);
  lines.push(`Credits by model today: ${fmt(today.byModel) || 'none yet'}`);
  lines.push("Credits are estimates from the app's own token counts (Copilot reports none; cached input counted as 0). Rates and caps are unverified until the first run at work; change them in jobs.budget.* or the exposed tunables.json.");
  return { lines, level };
}

/**
 * The seam the model routing calls: `guard` refuses a call at a cap (after the report and the stop), `record` adds the call's
 * credits. Both are no-ops until the budget is started, so nothing is ever blocked by an unwired ledger.
 */
export const creditHook = {
  async guard(role?: string): Promise<void> {
    const s = active;
    if (!s) return;
    const breach = s.check(ticketInScope());
    if (!breach) return;
    await s.act(breach, role);
    throw new CreditCapError(breach);
  },
  record(role: string, model: string | undefined, tokens: CallTokens): void {
    active?.record(role, model, tokens, ticketInScope());
  },
};
