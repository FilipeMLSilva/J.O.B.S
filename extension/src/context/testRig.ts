// Test doubles for the Stage J master session (context/*, handoff/*). Not a test file (no `.test.ts` suffix), so the test globs skip it.
// The learn port is the REAL `sidecarLearnPort` over a fake sidecar that keeps the usage record the way the Rust side does
// (`learn/record` appends an event, `learn/tally` answers newest-first, an event with a correction is not an acceptance), so the
// "three accepts in a row" rule is judged on the same semantics as in production.

import type { RoleAsk, RolePromptId } from '../models/ask.js';
import type { AskResult } from '../viewers/modelAsk.js';
import type { HistoryTurn } from '../chat/core.js';
import { Compactor } from './compaction.js';
import { composeSession } from './compose.js';
import { sidecarLearnPort, type LearnPort, type LearnRpc } from './learnPort.js';
import type { TurnFollowUp } from './port.js';
import { MasterSession, type CreditsReadout, type SessionDeps } from './session.js';
import { MasterStore, type StatePort } from './store.js';
import type { PendingItem } from './types.js';
import type { TranscriptPort } from '../handoff/board.js';

export class MemoryStatePort implements StatePort {
  text: string | undefined;
  writes = 0;
  quarantined: string[] = [];
  readError: Error | undefined;
  writeError: Error | undefined;
  read(): string | undefined {
    if (this.readError) throw this.readError;
    return this.text;
  }
  write(text: string): void {
    if (this.writeError) throw this.writeError;
    this.writes++;
    this.text = text;
  }
  quarantine(reason: string): void {
    this.quarantined.push(reason);
    this.text = undefined;
  }
}

export class MemoryTranscripts implements TranscriptPort {
  files = new Map<string, string>();
  path(id: string): string {
    return `/storage/context/handoffs/${id}.md`;
  }
  append(id: string, text: string): void {
    this.files.set(id, (this.files.get(id) ?? '') + text);
  }
  tail(id: string, maxChars: number): string {
    const t = this.files.get(id) ?? '';
    if (maxChars <= 0) return '';
    return t.length > maxChars ? `[earlier part left out]\n${t.slice(t.length - maxChars)}` : t;
  }
}

/** A fake sidecar for the learn port: the usage record, newest-last, tallied the way `learn/tally` does. */
export class FakeLearnSidecar implements LearnRpc {
  events: { tool: string; mode: string; outcome: string; correction?: string }[] = [];
  requests: { method: string; params: Record<string, unknown> }[] = [];
  failWith: Error | undefined;
  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    const p = params as Record<string, unknown>;
    this.requests.push({ method, params: p });
    if (this.failWith) throw this.failWith;
    if (method === 'learn/init') return {} as T;
    if (method === 'learn/record') {
      this.events.push({ tool: String(p.tool), mode: String(p.mode), outcome: String(p.outcome), ...(p.correction ? { correction: String(p.correction) } : {}) });
      return {} as T;
    }
    if (method === 'learn/tally') {
      const rows = this.events.filter((e) => e.tool === p.tool && (p.mode === undefined || e.mode === p.mode));
      const n = typeof p.last === 'number' ? p.last : 10;
      const positive = (e: (typeof rows)[number]): boolean => e.outcome === 'ok' && !e.correction;
      return { total: rows.length, last: [...rows].reverse().slice(0, n).map((e) => (positive(e) ? 'accepted' : 'declined')) } as T;
    }
    throw new Error(`unscripted ${method}`);
  }
}

/** A role ask scripted per prompt id. A prompt with no script answers not-ok, as a sidecar with no model would. */
export class FakeAsk implements RoleAsk {
  calls: { prompt: RolePromptId; vars: Record<string, string>; maxValueChars: number | undefined }[] = [];
  script: Partial<Record<RolePromptId, (vars: Record<string, string>) => AskResult | Promise<AskResult>>> = {};
  async ask(prompt: RolePromptId, vars: Record<string, string>, opts?: { maxValueChars?: number }): Promise<AskResult> {
    this.calls.push({ prompt, vars, maxValueChars: opts?.maxValueChars });
    const f = this.script[prompt];
    return f ? f(vars) : { ok: false, status: 'unavailable', message: 'no model' };
  }
  count(prompt: RolePromptId): number {
    return this.calls.filter((c) => c.prompt === prompt).length;
  }
}

export interface Rig {
  port: MemoryStatePort;
  store: MasterStore;
  session: MasterSession;
  compactor: Compactor;
  learn: LearnPort;
  learnSidecar: FakeLearnSidecar;
  ask: FakeAsk;
  transcripts: MemoryTranscripts;
  clock: { t: number };
  /** Knobs the session reads on every call. */
  flags: { running: number; autonomous: boolean; pending: PendingItem[] | undefined; cap: number | undefined; credits: CreditsReadout | undefined; template: string | undefined; propose: boolean; auto: boolean; learning: boolean };
  /** Every text `countTokens` was asked about, in order. */
  counted: string[];
  trace: string[];
  /** The @jobs history as VS Code hands it to the participant. */
  history: HistoryTurn[];
  /** The last assembled handoff templates (undefined = built-in). */
  templates: { brief: string; report: string } | undefined;
}

export const START = Date.UTC(2026, 9, 14, 9, 0, 0);

export function makeRig(over: { port?: MemoryStatePort; cap?: number | undefined; windowSession?: string; chatKey?: string } = {}): Rig {
  const port = over.port ?? new MemoryStatePort();
  const clock = { t: START };
  const counted: string[] = [];
  const trace: string[] = [];
  const flags: Rig['flags'] = { running: 0, autonomous: false, pending: undefined, cap: 'cap' in over ? over.cap : 100_000, credits: { usedToday: 12.5, capDay: 140, usedMonth: 300, capMonth: 3000 }, template: undefined, propose: true, auto: true, learning: true };
  const store = new MasterStore(port, () => clock.t, over.windowSession ?? 'w1');
  const deps: SessionDeps = {
    store,
    ...(over.chatKey ? { chatKey: over.chatKey } : {}),
    now: () => clock.t,
    template: async () => flags.template,
    credits: () => flags.credits,
    capTokens: async () => flags.cap,
    countTokens: async (text) => {
      counted.push(text);
      return Math.ceil(text.length / 4);
    },
    running: async () => flags.running,
    autonomous: () => flags.autonomous,
    pending: () => flags.pending,
    trace: (l) => void trace.push(l),
  };
  const session = new MasterSession(deps);
  const learnSidecar = new FakeLearnSidecar();
  const learn = sidecarLearnPort(learnSidecar, { storagePath: '/storage', enabled: () => flags.learning, repo: () => '/ws/repo', now: () => clock.t });
  const ask = new FakeAsk();
  const transcripts = new MemoryTranscripts();
  const rig = { port, store, session, learn, learnSidecar, ask, transcripts, clock, flags, counted, trace, history: [], templates: undefined } as unknown as Rig;
  rig.compactor = composeSession(session, {
    ask,
    learn,
    prefs: { propose: () => flags.propose, auto: () => flags.auto },
    transcripts,
    templates: async () => rig.templates,
  });
  session.activate(over.windowSession ?? 'w1');
  return rig;
}

/** One chat turn the way `handleChat` runs it: `begin` before the model, `end` after it; the history grows by the exchange. */
export async function chatTurn(rig: Rig, prompt: string, opts: { answer?: string; command?: string; mode?: 'dev' | 'po'; kind?: 'answered' | 'refused' | 'failed'; advanceMs?: number } = {}): Promise<{ context: string; skip: number; follow: TurnFollowUp | undefined }> {
  if (opts.advanceMs) rig.clock.t += opts.advanceMs;
  const answer = opts.answer ?? `Answer to: ${prompt}`;
  const history = rig.history.slice();
  const plan = await rig.session.begin({ prompt, ...(opts.command ? { command: opts.command } : {}), history, ...(opts.mode ? { mode: opts.mode } : {}) });
  const follow = await rig.session.end({ prompt, ...(opts.command ? { command: opts.command } : {}), history, ...(opts.mode ? { mode: opts.mode } : {}), answer, kind: opts.kind ?? 'answered' });
  rig.history.push({ role: 'user', text: `${opts.command ? `/${opts.command} ` : ''}${prompt}`.trim() }, { role: 'assistant', text: answer });
  rig.clock.t += 1000;
  return { context: plan.context, skip: plan.skip, follow };
}

/** A proposal's trigger, read from the button the person would press. */
export function triggerOf(follow: TurnFollowUp | undefined): string | undefined {
  const b = follow?.buttons.find((x) => x.command === 'jobs.context.compact');
  return (b?.arguments?.[0] as { trigger?: string } | undefined)?.trigger;
}

export const modelSummary = (text = 'SUMMARY: the earlier conversation in short.'): ((vars: Record<string, string>) => AskResult) => () => ({ ok: true, text });
