// Where the tokens went: J.O.B.S's own model calls (`credits.jsonl`), the chats' turns (VS Code's session databases) and the turns J.O.B.S started
// (`turns.jsonl`) as ONE list of calls, with sums by ticket, step, model, trigger and day. A figure nobody recorded stays absent: it is never 0, and every
// sum says how many calls it is missing. Read only, free of `vscode`, and nothing here leaves the person's screen.
//
// A chat turn's row (VS Code's agent host): the top-level `inputTokens`/`outputTokens`/`model` are the LAST model call of the turn only;
// `_meta.turnTokenTotals` is the whole turn per model (sub-agents included) and `_meta.directTurnTokenTotals` the same without them.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { readTurnRows, sessionIdOf, NANO_AIU_PER_CREDIT, type TurnRowsReader, type TurnUsageRow } from './chatCredits.js';
import { creditsFor, resolveRates, CREDITS_FILE, type CreditRow, type UserRates } from './credits.js';
import { readTurns, type TurnLine } from './turnLog.js';

export interface TokenCall {
  at: number;
  source: 'jobs' | 'chat';
  ticket?: string;
  /** J.O.B.S's call: its role. A chat turn: the job that started it, else the chat's kind (`dev`, `review`...). */
  step: string;
  /** What asked for it: `jobs` (J.O.B.S's own call), the job's kind, `chat`, or `typed` (no J.O.B.S turn matches it). */
  trigger: string;
  model: string;
  /** The model J.O.B.S asked this turn for, when a logged turn matches it. */
  requested?: string;
  /** Set only when the turn's own model (not a sub-agent's) is another than the requested one. */
  mismatch?: string;
  tokensIn?: number;
  cached?: number;
  tokensOut?: number;
  credits?: number;
  /** True when a figure is J.O.B.S's count, a rate-table price, a split of a turn's credits, or only the last call of a turn. */
  estimated: boolean;
  /** Only the last model call of the turn is known. */
  partial?: boolean;
  /** `at` is the session file's last change: the turn carries no time of its own. */
  atApprox?: boolean;
  /** One id per chat turn (a turn that used two models has two calls). */
  turn?: string;
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
const known = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** `claude-opus-5.5`, `Claude Opus 5.5` and `copilot/claude-opus-5-5` are one model. */
function modelName(m: string): string {
  return m.toLowerCase().replace(/^.*\//, '').replace(/[^a-z0-9]/g, '');
}

/** Whether the model used is the one asked for; a dated build of it counts, `auto` (Copilot chooses) matches anything. */
export function sameModel(requested: string, used: string): boolean {
  const a = modelName(requested);
  const b = modelName(used);
  if (a === 'auto' || a === b) return true;
  return b.startsWith(a) && /^\d{6,}$/.test(b.slice(a.length));
}

const TITLE_RE = /^(Review|Dev|PO|Check|Docs|ITSM|Refine) - ([A-Za-z][A-Za-z0-9_]*-?\d+)( - .*)?$/i;

export function titleParts(title: string | undefined): { kind?: string; ticket?: string } {
  const m = TITLE_RE.exec((title ?? '').trim());
  return m ? { kind: m[1]!.toLowerCase(), ticket: m[2]!.toUpperCase() } : {};
}

interface Usage {
  /** One entry per model of the turn. */
  parts: { model?: string; tokensIn?: number; cached?: number; tokensOut?: number }[];
  /** The turn's own models (sub-agents left out). */
  own: string[];
  credits?: number;
  partial: boolean;
}

/** A turn's usage JSON, every field optional; undefined when it is not JSON. */
export function parseUsage(raw: string): Usage | undefined {
  let u: Record<string, unknown> | undefined;
  try {
    u = obj(JSON.parse(raw));
  } catch {
    return undefined;
  }
  if (!u) return undefined;
  const meta = obj(u._meta);
  const list = (v: unknown): Usage['parts'] =>
    (Array.isArray(v) ? v : []).flatMap((e) => {
      const o = obj(e);
      return o ? [known(inclusive({ model: str(o.model), tokensIn: num(o.inputTokens), cached: num(o.cachedTokens), tokensOut: num(o.outputTokens) }))] : [];
    });
  const totals = list(meta?.turnTokenTotals);
  const last = known(inclusive({ model: str(u.model), tokensIn: num(u.inputTokens), cached: num(u.cacheReadTokens), tokensOut: num(u.outputTokens) }));
  const parts = totals.length ? totals : [last];
  const direct = list(meta?.directTurnTokenTotals).flatMap((p) => (p.model ? [p.model] : []));
  const nano = num(obj(meta?.copilotUsage)?.totalNanoAiu);
  return known({ parts, own: direct.length ? direct : last.model ? [last.model] : [], credits: nano === undefined ? undefined : nano / NANO_AIU_PER_CREDIT, partial: !totals.length });
}

/** Cached tokens are part of the input; a provider that reports them apart (more cached than input) is added up. */
function inclusive<T extends { tokensIn?: number; cached?: number }>(p: T): T {
  return p.cached !== undefined && p.tokensIn !== undefined && p.cached > p.tokensIn ? { ...p, tokensIn: p.tokensIn + p.cached } : p;
}

export interface SessionTurns {
  id: string;
  /** The database's last change, for turns with no time of their own. */
  changedAt: number;
  rows: readonly TurnUsageRow[];
  title?: string;
}

/** A logged turn is written when the turn is sent; its row's first timing comes after, and a queued one much later. */
const BEFORE_MS = 5_000;
const AFTER_MS = 30 * 60_000;

/** Which logged turn (if any) started each row. By time where the rows have one; else in order, when the counts agree. */
export function matchTurns(rows: readonly TurnUsageRow[], lines: readonly TurnLine[]): (TurnLine | undefined)[] {
  const out: (TurnLine | undefined)[] = rows.map(() => undefined);
  const sorted = [...lines].sort((a, b) => a.at - b.at);
  if (rows.some((r) => r.startedAt !== undefined)) {
    for (const line of sorted) {
      let best = -1;
      rows.forEach((r, i) => {
        if (out[i] || r.startedAt === undefined || r.startedAt < line.at - BEFORE_MS || r.startedAt > line.at + AFTER_MS) return;
        if (best < 0 || r.startedAt < rows[best]!.startedAt!) best = i;
      });
      if (best >= 0) out[best] = line;
    }
    return out;
  }
  if (sorted.length === rows.length) return [...sorted];
  return out;
}

/** The calls of one session's turns. */
export function chatCalls(s: SessionTurns, lines: readonly TurnLine[], user?: UserRates): TokenCall[] {
  const mine = lines.filter((l) => l.session === s.id);
  const matched = matchTurns(s.rows, mine);
  const timed = s.rows.some((r) => r.startedAt !== undefined);
  const title = str(mine[0]?.title) ?? str(s.title);
  const { kind, ticket } = titleParts(title);
  // With no time on any row and counts that disagree, one model asked for the whole chat still says what each turn was asked to run on.
  const asked = new Set(mine.map((l) => l.requested));
  const chatAsked = !timed && asked.size === 1 && matched.every((m) => !m) ? [...asked][0] : undefined;
  let before: number | undefined;
  return s.rows.flatMap((row, i): TokenCall[] => {
    const u = parseUsage(row.usage);
    if (!u) return [];
    const line = matched[i];
    const time = row.startedAt ?? line?.at;
    const at = time ?? before ?? s.changedAt;
    before = time ?? before;
    const requested = line?.requested ?? chatAsked;
    const other = requested ? u.own.find((m) => !sameModel(requested, m)) : undefined;
    const trigger = line?.trigger ?? (timed || !mine.length ? 'typed' : 'chat');
    const step = line && line.trigger !== 'chat' ? line.trigger : (kind ?? 'chat');
    const prices = u.parts.map((p) => (p.tokensIn !== undefined && p.tokensOut !== undefined && p.model ? creditsFor(resolveRates(p.model, user), { inputTokens: p.tokensIn, cachedInputTokens: p.cached ?? 0, outputTokens: p.tokensOut }) : undefined));
    const total = prices.every((c) => c !== undefined) ? prices.reduce<number>((a, b) => a + b!, 0) : undefined;
    return u.parts.map((p, n): TokenCall => {
      // VS Code gives credits per turn: a turn of several models splits them by each one's price; without prices they stay on the first.
      let credits = prices[n];
      let estimated = u.partial || u.credits === undefined;
      if (u.credits !== undefined) {
        if (u.parts.length === 1) credits = u.credits;
        else {
          credits = total ? (u.credits * prices[n]!) / total : n === 0 ? u.credits : undefined;
          estimated = true;
        }
      }
      return known({
        at,
        source: 'chat' as const,
        ticket,
        step,
        trigger,
        model: p.model ?? 'unknown',
        requested,
        mismatch: n === 0 ? other : undefined,
        tokensIn: p.tokensIn,
        cached: p.cached,
        tokensOut: p.tokensOut,
        credits,
        estimated,
        partial: u.partial || undefined,
        atApprox: time === undefined || undefined,
        turn: `${s.id}/${row.turnId}`,
      });
    });
  });
}

/** J.O.B.S's own calls. Its rows write 0 cached because Copilot reports none, so 0 is unknown, not "nothing was cached". */
export function jobsCalls(rows: readonly CreditRow[]): TokenCall[] {
  return rows.map((r) =>
    known({
      at: r.at,
      source: 'jobs' as const,
      ticket: str(r.key)?.toUpperCase(),
      step: str(r.role) ?? 'unknown',
      trigger: 'jobs',
      model: str(r.model) ?? 'unknown',
      tokensIn: num(r.inputTokens),
      cached: num(r.cachedInputTokens) || undefined,
      tokensOut: num(r.outputTokens),
      credits: num(r.credits),
      estimated: true,
    }),
  );
}

export function readCreditRows(dir: string): CreditRow[] {
  let text: string;
  try {
    text = fs.readFileSync(path.join(dir, CREDITS_FILE), 'utf8');
  } catch {
    return [];
  }
  return text.split(/\r?\n/).flatMap((l) => {
    if (!l) return [];
    try {
      const r = JSON.parse(l) as CreditRow;
      return r && typeof r.at === 'number' ? [r] : [];
    } catch {
      return [];
    }
  });
}

export interface MeterDeps {
  /** The extension's global storage (`credits.jsonl`, `turns.jsonl`). */
  storageDir: string;
  /** VS Code's `agentSessionData`. */
  sessionDir: string;
  read?: TurnRowsReader;
  /** A chat's title when J.O.B.S logged no turn in it (the chat switcher's records), by session id. */
  titles?: ReadonlyMap<string, string>;
  userRates?: UserRates;
  /** Between slices, so the editor stays usable. */
  pause?: () => Promise<void>;
}

/** Sessions read between two pauses. */
export const SLICE = 10;

/** What one collection found: the calls since `since`, and how many sessions could not be read. */
export interface Collected {
  calls: TokenCall[];
  sessions: number;
  unread: number;
}

/**
 * Reads the three sources. Sessions go newest first, a slice at a time, and one whose files did not change since the last read comes from the cache (keep
 * one meter per window). A session last changed before `since` has no turn in the period and is not opened.
 */
export class TokenMeter {
  private readonly cache = new Map<string, { stamp: string; rows: TurnUsageRow[] }>();

  constructor(private readonly deps: MeterDeps) {}

  async collect(since: number): Promise<Collected> {
    const { sessionDir, storageDir } = this.deps;
    const read = this.deps.read ?? readTurnRows;
    const pause = this.deps.pause ?? (() => new Promise<void>((r) => setImmediate(r)));
    let ids: string[];
    try {
      ids = fs.readdirSync(sessionDir).filter((id) => sessionIdOf(`agent-host-x:/${id}`));
    } catch {
      ids = [];
    }
    const stat = (p: string): fs.Stats | undefined => {
      try {
        return fs.statSync(p);
      } catch {
        return undefined;
      }
    };
    const found: { id: string; db: string; stamp: string; changedAt: number }[] = [];
    for (let i = 0; i < ids.length; i++) {
      if (i && i % (SLICE * 10) === 0) await pause();
      const db = path.join(sessionDir, ids[i]!, 'session.db');
      const main = stat(db);
      if (!main) continue;
      const wal = stat(`${db}-wal`);
      const changedAt = Math.max(main.mtimeMs, wal?.mtimeMs ?? 0);
      if (changedAt >= since) found.push({ id: ids[i]!, db, changedAt, stamp: `${main.mtimeMs}:${main.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}` });
    }
    found.sort((a, b) => b.changedAt - a.changedAt);
    const lines = readTurns(storageDir);
    const calls = jobsCalls(readCreditRows(storageDir));
    let unread = 0;
    let opened = 0;
    for (const s of found) {
      let hit = this.cache.get(s.id);
      if (!hit || hit.stamp !== s.stamp) {
        if (opened && opened % SLICE === 0) await pause();
        opened++;
        const rows = read(s.db);
        // A failed read is not kept: the next one tries again.
        if (!rows) {
          unread++;
          continue;
        }
        hit = { stamp: s.stamp, rows };
        this.cache.set(s.id, hit);
      }
      const title = this.deps.titles?.get(s.id);
      for (const c of chatCalls({ id: s.id, changedAt: s.changedAt, rows: hit.rows, ...(title ? { title } : {}) }, lines, this.deps.userRates)) calls.push(c);
    }
    return { calls: calls.filter((c) => c.at >= since).sort((a, b) => a.at - b.at), sessions: found.length, unread };
  }
}

/** A sum over calls. A figure is absent when no call had it; `unknown*` says how many calls are missing from it. */
export interface Sum {
  calls: number;
  tokensIn?: number;
  cached?: number;
  tokensOut?: number;
  credits?: number;
  /** Calls missing input or output tokens. */
  unknownTokens: number;
  unknownCredits: number;
}

export function sumOf(calls: readonly TokenCall[]): Sum {
  const add = (k: 'tokensIn' | 'cached' | 'tokensOut' | 'credits'): number | undefined => {
    let t: number | undefined;
    for (const c of calls) if (c[k] !== undefined) t = (t ?? 0) + c[k]!;
    return t;
  };
  return known({
    calls: calls.length,
    tokensIn: add('tokensIn'),
    cached: add('cached'),
    tokensOut: add('tokensOut'),
    credits: add('credits'),
    unknownTokens: calls.filter((c) => c.tokensIn === undefined || c.tokensOut === undefined).length,
    unknownCredits: calls.filter((c) => c.credits === undefined).length,
  });
}

/** Input plus output (cached tokens are part of the input); undefined when neither is known. */
export function totalTokens(s: { tokensIn?: number; tokensOut?: number }): number | undefined {
  return s.tokensIn === undefined && s.tokensOut === undefined ? undefined : (s.tokensIn ?? 0) + (s.tokensOut ?? 0);
}

/** The calls grouped by a key, each with its sum, the dearest first (credits, then tokens). */
export function sumBy(calls: readonly TokenCall[], key: (c: TokenCall) => string | undefined): { key: string; sum: Sum; calls: TokenCall[] }[] {
  const groups = new Map<string, TokenCall[]>();
  for (const c of calls) {
    const k = key(c);
    if (k === undefined) continue;
    const g = groups.get(k);
    if (g) g.push(c);
    else groups.set(k, [c]);
  }
  return [...groups]
    .map(([k, g]) => ({ key: k, sum: sumOf(g), calls: g }))
    .sort((a, b) => (b.sum.credits ?? 0) - (a.sum.credits ?? 0) || (totalTokens(b.sum) ?? 0) - (totalTokens(a.sum) ?? 0));
}

/** The person's local day. */
export function dayOf(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function familyOf(model: string): string {
  const m = model.toLowerCase();
  if (m === 'unknown') return 'unknown';
  return ['opus', 'sonnet', 'haiku', 'grok', 'gpt', 'gemini'].find((f) => m.includes(f)) ?? 'other';
}
