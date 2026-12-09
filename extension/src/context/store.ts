// Item 3: the master session's state, kept in one JSON file in J.O.B.S storage so it survives a window reload. Every
// mutation saves; a save that fails is retried by the storage helper and, if it still fails, kept in memory and reported (the chat
// goes on). A file that cannot be understood is moved aside and a fresh state starts (resilience/storage.ts `quarantine`).
// `vscode`-free; the file port is injected.

import { resilience } from '../resilience/report.js';
import { tunable } from '../resilience/tunables.js';
import {
  emptyState,
  type CompactionRecord,
  type DecisionEntry,
  type HandoffEntry,
  type LinkEntry,
  type MasterMode,
  type MasterState,
  type PendingItem,
  type SummaryState,
  type TicketState,
  type TurnLogEntry,
  COMPACTION_TRIGGERS,
  type CompactionTrigger,
} from './types.js';

export interface StatePort {
  /** The saved text, or undefined when there is none. Throws when the file exists but cannot be read. */
  read(): string | undefined;
  write(text: string): void;
  /** Move an unreadable file aside so a fresh state does not overwrite the evidence. */
  quarantine(reason: string): void;
}

const arr = <T>(v: unknown, ok: (x: unknown) => x is T): T[] => (Array.isArray(v) ? v.filter(ok) : []);
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const str = (v: unknown, d = ''): string => (typeof v === 'string' ? v : d);
const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

function turn(x: unknown): x is TurnLogEntry {
  return isObj(x) && (x.role === 'user' || x.role === 'assistant') && typeof x.text === 'string' && typeof x.at === 'number';
}

function summary(v: unknown): SummaryState | undefined {
  return isObj(v) && typeof v.text === 'string' ? { text: v.text, at: num(v.at), turns: num(v.turns) } : undefined;
}

/** A state read back from disk, repaired field by field: an older or hand-edited file never breaks the chat. */
export function normalize(raw: unknown, now: number, sessionId: string): MasterState {
  const base = emptyState(now, sessionId);
  if (!isObj(raw)) return base;
  const mode: MasterMode | undefined = raw.mode === 'dev' || raw.mode === 'po' ? raw.mode : undefined;
  return {
    ...base,
    sessionId: str(raw.sessionId, sessionId),
    createdAt: num(raw.createdAt, now),
    lastActiveAt: num(raw.lastActiveAt, now),
    ...(mode ? { mode } : {}),
    autonomous: raw.autonomous === true,
    tickets: arr(raw.tickets, (x): x is TicketState => isObj(x) && typeof x.key === 'string' && typeof x.stage === 'string'),
    pending: arr(raw.pending, (x): x is PendingItem => isObj(x) && typeof x.id === 'string' && typeof x.text === 'string'),
    decisions: arr(raw.decisions, (x): x is DecisionEntry => isObj(x) && typeof x.text === 'string'),
    handoffs: arr(raw.handoffs, (x): x is HandoffEntry => isObj(x) && typeof x.id === 'string' && typeof x.role === 'string' && typeof x.ticket === 'string').map((h) => ({ ...h, report: str(h.report), milestones: Array.isArray(h.milestones) ? h.milestones : [], resumed: num(h.resumed), transcript: str(h.transcript) })),
    preferences: arr(raw.preferences, (x): x is string => typeof x === 'string'),
    links: arr(raw.links, (x): x is LinkEntry => isObj(x) && typeof x.path === 'string'),
    summary: summary(raw.summary),
    floor: Math.max(0, num(raw.floor)),
    anchor: str(raw.anchor),
    historyLen: Math.max(0, num(raw.historyLen)),
    lastHash: str(raw.lastHash),
    contextTokens: Math.max(0, num(raw.contextTokens)),
    injectPending: true, // a reload always re-injects the state (item 7)
    turnLog: arr(raw.turnLog, turn),
    compactions: arr(raw.compactions, (x): x is CompactionRecord => isObj(x) && typeof x.at === 'number' && isObj(x.before)),
    territory: typeof raw.territory === 'string' ? raw.territory : undefined,
    lastTicket: typeof raw.lastTicket === 'string' ? raw.lastTicket : undefined,
    declined: [], // a declined trigger lasts one window session
    windowSession: '',
  };
}

export class MasterStore {
  private state: MasterState;
  private listeners = new Set<() => void>();

  constructor(
    private readonly port: StatePort,
    private readonly now: () => number = Date.now,
    windowSession: string = String(Date.now()),
  ) {
    this.state = this.load(windowSession);
  }

  private load(windowSession: string): MasterState {
    const sessionId = `m${this.now().toString(36)}`;
    let text: string | undefined;
    try {
      text = this.port.read();
    } catch (err) {
      resilience.report({ kind: 'storage_write_retry', outcome: 'fell-back', attempts: 1, subject: 'master state', via: 'skip', stage: 'storage', sample: `unreadable: ${err instanceof Error ? err.message : String(err)}` });
      return { ...emptyState(this.now(), sessionId), windowSession };
    }
    if (text === undefined) return { ...emptyState(this.now(), sessionId), windowSession };
    try {
      return { ...normalize(JSON.parse(text), this.now(), sessionId), windowSession };
    } catch (err) {
      this.port.quarantine(err instanceof Error ? err.message : String(err));
      return { ...emptyState(this.now(), sessionId), windowSession };
    }
  }

  /** The live state. Treat as read-only; change it through the methods below. */
  get(): Readonly<MasterState> {
    return this.state;
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** Change the state and save it. */
  update(fn: (s: MasterState) => void): void {
    fn(this.state);
    this.save();
  }

  private save(): void {
    try {
      this.port.write(JSON.stringify(this.state));
    } catch (err) {
      // The storage helper already retried and reported; the chat goes on with the state in memory.
      console.log(`[jobs-context] master state not saved: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {
        // a listener never breaks a save
      }
    }
  }

  // --- the pieces of state ------------------------------------------------------------

  touch(): void {
    this.update((s) => void (s.lastActiveAt = this.now()));
  }

  setMode(mode: MasterMode | undefined): void {
    this.update((s) => void (s.mode = mode));
  }

  setAutonomous(on: boolean): void {
    if (this.state.autonomous === on) return;
    this.update((s) => void (s.autonomous = on));
  }

  noteTicket(key: string, stage: string): void {
    this.update((s) => {
      const at = this.now();
      const i = s.tickets.findIndex((t) => t.key === key);
      if (i >= 0) s.tickets[i] = { key, stage, at };
      else s.tickets.push({ key, stage, at });
      s.tickets = s.tickets.slice(-12);
    });
  }

  dropTicket(key: string): void {
    this.update((s) => void (s.tickets = s.tickets.filter((t) => t.key !== key)));
  }

  setPending(items: PendingItem[]): void {
    if (JSON.stringify(items) === JSON.stringify(this.state.pending)) return;
    this.update((s) => void (s.pending = items.slice(0, 20)));
  }

  addDecision(text: string, reason: string): void {
    this.update((s) => {
      s.decisions.push({ at: this.now(), text: text.slice(0, 240), reason: reason.slice(0, 240) });
      const max = tunable('context.decisionsMax');
      if (s.decisions.length > max) s.decisions.splice(0, s.decisions.length - max);
    });
  }

  addPreference(text: string): void {
    const t = text.trim().slice(0, 240);
    if (!t || this.state.preferences.includes(t)) return;
    this.update((s) => void (s.preferences = [...s.preferences, t].slice(-12)));
  }

  addLink(label: string, path: string): void {
    if (this.state.links.some((l) => l.path === path)) return;
    this.update((s) => void (s.links = [...s.links, { label, path }].slice(-30)));
  }

  /** Add one logged turn for the compaction summary, newest last, bounded. */
  logTurn(role: 'user' | 'assistant', text: string): void {
    const t = text.replace(/\s+/g, ' ').trim();
    if (!t) return;
    this.update((s) => {
      s.turnLog.push({ at: this.now(), role, text: t.slice(0, tunable('context.turnLogChars')) });
      const max = tunable('context.turnLogMax');
      if (s.turnLog.length > max) s.turnLog.splice(0, s.turnLog.length - max);
    });
  }

  declineTrigger(trigger: CompactionTrigger): void {
    if (!COMPACTION_TRIGGERS.includes(trigger) || this.state.declined.includes(trigger)) return;
    this.update((s) => void s.declined.push(trigger));
  }

  /** Start of a window session: forget what was declined, ask for the template to be re-injected. */
  beginWindowSession(id: string): void {
    this.update((s) => {
      s.windowSession = id;
      s.declined = [];
      s.injectPending = true;
    });
  }
}
