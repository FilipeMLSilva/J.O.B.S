// What a focused item has cost so far, in AI credits.
//
//   - Its chats: VS Code's agent host keeps every chat session in `<userData>/agentSessionData/<sessionId>/session.db`; each turn's
//     `turn_usage.usage` carries `_meta.copilotUsage` with `totalNanoAiu` (that turn) and `sessionTotalNanoAiu` (the session so far). VS Code's
//     own usage view reads the same numbers as credits = nanoAiu / 1e9 (VS Code 1.148). The latest session total wins; a session without
//     one falls back to the sum of its turns. Read only, read-only, never written.
//   - J.O.B.S's own model calls on the ticket (research, review, double-check, ...): the run ledger's sum (estimated, 1 credit = $0.01).
//   - An item's chats: its own chat, its handoff chat and every chat J.O.B.S opened for its ticket (`Dev - KEY`, `PO - KEY`, `Review - KEY`,
//     ...), as the chat switcher recorded them.
// Nothing here is sent anywhere: the number is shown on the person's own screen only. vscode-free; the database read is a small port.

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ChatRecord } from '../chats/switch.js';

export const NANO_AIU_PER_CREDIT = 1e9;
export const CREDITS_PER_USD = 100;

export interface ItemCredits {
  /** Chats plus J.O.B.S's own calls. */
  credits: number;
  /** What the item's chats spent (VS Code's numbers). */
  chat: number;
  /** J.O.B.S's own model calls on the ticket (estimated). */
  jobs: number;
  /** How many chats were counted. */
  chats: number;
}

/** The credits of one session from its `turn_usage.usage` JSON rows. Undefined when no row carries a usage number. */
export function sessionCreditsOf(rows: readonly string[]): number | undefined {
  let latest: number | undefined;
  let sum = 0;
  let any = false;
  for (const raw of rows) {
    let u: unknown;
    try {
      u = JSON.parse(raw);
    } catch {
      continue;
    }
    const meta = u && typeof u === 'object' ? (u as { _meta?: unknown })._meta : undefined;
    const cu = meta && typeof meta === 'object' ? (meta as { copilotUsage?: unknown }).copilotUsage : undefined;
    if (!cu || typeof cu !== 'object') continue;
    const { totalNanoAiu: turn, sessionTotalNanoAiu: total } = cu as { totalNanoAiu?: unknown; sessionTotalNanoAiu?: unknown };
    if (typeof turn === 'number' && Number.isFinite(turn) && turn >= 0) {
      sum += turn;
      any = true;
    }
    // The session total only grows; the largest is the latest (rows can come back in any order).
    if (typeof total === 'number' && Number.isFinite(total) && total >= 0) {
      latest = Math.max(latest ?? 0, total);
      any = true;
    }
  }
  if (!any) return undefined;
  return Math.max(latest ?? 0, sum) / NANO_AIU_PER_CREDIT;
}

/** The session id of an agent-host chat resource (`agent-host-copilotcli:/<id>`, `agent-host-claude:/<id>`); undefined for any other chat. */
export function sessionIdOf(uri: string): string | undefined {
  const m = /^agent-host-[a-z0-9-]+:\/+([A-Za-z0-9-]{8,})\/?$/.exec(uri.trim());
  return m?.[1];
}

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The chat records of an item: the titles it names (its own chat, its handoff's) and every chat J.O.B.S opened for one of its keys
 * (`<Opener> - KEY`, also `<Opener> - KEY - <more>`). One per session.
 */
export function itemChats(records: readonly ChatRecord[], titles: readonly (string | undefined)[], keys: readonly (string | undefined)[]): ChatRecord[] {
  const named = new Set(titles.filter((t): t is string => !!t?.trim()).map((t) => t.trim()));
  const ks = [...new Set(keys.filter((k): k is string => !!k?.trim()).map((k) => k.trim()))];
  const byKey = ks.length ? new RegExp(`^(Review|Dev|PO|Check|Docs|ITSM|Refine) - (${ks.map(escRe).join('|')})( - .*)?$`, 'i') : undefined;
  const seen = new Set<string>();
  return records.filter((r) => {
    if (!(named.has(r.title) || byKey?.test(r.title)) || seen.has(r.uri)) return false;
    seen.add(r.uri);
    return true;
  });
}

/** The item's credits; undefined when nothing is known (no chat read and no J.O.B.S call recorded). */
export function itemCreditsOf(chatCredits: readonly (number | undefined)[], jobsUsd: number): ItemCredits | undefined {
  const known = chatCredits.filter((c): c is number => c !== undefined);
  const chat = known.reduce((a, b) => a + b, 0);
  const jobs = Math.max(0, jobsUsd) * CREDITS_PER_USD;
  if (!known.length && jobs <= 0) return undefined;
  return { credits: chat + jobs, chat, jobs, chats: known.length };
}

/** Reads a session database's usage rows. Undefined when it cannot (no file, no `node:sqlite`, another layout). */
export type UsageRowsReader = (dbPath: string) => string[] | undefined;

export const readUsageRows: UsageRowsReader = (dbPath) => {
  try {
    const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    const mod = get?.('node:sqlite') as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => { prepare(sql: string): { all(): unknown[] }; close(): void } } | undefined;
    if (!mod) return undefined;
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    try {
      return db
        .prepare('select usage from turn_usage')
        .all()
        .flatMap((r) => {
          const v = (r as { usage?: unknown }).usage;
          return typeof v === 'string' ? [v] : v instanceof Uint8Array ? [Buffer.from(v).toString('utf8')] : [];
        });
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
};

/** One turn of a session database, whole: the token report reads the tokens and models from `usage`. */
export interface TurnUsageRow {
  turnId: string;
  /** The `turn_usage.usage` JSON, as stored. */
  usage: string;
  /** The earliest `reasoning_timing.started_at` of the turn; absent when the database has none (the other tables carry no time). */
  startedAt?: number;
}

/** Reads a session's turns in the order they were made. Undefined when it cannot. */
export type TurnRowsReader = (dbPath: string) => TurnUsageRow[] | undefined;

export const readTurnRows: TurnRowsReader = (dbPath) => {
  try {
    const get = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    const mod = get?.('node:sqlite') as { DatabaseSync: new (p: string, o: { readOnly: boolean }) => { prepare(sql: string): { all(): unknown[] }; close(): void } } | undefined;
    if (!mod) return undefined;
    const db = new mod.DatabaseSync(dbPath, { readOnly: true });
    try {
      const all = (sql: string): Record<string, unknown>[] | undefined => {
        try {
          return db.prepare(sql).all() as Record<string, unknown>[];
        } catch {
          return undefined; // an older layout without the table
        }
      };
      const rows = all('select u.turn_id as turn_id, u.usage as usage from turn_usage u left join turns t on t.id = u.turn_id order by t.rowid, u.rowid') ?? all('select turn_id, usage from turn_usage order by rowid');
      if (!rows) return undefined;
      const started = new Map<string, number>();
      for (const r of all('select turn_id, started_at from reasoning_timing') ?? []) {
        const raw = String(r.started_at ?? '');
        const at = /^\d+$/.test(raw) ? Number(raw) : Date.parse(raw);
        const id = String(r.turn_id);
        if (Number.isFinite(at) && at > 0 && at < (started.get(id) ?? Infinity)) started.set(id, at);
      }
      return rows.flatMap((r) => {
        const v = r.usage;
        const usage = typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : undefined;
        if (usage === undefined) return [];
        const at = started.get(String(r.turn_id));
        return [{ turnId: String(r.turn_id), usage, ...(at !== undefined ? { startedAt: at } : {}) }];
      });
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
};

/** `<userData>/agentSessionData` from the extension's global storage (`<userData>/User/globalStorage/<extension id>`). */
export function sessionDataDirOf(globalStoragePath: string): string {
  return path.resolve(globalStoragePath, '..', '..', '..', 'agentSessionData');
}

/**
 * The credits of chat sessions, re-read only when the session's files changed (the focused item redraws often). A session that cannot be
 * read is unknown, never zero.
 */
export class ChatCreditsReader {
  private readonly cache = new Map<string, { stamp: string; credits: number | undefined }>();

  constructor(
    private readonly dir: string,
    private readonly read: UsageRowsReader = readUsageRows,
    private readonly stat: (p: string) => { mtimeMs: number; size: number } | undefined = (p) => {
      try {
        const s = fs.statSync(p);
        return { mtimeMs: s.mtimeMs, size: s.size };
      } catch {
        return undefined;
      }
    },
  ) {}

  /** What the session spent; undefined when it has no database, no usage yet, or cannot be read. */
  creditsOf(uri: string): number | undefined {
    const s = this.state(uri);
    return s.kind === 'ok' ? s.credits : undefined;
  }

  /**
   * For the run ledger's samples: a session with no database or no usage yet has spent 0; undefined only when it exists and cannot be
   * read now (a failed read must never look like a chat that shrank, or its whole past would be charged again on the next read).
   */
  countedCreditsOf(uri: string): number | undefined {
    const s = this.state(uri);
    return s.kind === 'none' ? 0 : s.kind === 'ok' ? s.credits ?? 0 : undefined;
  }

  private state(uri: string): { kind: 'none' } | { kind: 'failed' } | { kind: 'ok'; credits: number | undefined } {
    const id = sessionIdOf(uri);
    if (!id) return { kind: 'none' };
    const db = path.join(this.dir, id, 'session.db');
    const main = this.stat(db);
    if (!main) return { kind: 'none' };
    const wal = this.stat(`${db}-wal`);
    const stamp = `${main.mtimeMs}:${main.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`;
    const hit = this.cache.get(id);
    if (hit && hit.stamp === stamp) return { kind: 'ok', credits: hit.credits };
    const rows = this.read(db);
    // A failed read is not kept: the next one tries again.
    if (!rows) return { kind: 'failed' };
    const credits = sessionCreditsOf(rows);
    this.cache.set(id, { stamp, credits });
    return { kind: 'ok', credits };
  }
}

/** What every agent-host chat J.O.B.S opened for a ticket key has spent (0 with none); undefined when one of them cannot be read now. */
export function ticketChatCredits(records: readonly ChatRecord[], key: string, reader: Pick<ChatCreditsReader, 'countedCreditsOf'>): number | undefined {
  let sum = 0;
  for (const c of itemChats(records, [], [key])) {
    if (!sessionIdOf(c.uri)) continue;
    const n = reader.countedCreditsOf(c.uri);
    if (n === undefined) return undefined;
    sum += n;
  }
  return sum;
}

/** "1,234 credits" (whole credits from 10 up, one decimal under). */
export function creditsText(credits: number): string {
  const n = credits >= 10 ? Math.round(credits) : Math.round(credits * 10) / 10;
  return `${n.toLocaleString('en-US')} credit${n === 1 ? '' : 's'}`;
}

/** Green under $5, yellow from $5, red from $25 spent on one item. */
export const CREDITS_YELLOW = 500;
export const CREDITS_RED = 2500;

export function creditsTone(credits: number): 'green' | 'yellow' | 'red' {
  return credits >= CREDITS_RED ? 'red' : credits >= CREDITS_YELLOW ? 'yellow' : 'green';
}

/** "$12.34". */
export function creditsUsd(credits: number): string {
  return `$${(credits / CREDITS_PER_USD).toFixed(2)}`;
}
