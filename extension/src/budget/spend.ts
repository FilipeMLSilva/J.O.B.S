// B3 M3 + M4: what every run actually cost, and the estimates that come from it. MECHANICAL: no model, no LM API, no prompt is involved in an
// estimate. Code takes the recorded actual costs of past runs of the same kind of action and reports their median.
//
//   - The recorded actuals: every dispatched run (`begin`) gets the credit rows its model calls produce (`cost`, from J.O.B.S's own credit
//     metrics: creditsFor x the rate table; 1 credit = $0.01), kept per step (the call's role) and model in a local file (`runs.jsonl`).
//   - Attribution: a model call belongs to the most recently begun run that is still active (any activity within `idleMs`). Two runs working at
//     the same moment share by recency, which is the honest limit of a call that carries no ticket of its own (noted in the handover).
//   - The estimate: the median of the totals of past SETTLED runs of the kind (idle for `idleMs`, so the run in flight never skews it), narrowed to
//     the same repo or project once at least `MIN_RUNS` exist there. Under `MIN_RUNS` of the kind: "No estimate yet: n of 5 past <kind> recorded".
//     A number is never invented.
//   - The delivery sum: what one ticket spent, per step and model, for the local record and the one Activity line (never sent to Jira, a PR or
//     ServiceNow: itsm/spendGuard.ts and provenance/marker.ts refuse it).
// vscode-free.

import * as fs from 'node:fs';
import * as path from 'node:path';

/** Every kind of dispatched agent run that has an estimate. */
export type ActionKind = 'start' | 'triage' | 'review' | 'refine' | 'address' | 'checks' | 'touchup';

export const ACTION_KINDS: readonly ActionKind[] = ['start', 'triage', 'review', 'refine', 'address', 'checks', 'touchup'];

/** The plural noun for "No estimate yet: 2 of 5 past <these> recorded". */
export const KIND_WORD: Readonly<Record<ActionKind, string>> = {
  start: 'pipeline runs',
  triage: 'triages',
  review: 'reviews',
  refine: 'refinements',
  address: 'comment rounds',
  checks: 'check fixes',
  touchup: 'touch-ups',
};

export const MIN_RUNS = 5;
export const RUNS_FILE = 'runs.jsonl';
/** 1 credit = $0.01. */
export const USD_PER_CREDIT = 0.01;

export interface RunCost {
  at: number;
  /** The step: the call's role (research, planning, ...). */
  step: string;
  model: string;
  usd: number;
}

export interface RunRecord {
  id: string;
  kind: ActionKind;
  /** The ticket key (or `PR-<n>`). */
  key: string;
  /** The repo or project the run belongs to (for narrowing); '' when unknown. */
  scope: string;
  at: number;
  costs: RunCost[];
}

export type RunEvent =
  | { t: 'begin'; id: string; kind: ActionKind; key: string; scope: string; at: number }
  // `chat`, on a chat cost: the key's chats' credits when it was read (the next baseline).
  | { t: 'cost'; id: string; at: number; step: string; model: string; usd: number; chat?: number }
  // The credits a ticket's chats had already spent when J.O.B.S started counting them (a run began, or a chat was dropped).
  | { t: 'chatbase'; key: string; at: number; credits: number };

/** The step of a run's chat turns (what its agent-host chats spent, as VS Code counts them). */
export const CHAT_STEP = 'chat';
/** A ticket's chats are sampled while its newest run was active this recently (a chat goes on for days: one ticket, one chat). */
export const CHAT_WINDOW_MS = 7 * 86_400_000;

export interface RunStore {
  load(): RunEvent[];
  append(e: RunEvent): void;
}

export function memoryRunStore(): RunStore & { events: RunEvent[] } {
  const events: RunEvent[] = [];
  return { events, load: () => [...events], append: (e) => void events.push(e) };
}

export function fileRunStore(dir: string): RunStore {
  const file = path.join(dir, RUNS_FILE);
  return {
    load() {
      try {
        return fs
          .readFileSync(file, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .flatMap((l) => {
            try {
              const e = JSON.parse(l) as RunEvent;
              return e && (((e.t === 'begin' || e.t === 'cost') && typeof e.id === 'string') || (e.t === 'chatbase' && typeof e.key === 'string' && typeof e.credits === 'number')) ? [e] : [];
            } catch {
              return [];
            }
          });
      } catch {
        return [];
      }
    },
    append(e) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(file, `${JSON.stringify(e)}\n`, 'utf8');
      } catch {
        // kept in memory by the ledger; a full disk never stops a run
      }
    },
  };
}

export interface RunLedgerDeps {
  store: RunStore;
  /** A run is settled, and stops taking calls, after this long with no activity. */
  idleMs: () => number;
  now?: () => number;
  /** What a ticket's chats have spent so far, in credits (0 with no chat yet); undefined when it cannot be read. */
  chatCredits?: (key: string) => number | undefined;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export class RunLedger {
  private runs = new Map<string, RunRecord>();
  private seq = 0;
  /** Per ticket (upper case), its chats' credits already charged to a run (or there before J.O.B.S counted). */
  private readonly chatBase = new Map<string, number>();
  /** When J.O.B.S began counting the chats' own credits (its first chat baseline); undefined while it never has. */
  private chatSince: number | undefined;

  constructor(private readonly d: RunLedgerDeps) {
    for (const e of d.store.load()) this.apply(e);
  }

  private now(): number {
    return (this.d.now ?? Date.now)();
  }

  private apply(e: RunEvent): void {
    if (e.t === 'begin') this.runs.set(e.id, { id: e.id, kind: e.kind, key: e.key, scope: e.scope, at: e.at, costs: [] });
    else if (e.t === 'chatbase') {
      this.chatBase.set(e.key.toUpperCase(), e.credits);
      this.chatSince = Math.min(this.chatSince ?? e.at, e.at);
    }
    else {
      const r = this.runs.get(e.id);
      r?.costs.push({ at: e.at, step: e.step, model: e.model, usd: e.usd });
      if (r && typeof e.chat === 'number') this.chatBase.set(r.key.toUpperCase(), e.chat);
    }
  }

  private emit(e: RunEvent): void {
    this.apply(e);
    this.d.store.append(e);
  }

  /** A run was dispatched. Returns its id. */
  begin(kind: ActionKind, key: string, scope: string): string {
    // What the ticket's chats spent since its last run is that run's, not this one's.
    this.sampleKey(key);
    const at = this.now();
    const id = `${at.toString(36)}-${(this.seq++).toString(36)}`;
    this.emit({ t: 'begin', id, kind, key, scope, at });
    if (!this.chatBase.has(key.toUpperCase())) {
      const now = this.readChats(key);
      if (now !== undefined) this.emit({ t: 'chatbase', key: key.toUpperCase(), at, credits: now });
    }
    return id;
  }

  private readChats(key: string): number | undefined {
    try {
      const c = this.d.chatCredits?.(key);
      return typeof c === 'number' && Number.isFinite(c) && c >= 0 ? c : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * What the ticket's chats spent since the last read is charged to its newest run, as
   * the `chat` step. Only a ticket J.O.B.S took a baseline for (a run began since this shipped) is counted, so a chat's past is never charged to a
   * run. A chat that shrank (dropped, relinked) only moves the baseline. Never throws.
   */
  private sampleKey(key: string): void {
    const k = key.toUpperCase();
    const mine = this.chatBase.get(k);
    if (mine === undefined) return;
    const now = this.readChats(key);
    if (now === undefined || Math.abs(now - mine) < 0.01) return;
    // another window on this storage may have charged these turns already: the log's last baseline counts, not the one this window remembers
    const base = this.storedBase(k) ?? mine;
    this.chatBase.set(k, base);
    if (now < base) {
      this.emit({ t: 'chatbase', key: k, at: this.now(), credits: now });
      return;
    }
    if (now - base < 0.01) return;
    const run = this.all()
      .filter((r) => r.key.toUpperCase() === k)
      .sort((a, b) => b.at - a.at)[0];
    if (!run) return;
    this.emit({ t: 'cost', id: run.id, at: this.now(), step: CHAT_STEP, model: CHAT_STEP, usd: (now - base) * USD_PER_CREDIT, chat: now });
  }

  /** The baseline of a ticket's chats as the log has it now, with what other windows wrote. */
  private storedBase(k: string): number | undefined {
    const ids = new Map<string, string>();
    let base: number | undefined;
    for (const e of this.d.store.load()) {
      if (e.t === 'begin') ids.set(e.id, e.key.toUpperCase());
      else if (e.t === 'chatbase') base = e.key.toUpperCase() === k ? e.credits : base;
      else if (typeof e.chat === 'number' && ids.get(e.id) === k) base = e.chat;
    }
    return base;
  }

  /** Reads the chats of every ticket whose newest run was active within CHAT_WINDOW_MS. Never throws. */
  sampleChats(): void {
    if (!this.d.chatCredits) return;
    const now = this.now();
    const newest = new Map<string, number>();
    for (const r of this.runs.values()) {
      const k = r.key.toUpperCase();
      newest.set(k, Math.max(newest.get(k) ?? 0, this.lastActivity(r)));
    }
    for (const [k, last] of newest) {
      if (now - last > CHAT_WINDOW_MS || !this.chatBase.has(k)) continue;
      try {
        this.sampleKey(k);
      } catch {
        // one ticket's chat never stops the others
      }
    }
  }

  /**
   * B4 M5(b): a run that did NOT come through `jobs.dispatchInChat` (an autonomous start, a direct start, a tool call) is recorded here. When the
   * dispatch already began the same run (it falls back to these direct paths) the live run is reused, never a second one: a duplicate with no costs
   * would drag the median of that kind down. `anyKey`: any live run of the kind counts (a review's PR has no ticket key to match).
   */
  beginOnce(kind: ActionKind, key: string, scope: string, anyKey = false): string {
    const now = this.now();
    for (const r of this.runs.values()) {
      if (r.kind !== kind || (!anyKey && r.key.toUpperCase() !== key.toUpperCase())) continue;
      if (now - this.lastActivity(r) <= this.d.idleMs()) return r.id;
    }
    return this.begin(kind, key, scope);
  }

  private lastActivity(r: RunRecord): number {
    return r.costs.length ? r.costs[r.costs.length - 1]!.at : r.at;
  }

  /** The run a model call belongs to now: the most recently active one that has not gone idle (of `key` only, when given). */
  active(key?: string): RunRecord | undefined {
    const now = this.now();
    let best: RunRecord | undefined;
    for (const r of this.runs.values()) {
      if (now - this.lastActivity(r) > this.d.idleMs()) continue;
      if (key && r.key.toUpperCase() !== key.toUpperCase()) continue;
      if (!best || this.lastActivity(r) >= this.lastActivity(best)) best = r;
    }
    return best;
  }

  /**
   * One model call's actual cost (from the credit metrics), attributed to the active run. Returns the run id, or undefined when no run is active. Never throws.
   * `key`, the ticket the call was made for: its own live run when it has one (runs side by side are not charged each other's calls).
   */
  cost(step: string, model: string, credits: number, key?: string): string | undefined {
    try {
      const r = (key ? this.active(key) : undefined) ?? this.active();
      if (!r || !(credits >= 0)) return undefined;
      this.emit({ t: 'cost', id: r.id, at: this.now(), step, model, usd: credits * USD_PER_CREDIT });
      return r.id;
    } catch {
      return undefined;
    }
  }

  all(): RunRecord[] {
    return [...this.runs.values()];
  }

  total(r: RunRecord): number {
    return r.costs.reduce((n, c) => n + c.usd, 0);
  }

  /** The runs of a kind that are over (idle) and cost something: what an estimate is made from. once J.O.B.S counts the chats' credits, only
   * the runs that began since (an older run holds J.O.B.S's own calls only, a few cents, and pulled the median far below what a run costs). */
  settled(kind: ActionKind): RunRecord[] {
    const now = this.now();
    return this.all().filter((r) => r.kind === kind && this.total(r) > 0 && now - this.lastActivity(r) > this.d.idleMs() && (this.chatSince === undefined || r.at >= this.chatSince));
  }

  /** When the chats' credits began to be counted. */
  chatCountedSince(): number | undefined {
    return this.chatSince;
  }

  /** What one ticket spent, per step and model, over every run that carried its key (in flight included). */
  spentOn(key: string): TicketSpend {
    const k = key.toUpperCase();
    const byStep = new Map<string, number>();
    const byModel = new Map<string, number>();
    let usd = 0;
    for (const r of this.all()) {
      if (r.key.toUpperCase() !== k) continue;
      for (const c of r.costs) {
        usd += c.usd;
        byStep.set(c.step, (byStep.get(c.step) ?? 0) + c.usd);
        byModel.set(c.model, (byModel.get(c.model) ?? 0) + c.usd);
      }
    }
    const list = (m: Map<string, number>): { name: string; usd: number }[] => [...m].map(([name, v]) => ({ name, usd: round2(v) })).sort((a, b) => b.usd - a.usd);
    return { key: k, usd: round2(usd), steps: list(byStep), models: list(byModel) };
  }
}

export interface TicketSpend {
  key: string;
  usd: number;
  steps: { name: string; usd: number }[];
  models: { name: string; usd: number }[];
}

/** What a ticket spent on J.O.B.S's own model calls, without its runs' chat turns. */
export function jobsOwnUsd(s: TicketSpend | undefined): number {
  if (!s) return 0;
  return Math.max(0, s.usd - (s.steps.find((x) => x.name === CHAT_STEP)?.usd ?? 0));
}

// ---- the estimate -------------------------------------------------------------------------------------------------------------------

export function median(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export type Estimate = { ok: true; usd: number; n: number; narrowed: boolean; scope: string; perTicket?: true; spent?: number } | { ok: false; n: number; scopeN: number; perTicket?: true };

/**
 * What delivering a ticket costs, from the tickets J.O.B.S delivered (their spend
 * at the pull request, every run of the ticket together: a resume, a rewind and a stop are each a run of their own, so one run is a fragment of the
 * work). Only deliveries whose spend includes the chats' credits count. Undefined while there are fewer than MIN_RUNS.
 */
export function deliveredTicketCosts(records: readonly DeliveryRecord[]): number[] {
  const first = new Map<string, DeliveryRecord>();
  for (const r of [...records].sort((a, b) => a.at - b.at)) {
    if (!r.steps.some((s) => s.name === CHAT_STEP)) continue;
    const k = r.key.toUpperCase();
    const had = first.get(k);
    if (!had || (had.step === 'closed' && r.step === 'pr')) first.set(k, r);
  }
  return [...first.values()].map((r) => r.usd).filter((u) => u > 0);
}

/** The median of the past settled runs of `kind`, narrowed to `scope` once at least MIN_RUNS exist there. Under MIN_RUNS of the kind: no estimate.
 * A Start is estimated per ticket (`delivered`, deliveredTicketCosts), less what the ticket already spent (`spent`). */
export function estimateFor(ledger: RunLedger, kind: ActionKind, scope: string, delivered?: readonly number[], spent = 0): Estimate {
  if (kind === 'start' && delivered) {
    if (delivered.length < MIN_RUNS) return { ok: false, n: delivered.length, scopeN: 0, perTicket: true };
    const whole = round2(median(delivered));
    return { ok: true, usd: round2(Math.max(0, whole - spent)), n: delivered.length, narrowed: false, scope: '', perTicket: true, ...(spent > 0 ? { spent: round2(spent) } : {}) };
  }
  const all = ledger.settled(kind);
  const there = scope ? all.filter((r) => r.scope.toLowerCase() === scope.toLowerCase()) : [];
  if (there.length >= MIN_RUNS) return { ok: true, usd: round2(median(there.map((r) => ledger.total(r)))), n: there.length, narrowed: true, scope };
  if (all.length >= MIN_RUNS) return { ok: true, usd: round2(median(all.map((r) => ledger.total(r)))), n: all.length, narrowed: false, scope: '' };
  return { ok: false, n: all.length, scopeN: there.length };
}

/**
 */
export interface Calibration {
  portalUsd: number;
  loggedUsd: number;
}

/** Under this much logged in the period, the comparison says nothing yet: it is not shown. */
export const MIN_CALIBRATION_USD = 1;

export function calibrationOf(portalUsedUsd: number, loggedUsd: number): Calibration | undefined {
  if (!(portalUsedUsd > 0) || !(loggedUsd >= MIN_CALIBRATION_USD)) return undefined;
  return { portalUsd: round2(portalUsedUsd), loggedUsd: round2(loggedUsd) };
}

export type Tone = 'green' | 'yellow' | 'red' | 'grey';

/** The share of what is left: green under 40%, yellow 40 to 50% (both edges included), red over 50%. Nothing left is red. */
export function estimateTone(share: number): Exclude<Tone, 'grey'> {
  if (!(share <= 0.5)) return 'red';
  return share >= 0.4 ? 'yellow' : 'green';
}

export const usd = (n: number): string => `$${n.toFixed(2)}`;

export interface EstimateView {
  /** The words on the action's note line. */
  text: string;
  tone: Tone;
  /** Why this number: the hover on the line (code, no model call). */
  title: string;
  /** The raw figures, for the Planner's context. */
  estimateUsd?: number;
  remainingUsd?: number;
  sharePct?: number;
}

/** The note line for one action: "Estimate $x · y% of the $z left" coloured by the share, or "No estimate yet: n of 5 past <kind> recorded" (muted). */
export function estimateView(e: Estimate, kind: ActionKind, remaining: number | undefined, cal?: Calibration): EstimateView {
  const word = e.perTicket ? 'delivered tickets' : KIND_WORD[kind];
  if (!e.ok) return { text: `No estimate yet: ${e.n} of ${MIN_RUNS} ${e.perTicket ? word : `past ${word}`} recorded`, tone: 'grey', title: `Needs ${MIN_RUNS} recorded ${word} with their chats counted; never a guess (code, no model call)` };
  const median = e.perTicket ? `Median cost of the last ${e.n} delivered tickets, every run and chat to the pull request${e.spent ? `, less the ${usd(e.spent)} this ticket already spent` : ''}` : `Median of the last ${e.n} ${KIND_WORD[kind]}${e.narrowed ? ` in ${e.scope}` : ''}`;
  const lead = `Estimate ${usd(e.usd)}${e.spent ? ` more (${usd(e.spent)} spent)` : ''}`;
  const title = cal
    ? `${median} (J.O.B.S's own logged calls plus the runs' chat turns, code, no model call). Both figures, nothing scaled: the developer portal's real spend this period ${usd(cal.portalUsd)}; J.O.B.S's own logged estimate this period ${usd(cal.loggedUsd)} (its own calls only: chats outside its runs, and any other Copilot use on this budget, are not in it).`
    : `${median}: J.O.B.S's own model calls plus the runs' chat turns (as VS Code counts them); no portal read to compare with yet (code, no model call)`;
  if (remaining === undefined) return { text: lead, tone: 'grey', title, estimateUsd: e.usd };
  const share = remaining > 0 ? e.usd / remaining : Infinity;
  const tone = estimateTone(share);
  const pct = share * 100;
  const whole = Math.round(pct);
  // A whole number that would sit on the other side of an edge from the real share (39.7% shown as 40%) is shown with its decimal.
  const shown = Number.isFinite(pct) && estimateTone(whole / 100) !== tone ? pct.toFixed(1) : String(whole);
  const text = remaining > 0 ? `${lead} · ${shown}% of the ${usd(remaining)} left` : `${lead} · nothing left of the budget`;
  return { text, tone, title, estimateUsd: e.usd, remainingUsd: remaining, ...(Number.isFinite(pct) ? { sharePct: round2(pct) } : {}) };
}

/** The one Activity line at delivery: "Spent $5.80: Research $0.90 · Planning $1.40 · ...". Local only: never written to a ticket system. */
export function spendLine(s: TicketSpend): string {
  const steps = s.steps.map((x) => `${x.name.charAt(0).toUpperCase()}${x.name.slice(1)} ${usd(x.usd)}`).join(' · ');
  return `Spent ${usd(s.usd)}${steps ? `: ${steps}` : ''}`;
}

// ---- the delivery record -------------------------------------------------------------------------------------------------------------

/** What one ticket had spent when it was delivered (Move to PR / Closed through J.O.B.S): kept locally, with the one Activity line. */
export interface DeliveryRecord {
  key: string;
  /** 'pr' (Move to In Review) or 'closed' (Done/Closed). */
  at: number;
  step: 'pr' | 'closed';
  usd: number;
  steps: { name: string; usd: number }[];
  models: { name: string; usd: number }[];
  /** The Activity line, "Spent $5.80: Research $0.90 · ...". */
  line: string;
}

export interface DeliveryStore {
  load(): DeliveryRecord[];
  append(r: DeliveryRecord): void;
}

export const DELIVERY_FILE = 'delivery.jsonl';

export function memoryDeliveryStore(): DeliveryStore & { rows: DeliveryRecord[] } {
  const rows: DeliveryRecord[] = [];
  return { rows, load: () => [...rows], append: (r) => void rows.push(r) };
}

export function fileDeliveryStore(dir: string): DeliveryStore {
  const file = path.join(dir, DELIVERY_FILE);
  return {
    load() {
      try {
        return fs
          .readFileSync(file, 'utf8')
          .split(/\r?\n/)
          .filter(Boolean)
          .flatMap((l) => {
            try {
              const r = JSON.parse(l) as DeliveryRecord;
              return typeof r?.key === 'string' && typeof r.line === 'string' ? [r] : [];
            } catch {
              return [];
            }
          });
      } catch {
        return [];
      }
    },
    append(r) {
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(file, `${JSON.stringify(r)}\n`, 'utf8');
      } catch {
        // the record is local bookkeeping: a full disk loses a line, never a delivery
      }
    },
  };
}
