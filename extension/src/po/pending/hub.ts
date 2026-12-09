// PO mode, chat first. The chat proposes; the focus panel shows what is being talked about (a ticket, or a SET of tickets) and every Jira write the
// chat asked for, STAGED in "Pending changes". Nothing reaches Jira until the person presses Apply in the panel: that click is their yes for exactly the
// staged texts, and the writes then go out one at a time through a throttled queue (a pause between writes, Jira's Retry-After honoured on a 429, the
// rest of the batch slowed down) with ONE refresh at the end. `vscode`-free: every effect is a port.

import { consentFor } from '../actions/registry.js';
import type { PoCall, PoLifecycleConfig, PoParams, PoResult } from '../actions/types.js';

export interface StagedChange {
  id: string;
  action: string;
  params: PoParams;
  /** The registry's confirmation text: what the person says yes to with Apply. */
  text: string;
  key?: string;
  by: 'chat' | 'panel';
  at: number;
}

export interface SetRow {
  key: string;
  title: string;
  status: string;
  type?: string;
  labels: string[];
  /** The PO lifecycle stage the labels (or the status) put it in. */
  stage: string;
}

export interface FocusSet {
  title: string;
  jql: string;
  total: number;
  rows: SetRow[];
  /** More matched than were read (the cap). */
  truncated: boolean;
  at: number;
}

export interface ApplyProgress {
  total: number;
  done: number;
  failed: number;
  /** One line: what it is doing now (sending, waiting for Jira). */
  line: string;
}

interface Registry {
  get(id: string): { kind: string } | undefined;
  confirmationFor(id: string, raw: unknown): { ok: true; text: string; params: PoParams } | { ok: false; message: string };
  invoke(id: string, raw: unknown, call: PoCall): Promise<PoResult>;
}

interface Memento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): unknown;
}

export interface PendingHubDeps {
  registry: () => Registry | undefined;
  /** Jira's search, read-only (fields summary, status, labels, issuetype). */
  search?: (q: { jql: string; startAt: number; maxResults: number }) => Promise<{ total: number; issues: unknown[] }>;
  projects: () => string[];
  lifecycle: () => PoLifecycleConfig;
  memento?: Memento;
  now: () => number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * The window's Jira pacer (jira/pacer.ts): every staged write waits its turn there, one every
   * `jira.massActionGapSeconds`, shared with Dev's mass actions, and the tickets read Queued meanwhile. Absent: the short gap of before.
   */
  pace?: { run<T>(key: string, fn: () => Promise<T>): Promise<T>; mark(keys: readonly string[]): void; unmark(key: string): void };
  trace?: (line: string) => void;
  /** After an Apply: read the tracker and the open Board once. */
  refreshed?: () => void | Promise<void>;
}

export const PENDING_KEY = 'jobs.po.pendingChanges.v1';
/** The most tickets a set shows (Jira is read 100 at a time, with a pause between pages). */
export const SET_MAX = 500;
/** The pause between two writes of an Apply; doubled (up to the max) each time Jira pushes back. */
export const APPLY_GAP_MS = 400;
export const APPLY_GAP_MAX_MS = 5000;
export const APPLY_RETRIES = 6;
const RATE_LIMITED = /\bHTTP 429\b|too many requests|rate.?limit/i;
const retryAfterMs = (message: string): number | undefined => {
  const m = /retry after (\d+) s/i.exec(message);
  return m ? Number(m[1]) * 1000 : undefined;
};

import { SET_ACTION_STAGE, type SetAction } from './setActions.js';
export { SET_ACTIONS, SET_ACTION_STAGE, type SetAction } from './setActions.js';

type Json = Record<string, unknown>;
const obj = (v: unknown): Json => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The PO lifecycle stage of a ticket from its labels (labels mode) or its status (statuses mode). */
export function stageOf(labels: readonly string[], status: string, c: PoLifecycleConfig): string {
  if (c.mode === 'statuses') return status || 'Unknown';
  const has = (l: string): boolean => !!l && labels.some((x) => x.toLowerCase() === l.toLowerCase());
  // Refine by Devs, Ready (the board's Ready column or the mark), Refined; PO check only where its label is set
  if (has(c.refineByDevs)) return 'Refine by Devs';
  if (has(c.backlogReady) || (c.readyStatuses ?? []).includes(status.trim().toLowerCase())) return 'Ready';
  if (has(c.poCheck)) return 'PO check';
  return 'Refined';
}

/** The person's JQL kept inside the configured PO projects: `project in (...) AND (<jql>)`, its ORDER BY kept at the end. */
export function scopedJql(jql: string, projects: readonly string[]): string | undefined {
  const keys = projects.map((p) => p.trim().toUpperCase()).filter((p) => /^[A-Z][A-Z0-9_]{1,19}$/.test(p));
  if (keys.length === 0) return undefined;
  const m = /\s*\bORDER\s+BY\s+(.+)$/i.exec(jql);
  const where = (m ? jql.slice(0, m.index) : jql).trim();
  const order = m ? m[1]!.trim() : 'updated DESC';
  return `project in (${keys.join(', ')})${where ? ` AND (${where})` : ''} ORDER BY ${order}`;
}

export class PendingHub {
  private items: StagedChange[];
  private seq = 0;
  private listeners = new Set<() => void>();
  private current: FocusSet | undefined;
  private applying: ApplyProgress | undefined;
  private lastSaid: string | undefined;

  constructor(private readonly d: PendingHubDeps) {
    const saved = d.memento?.get<StagedChange[]>(PENDING_KEY);
    this.items = Array.isArray(saved) ? saved.filter((x) => x && typeof x.action === 'string' && typeof x.text === 'string') : [];
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private changed(): void {
    void this.d.memento?.update(PENDING_KEY, this.items);
    for (const l of this.listeners) l();
  }

  list(): readonly StagedChange[] {
    return this.items;
  }

  get progress(): ApplyProgress | undefined {
    return this.applying;
  }

  get busy(): boolean {
    return this.applying !== undefined;
  }

  /** The last Apply's outcome, in words (shown in the tray until the next change). */
  get said(): string | undefined {
    return this.lastSaid;
  }

  /** Stages ONE write the registry would accept now (its params checked, its text built). A later stage of the same action on the same ticket replaces it. */
  stage(action: string, raw: unknown, by: 'chat' | 'panel' = 'chat'): { ok: true; text: string; replaced: boolean } | { ok: false; message: string } {
    const reg = this.d.registry();
    if (!reg) return { ok: false, message: 'The PO actions are not ready in this window yet, so nothing was staged.' };
    const def = reg.get(action);
    if (!def) return { ok: false, message: `There is no PO action called "${action}".` };
    if (def.kind !== 'write') return { ok: false, message: `"${action}" writes nothing to Jira, so it is done directly, not staged.` };
    const ask = reg.confirmationFor(action, raw);
    if (!ask.ok) return { ok: false, message: ask.message };
    const key = typeof ask.params.key === 'string' ? ask.params.key.toUpperCase() : undefined;
    const at = this.items.findIndex((x) => x.action === action && key !== undefined && x.key === key);
    const item: StagedChange = { id: `c${this.d.now().toString(36)}-${++this.seq}`, action, params: ask.params, text: ask.text, ...(key ? { key } : {}), by, at: this.d.now() };
    if (at >= 0) this.items[at] = item;
    else this.items.push(item);
    this.lastSaid = undefined;
    this.changed();
    return { ok: true, text: ask.text, replaced: at >= 0 };
  }

  remove(id: string): boolean {
    const n = this.items.length;
    this.items = this.items.filter((x) => x.id !== id);
    if (this.items.length !== n) this.changed();
    return this.items.length !== n;
  }

  clear(): number {
    const n = this.items.length;
    this.items = [];
    this.lastSaid = undefined;
    this.changed();
    return n;
  }

  // ---- the set in focus --------------------------------------------------------------------------------------------------------

  get set(): FocusSet | undefined {
    return this.current;
  }

  hideSet(): void {
    if (!this.current) return;
    this.current = undefined;
    this.changed();
  }

  /** Reads the set (read-only, inside the PO projects, at most SET_MAX, a page at a time) and puts it in focus. */
  async showSet(title: string, jql: string): Promise<FocusSet> {
    if (!this.d.search) throw new Error('Jira cannot be read in this window yet.');
    const scoped = scopedJql(jql, this.d.projects());
    if (!scoped) throw new Error('No PO project is configured (jobs.po.projects), so there is nothing to search.');
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const c = this.d.lifecycle();
    const rows: SetRow[] = [];
    let total = 0;
    for (let startAt = 0; startAt < SET_MAX; startAt += 100) {
      if (startAt > 0) await sleep(300);
      const page = await this.d.search({ jql: scoped, startAt, maxResults: Math.min(100, SET_MAX - startAt) });
      total = page.total;
      for (const raw of page.issues) {
        const f = obj(obj(raw).fields);
        const labels = Array.isArray(f.labels) ? f.labels.filter((x): x is string => typeof x === 'string') : [];
        const status = str(obj(f.status).name);
        const type = str(obj(f.issuetype).name);
        rows.push({ key: str(obj(raw).key), title: str(f.summary), status, labels, stage: stageOf(labels, status, c), ...(type ? { type } : {}) });
      }
      if (page.issues.length === 0 || rows.length >= total) break;
    }
    this.current = { title: title.trim().slice(0, 80) || 'Tickets', jql: scoped, total, rows, truncated: total > rows.length, at: this.d.now() };
    this.changed();
    return this.current;
  }

  /** Stages one lifecycle action for many tickets (default: every ticket of the set in focus), skipping the ones already where it would put them. */
  stageMany(action: SetAction, keys: readonly string[] | undefined, o: { devsRefined?: boolean; except?: readonly string[]; by?: 'chat' | 'panel' } = {}): { staged: number; skipped: string[]; refused: string[] } {
    const rows = this.current?.rows ?? [];
    const except = new Set((o.except ?? []).map((k) => k.toUpperCase()));
    const chosen = (keys?.length ? keys.map((k) => k.toUpperCase()) : rows.map((r) => r.key)).filter((k) => !except.has(k));
    const skipped: string[] = [];
    const refused: string[] = [];
    let staged = 0;
    for (const key of [...new Set(chosen)]) {
      const row = rows.find((r) => r.key === key);
      if (row && row.stage === SET_ACTION_STAGE[action]) {
        skipped.push(key);
        continue;
      }
      const params = action === 'markRefined' || action === 'markBacklogReady' ? { key, ...(o.devsRefined ? { devsRefined: true } : {}) } : { key };
      const r = this.stage(action, params, o.by ?? 'chat');
      if (r.ok) staged++;
      else refused.push(`${key} (${r.message})`);
    }
    return { staged, skipped, refused };
  }

  // ---- Apply ---------------------------------------------------------------------------------------------------------------------

  /** Sends every staged change (or the ones named) to Jira, one at a time: the person's click on Apply is the yes for exactly their texts. */
  async apply(ids?: readonly string[]): Promise<string> {
    if (this.applying) return 'Already applying.';
    const reg = this.d.registry();
    if (!reg) return 'The PO actions are not ready in this window yet, so nothing was written.';
    const todo = ids?.length ? this.items.filter((x) => ids.includes(x.id)) : [...this.items];
    if (todo.length === 0) return 'Nothing is staged.';
    const sleep = this.d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const progress: ApplyProgress = { total: todo.length, done: 0, failed: 0, line: `Sending 1 of ${todo.length}.` };
    this.applying = progress;
    this.lastSaid = undefined;
    this.changed();
    const failed: string[] = [];
    let gap = APPLY_GAP_MS;
    const pace = this.d.pace;
    const marked = pace ? todo.map((c) => c.key).filter((k): k is string => !!k) : [];
    pace?.mark(marked);
    const left = [...marked];
    const unmark = (k: string | undefined): void => {
      const i = k ? left.indexOf(k) : -1;
      if (i < 0) return;
      left.splice(i, 1);
      pace!.unmark(k!);
    };
    try {
      for (const [n, c] of todo.entries()) {
        if (n > 0 && !pace) await sleep(gap);
        progress.line = pace ? `${todo.length - n} queued, one every few seconds: sending ${c.key ?? c.action} next.` : `Sending ${n + 1} of ${todo.length}: ${c.key ?? c.action}.`;
        this.changed();
        unmark(c.key);
        let r: PoResult;
        for (let attempt = 0; ; attempt++) {
          const send = (): Promise<PoResult> => reg.invoke(c.action, c.params, { origin: 'panel', consent: consentFor('panel-click', c.text) });
          r = pace ? await pace.run(c.key ?? c.action, send) : await send();
          if (r.ok || !RATE_LIMITED.test(r.message) || attempt >= APPLY_RETRIES) break;
          const wait = Math.min(retryAfterMs(r.message) ?? 2000 * 2 ** attempt, 60_000);
          gap = Math.min(gap * 2, APPLY_GAP_MAX_MS);
          progress.line = `Jira asked J.O.B.S to slow down: ${c.key ?? c.action} is sent again in ${Math.round(wait / 1000)} s, then one every ${(gap / 1000).toFixed(1)} s.`;
          this.changed();
          await sleep(wait);
        }
        if (r.ok) {
          progress.done++;
          this.items = this.items.filter((x) => x.id !== c.id);
        } else {
          progress.failed++;
          failed.push(`${c.key ?? c.action}: ${r.message.replace(/\s+/g, ' ').slice(0, 140)}`);
        }
        this.changed();
      }
    } finally {
      for (const k of [...left]) unmark(k);
      this.applying = undefined;
      this.lastSaid = `${progress.done} written to Jira${progress.failed ? `; ${progress.failed} not written and still staged (${failed.slice(0, 3).join('; ')}${failed.length > 3 ? '; ...' : ''})` : ''}.`;
      this.d.trace?.(`[jobs-po] pending: applied ${progress.done}, failed ${progress.failed}`);
      this.changed();
      await this.d.refreshed?.();
    }
    return this.lastSaid;
  }
}

let hub: PendingHub | undefined;
export function setPendingHub(h: PendingHub | undefined): void {
  hub = h;
}
/** The window's hub, once PO mode's actions are registered. */
export function pendingHub(): PendingHub | undefined {
  return hub;
}
