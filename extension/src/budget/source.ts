// /M2: which budget the cockpit shows, and the bar that draws it.
//   1. the developer portal's $ (limit, consumed, remaining, reset date): the source of truth;
//   2. only when the portal cannot be read, J.O.B.S's own monthly credit metrics (cap and used this month, $0.01 a credit), and the UI says so:
//      "estimated from J.O.B.S's own records";
//   3. neither: no bar at all, and the reason is logged once.
// The bar shows a $ figure and a colour only from real portal data: the portal now, or the last portal read kept from before (said with its
// age). J.O.B.S's own estimate never draws a figure on the bar: until the portal has been read once the bar stays grey and says why.
// vscode-free.

import type { PortalBudget, PortalFailure } from './portal.js';
import { usd, type Tone } from './spend.js';

export interface BudgetSource {
  kind: 'portal' | 'estimated';
  limit: number;
  used: number;
  remaining: number;
  resetAt?: string;
  /** When the portal was read (portal source only). */
  fetchedAt?: number;
  /** The figures are the last portal read kept from before; the portal could not be read now. */
  stale?: boolean;
}

/** Where the last real portal read is kept, so a restart or a lapsed sign-in shows real figures, not an estimate. */
export interface LastPortalStore {
  load(): BudgetSource | undefined;
  save(s: BudgetSource): void;
}

export interface OwnCredits {
  /** $ used this month, from J.O.B.S's own credit metrics. */
  usedUsd: number;
  /** $ monthly cap (credits x $0.01); undefined or 0: no cap set. */
  capUsd: number | undefined;
}

export interface BudgetSourceDeps {
  readPortal: () => Promise<{ ok: true; budget: PortalBudget } | { ok: false; reason: PortalFailure; message: string }>;
  own: () => OwnCredits;
  /** Told once per reason: no budget at all, so no bar. */
  logOnce: (line: string) => void;
  /** The last real portal read, kept across restarts. Absent: kept in memory only. */
  lastPortal?: LastPortalStore;
  now?: () => number;
}

export class BudgetSourceService {
  private current: BudgetSource | undefined;
  private lastPortalFailure: string | undefined;
  private lastPortalReason: PortalFailure | undefined;
  private lastReal: BudgetSource | undefined;
  private logged = new Set<string>();

  constructor(private readonly d: BudgetSourceDeps) {
    try {
      this.lastReal = d.lastPortal?.load();
    } catch {
      this.lastReal = undefined;
    }
    // Until the first read answers, the last real figures are on the bar (marked as from before), never a blank or an estimate.
    const kept = this.keptReal();
    if (kept) this.current = kept;
  }

  /** The source now (as of the last `refresh`). Undefined: no bar. */
  get(): BudgetSource | undefined {
    return this.current;
  }

  /** Why the portal could not be read at the last refresh (for the failure line), when it could not. */
  portalProblem(): string | undefined {
    return this.lastPortalFailure;
  }

  /** The reason the portal could not be read at the last refresh, when it could not. */
  portalReason(): PortalFailure | undefined {
    return this.lastPortalReason;
  }

  /** The portal is set up but its sign-in is gone (expired, refused, never made): the person must sign in again. */
  needsSignIn(): boolean {
    return this.lastPortalReason === 'signed-out';
  }

  /** The last real read, as stale figures, unless its period has already reset (then its figures say nothing about now). */
  private keptReal(): BudgetSource | undefined {
    const r = this.lastReal;
    if (!r || r.kind !== 'portal' || !(r.limit > 0)) return undefined;
    const reset = r.resetAt ? Date.parse(r.resetAt) : NaN;
    if (Number.isFinite(reset) && reset <= (this.d.now ?? Date.now)()) return undefined;
    return { ...r, stale: true };
  }

  async refresh(): Promise<BudgetSource | undefined> {
    let portal: Awaited<ReturnType<BudgetSourceDeps['readPortal']>>;
    try {
      portal = await this.d.readPortal();
    } catch (err) {
      portal = { ok: false, reason: 'unreachable', message: `The developer portal read failed (${err instanceof Error ? err.name : 'error'}).` };
    }
    if (portal.ok) {
      this.lastPortalFailure = undefined;
      this.lastPortalReason = undefined;
      const b = portal.budget;
      this.current = { kind: 'portal', limit: b.limit, used: b.consumed, remaining: b.remaining, ...(b.resetAt ? { resetAt: b.resetAt } : {}), fetchedAt: b.fetchedAt };
      this.lastReal = this.current;
      try {
        this.d.lastPortal?.save(this.current);
      } catch {
        // keeping it is a convenience: the bar works without it
      }
      return this.current;
    }
    this.lastPortalFailure = portal.message;
    this.lastPortalReason = portal.reason;
    const kept = this.keptReal();
    if (kept) {
      this.current = kept;
      return this.current;
    }
    const own = this.d.own();
    if (own.capUsd !== undefined && own.capUsd > 0) {
      this.current = { kind: 'estimated', limit: own.capUsd, used: own.usedUsd, remaining: Math.max(0, own.capUsd - own.usedUsd) };
      return this.current;
    }
    this.current = undefined;
    if (!this.logged.has(portal.reason)) {
      this.logged.add(portal.reason);
      this.d.logOnce(`[jobs-budget] no budget bar: ${portal.message} J.O.B.S has no monthly credit cap set either (jobs.budget.creditsPerMonth), so there is nothing to show.`);
    }
    return undefined;
  }
}

// ---- the bar -------------------------------------------------------------------------------------------------------------------------

/** Green under 80%, yellow 80 to 90%, red from 90%. */
export function barTone(pct: number): Exclude<Tone, 'grey'> {
  return pct >= 90 ? 'red' : pct >= 80 ? 'yellow' : 'green';
}

export interface BudgetBarView {
  pct: number;
  tone: Tone;
  /** The hover's first line: "Remaining Budget: $x", or, grey, "Budget: not validated yet". */
  hover: string;
  /** The $ left; absent on a grey bar (no real figure to show). */
  remaining?: string;
  /** Said under the hover's first line: the age of figures kept from before, or why the bar is grey. */
  note?: string;
  /** grey, no real figure yet: the portal has never been read (or its last read is from a period that has reset). */
  pending?: boolean;
}

/** Why the bar is grey, in a few words. */
export const PENDING_NOTE: Record<PortalFailure | 'none', string> = {
  'signed-out': 'Sign in to the developer portal to read it',
  unconfigured: 'The developer portal is not set (jobs.budget.portal.url)',
  unreachable: 'The developer portal could not be reached',
  refused: 'The developer portal refused the read',
  unreadable: 'The developer portal gave no budget figures',
  none: 'Waiting for the developer portal',
};

function ago(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.floor(h / 24)} days ago`;
}

/**
 * The bar. Real portal figures (now, or kept from before and said with their age) colour it; with none it is grey with no $ figure, and drawn
 * only when there is something to wait for (the portal is set up, or J.O.B.S has an estimate it will not show). `problem`: why the last read failed.
 */
/** What "left" reads as: a share of the budget (the default) or the money. `jobs.budget.show`. */
export type BudgetShow = 'percent' | 'money';

export function barView(s: BudgetSource | undefined, opts: { problem?: PortalFailure; now?: number; show?: BudgetShow } = {}): BudgetBarView | undefined {
  if (s?.kind === 'portal' && s.limit > 0) {
    const pct = Math.max(0, (s.used / s.limit) * 100);
    const left = Math.max(0, Math.min(100, (Math.max(0, s.remaining) / s.limit) * 100));
    const remaining = opts.show === 'money' ? `${usd(Math.max(0, s.remaining))} Left` : `${left < 10 && left > 0 ? left.toFixed(1) : Math.round(left)}% Left`;
    const note = s.stale ? `Last read from the developer portal${s.fetchedAt !== undefined ? ` ${ago((opts.now ?? Date.now()) - s.fetchedAt)}` : ''}` : undefined;
    return { pct, tone: barTone(pct), hover: remaining, remaining, ...(note ? { note } : {}) };
  }
  if (!s && (opts.problem === undefined || opts.problem === 'unconfigured')) return undefined;
  return { pct: 100, tone: 'grey', hover: 'Budget: not validated yet', note: PENDING_NOTE[opts.problem ?? 'none'], pending: true };
}
