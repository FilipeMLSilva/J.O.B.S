// The master @jobs chat, the credit budget, compaction that learns and the handoff chats, run headlessly with the
// REAL parts: the real sidecar and SidecarManager, the editor's real model routing (`RoutedLmProvider`: roles, fallback chain, the
// credit guard and the credit record) over a fake `vscode.lm` that lists Haiku 5.5, Haiku 4.5 and Sonnet, the real credit service and ledger,
// the real master store on real files (`<storage>/context/master.json`), the real `handleChat` entry point, the real compactor with the
// real learn port against the sidecar's real `learn/*` (usage.jsonl), the real prompts through `expose/prompt`, and real incident
// reports. Only VS Code is absent: the chat window is a stream that collects text, a button press is the command it would run.
//   jobs-entry.mjs --config <file> master-run <mode> [--hours-later N] [--day N]
// What a scenario asserts on is printed to stdout, once, at the end, as `[master-run] key=value` lines.

import * as fs from 'node:fs';
import * as path from 'node:path';
import { creditHook, CreditLedger, CreditService, currentCreditsSummary, setCreditService, type CreditBreach } from '../../extension/src/budget/credits.js';
import { handleChat, type ChatDeps, type ChatModelPart, type ChatModelPort, type ChatTurn, type HistoryTurn } from '../../extension/src/chat/core.js';
import { composeSession } from '../../extension/src/context/compose.js';
import { sidecarLearnPort } from '../../extension/src/context/learnPort.js';
import { nodeStatePort, nodeTranscripts } from '../../extension/src/context/nodePort.js';
import { fetchPromptTemplate } from '../../extension/src/context/prompts.js';
import { MasterSession } from '../../extension/src/context/session.js';
import { MasterStore } from '../../extension/src/context/store.js';
import { CONTEXT_TEMPLATE_ID } from '../../extension/src/context/template.js';
import { countOrEstimate, resolveCapTokens } from '../../extension/src/context/cap.js';
import type { PendingItem } from '../../extension/src/context/types.js';
import { sidecarRoleAsk } from '../../extension/src/models/ask.js';
import { ProbeBook } from '../../extension/src/models/roles.js';
import { RoutedLmProvider, type LmModelHandle } from '../../extension/src/models/routing.js';
import { resilience, setResilienceSink, sidecarSink } from '../../extension/src/resilience/report.js';
import { SidecarManager } from '../../extension/src/sidecarManager.js';

const err = (m: string) => process.stderr.write(`${m}\n`);
const HOUR = 3_600_000;
/** The world's clock starts here, so a process started later can say "five hours later". */
const BASE = Date.UTC(2026, 9, 14, 9, 0, 0);

interface Args {
  mode: string;
  hoursLater: number;
  day: number;
  configFile: string | undefined;
}

function parseArgs(argv: string[]): Args {
  const rest = [...argv];
  const take = (flag: string): string | undefined => {
    const i = rest.indexOf(flag);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const at = rest.indexOf('master-run');
  return { mode: rest[at + 1] ?? '', hoursLater: Number(take('--hours-later') ?? 0), day: Number(take('--day') ?? 0), configFile: take('--config') };
}

/** A fake `vscode.lm`: Haiku 5.5 (summary and tie-breaker), an older Haiku 4.5 and Sonnet 5.5, with counted tokens and a count of what was really sent. */
class FakeLm {
  sends: { id: string; prompt: string }[] = [];
  /** Input tokens per call (the credit scenario fixes it so the arithmetic is plain). */
  inputTokens: number | undefined;
  handle(id: string, family: string, answer: (prompt: string) => string): LmModelHandle {
    return {
      id,
      family,
      name: family,
      send: async (prompt) => {
        this.sends.push({ id, prompt });
        return answer(prompt);
      },
      countTokens: async (text) => (this.inputTokens !== undefined ? (text.length > 100 ? this.inputTokens : 10) : Math.ceil(text.length / 4)),
    };
  }
  models(): LmModelHandle[] {
    return [
      this.handle('haiku-5.5-id', 'claude-haiku-5.5', (p) => (/shift/i.test(p) ? (/release notes/i.test(p) ? '{"shift": true}' : '{"shift": false}') : 'Rolling summary: the person worked through several tickets; decisions are in the state block.')),
      this.handle('haiku-4.5-id', 'claude-haiku-4.5', (p) => (/release notes/i.test(p) ? '{"shift": true}' : '{"shift": false}')),
      this.handle('sonnet-5.5-id', 'claude-sonnet-5.5', () => 'ok'),
    ];
  }
}

interface World {
  cfg: Record<string, unknown>;
  home: string;
  storage: string;
  clock: { t: number };
  lm: FakeLm;
  manager: SidecarManager;
  sidecar: { request<T = unknown>(method: string, params: unknown): Promise<T> };
  credits: CreditService;
  warns: string[];
  lines: string[];
  out(key: string, value: unknown): void;
}

async function boot(a: Args, caps: { perDay?: number } = {}): Promise<World> {
  const cfg = a.configFile ? (JSON.parse(fs.readFileSync(a.configFile, 'utf8')) as Record<string, unknown>) : {};
  const bundled = String(cfg['jobs.headless.sidecar'] ?? '');
  if (!bundled || !fs.existsSync(bundled)) throw new Error(`the sandbox sidecar ${bundled} does not exist`);
  const storage = String(cfg['jobs.headless.storagePath'] ?? '');
  if (!storage) throw new Error('the sandbox config names no storage path');
  const clock = { t: BASE + a.hoursLater * HOUR };
  const lm = new FakeLm();
  const warns: string[] = [];
  const lines: string[] = [];
  const out = (k: string, v: unknown): void => void lines.push(`[master-run] ${k}=${(typeof v === 'string' ? v : JSON.stringify(v)).replace(/\s+/g, ' ')}`);

  const provider = new RoutedLmProvider({
    lm: { list: async () => lm.models(), pick: async () => lm.models()[2] },
    settings: { wanted: () => undefined },
    decide: { askMissing: async () => 'stop' },
    book: new ProbeBook(() => clock.t),
    credits: creditHook,
    log: (m) => err(m),
  });
  const manager = new SidecarManager({
    resolveCommand: () => ({ command: bundled, args: ['serve'], cwd: path.dirname(bundled) }),
    modelProvider: provider,
    backoff: { initialMs: 50, maxMs: 500, multiplier: 2, stableAfterMs: 5000 },
    log: (m) => err(`[sidecar] ${m}`),
  });
  await manager.start();
  const sidecar = { request: <T>(method: string, params: unknown) => manager.request<T>(method, params) };
  // The extension initialises the mode store at activation; `@jobs` reads the mode from it on every turn.
  await sidecar.request('mode/init', { storagePath: storage });
  // Every report goes to the real sidecar, which writes the real sanitised file under incident-reports/.
  setResilienceSink(sidecarSink(sidecar, storage, err));

  const credits = new CreditService({
    ledger: new CreditLedger(storage, () => clock.t),
    caps: () => ({ perDay: caps.perDay ?? 0, perMonth: 0, perRun: 0 }),
    userRates: () => undefined,
    // The same wiring as budget/index.ts: a report on every stop, and the kill switch.
    report: (breach: CreditBreach, role) => resilience.report({ kind: 'model_fallback', outcome: 'gave-up', attempts: 1, subject: `${breach.scope}-credit-cap`, via: 'none', stage: role ?? 'credit-cap', sample: `${breach.scope} cap ${breach.limit} reached (${breach.used} used)` }),
    kill: { stopAll: async () => void (await sidecar.request('control/stopAll', {})) },
    warn: (scope, used, limit) => void warns.push(`${scope}:${used}/${limit}`),
    now: () => clock.t,
  });
  setCreditService(credits);
  return { cfg, home: process.env.USERPROFILE ?? process.env.HOME ?? '', storage, clock, lm, manager, sidecar, credits, warns, lines, out };
}

// ---- the master chat, wired the way context/register.ts wires it, minus VS Code ----------------------------------------------

interface Master {
  store: MasterStore;
  session: MasterSession;
  compactor: ReturnType<typeof composeSession>;
  pending: PendingItem[] | undefined;
  history: HistoryTurn[];
  chatSent: string[];
  chatSends: number;
  traces: string[];
  deps: ChatDeps;
  model: ChatModelPort;
  /** One @jobs turn as the chat window would show it: the text (the follow-up included) and the buttons. */
  ask(prompt: string, o?: { command?: string; history?: HistoryTurn[] }): Promise<{ text: string; buttons: { command: string; title: string; arguments?: unknown[] }[]; handoffId?: string | undefined; kind: string }>;
}

function master(w: World, windowSession: string): Master {
  const { sidecar, storage, clock } = w;
  const m = { pending: undefined as PendingItem[] | undefined, history: [] as HistoryTurn[], chatSent: [] as string[], chatSends: 0, traces: [] as string[] } as Master;
  m.store = new MasterStore(nodeStatePort(storage), () => clock.t, windowSession);
  const model = w.lm.models()[2]!;
  m.session = new MasterSession({
    store: m.store,
    now: () => clock.t,
    template: () => fetchPromptTemplate(sidecar, CONTEXT_TEMPLATE_ID),
    credits: () => currentCreditsSummary(),
    capTokens: async () => resolveCapTokens(100_000, 200_000),
    countTokens: (text) => countOrEstimate(model, text),
    running: async () => (await sidecar.request<{ runningCount?: number }>('control/status', {})).runningCount ?? 0,
    autonomous: () => false,
    pending: () => m.pending,
    trace: (line) => {
      err(line);
      m.traces.push(line);
    },
  });
  m.compactor = composeSession(m.session, {
    ask: sidecarRoleAsk(sidecar, { storagePath: storage }),
    learn: sidecarLearnPort(sidecar, { storagePath: storage, enabled: () => true, repo: () => w.home, now: () => clock.t, log: err }),
    prefs: { propose: () => true, auto: () => true },
    transcripts: nodeTranscripts(storage),
    templates: async () => {
      const [brief, report] = await Promise.all([fetchPromptTemplate(sidecar, 'handoff-brief'), fetchPromptTemplate(sidecar, 'handoff-report')]);
      return brief && report ? { brief, report } : undefined;
    },
  });
  m.session.activate(windowSession);
  m.deps = {
    sidecar,
    degraded: () => undefined,
    storagePath: storage,
    trace: (l) => err(l),
    tools: () => [],
    invokeTool: async () => 'STATUS: done\nMILESTONE: review drafted\nSUMMARY: reviewed the pull request\nNEXT: post it',
    waiting: () => 0,
    briefing: async () => undefined,
    master: m.session,
  };
  m.model = {
    id: 'sonnet-5.5-id',
    async send(turns: ChatTurn[]) {
      m.chatSends++;
      m.chatSent.push(turns.map((t) => t.text ?? '').join('\n'));
      const last = [...turns].reverse().find((t) => t.role === 'user')?.text ?? '';
      const q = /Question:\n([\s\S]*)$/.exec(last)?.[1] ?? last;
      return (async function* (): AsyncGenerator<ChatModelPart> {
        yield { kind: 'text', text: `Answer to: ${q.slice(0, 60)}` };
      })();
    },
  };
  m.ask = async (prompt, o = {}) => {
    const md: string[] = [];
    const buttons: { command: string; title: string; arguments?: unknown[] }[] = [];
    const history = o.history ?? m.history;
    const out = await handleChat({ ...(o.command ? { command: o.command } : {}), prompt, history }, { markdown: (t) => void md.push(t), button: (b) => void buttons.push(b), progress: () => undefined }, m.deps, m.model);
    const text = md.join('');
    history.push({ role: 'user', text: `${o.command ? `/${o.command} ` : ''}${prompt}`.trim() }, { role: 'assistant', text, ...(out.handoffId ? { handoffId: out.handoffId } : {}) });
    clock.t += 30_000;
    return { text, buttons, handoffId: out.handoffId, kind: out.kind };
  };
  return m;
}

const proposalTrigger = (r: { buttons: { command: string; arguments?: unknown[] }[] }): string => {
  const b = r.buttons.find((x) => x.command === 'jobs.context.compact');
  const t = (b?.arguments?.[0] as { trigger?: string } | undefined)?.trigger;
  if (t) return t;
  // A drifting chat is ASKED ("New topic?", Stay here / Open a new chat), never compacted; the question's trigger is reported the same way.
  const q = r.buttons.find((x) => x.command === 'jobs.context.decline');
  return (q?.arguments?.[0] as { trigger?: string } | undefined)?.trigger ?? 'none';
};
const autoNote = (r: { text: string }): boolean => /_Compacted automatically/.test(r.text);
const learnTally = async (w: World, trigger: string): Promise<string> => {
  const r = await w.sidecar.request<{ last: string[] }>('learn/tally', { tool: `jobs.compact_${trigger.replace(/-/g, '_')}`, mode: 'dev', last: 10 });
  return r.last.join(',');
};

// ---- the modes -------------------------------------------------------------------------------------------------------------

/** J01: the credit budget stops at the cap. */
async function modeBudget(a: Args): Promise<World> {
  const w = await boot(a, { perDay: a.day || 100 });
  w.lm.inputTokens = 600_000; // Haiku 5.5 past 100K tokens: 600K input at $0.50 / 1M = 30 credits a call
  const ask = sidecarRoleAsk(w.sidecar, { storagePath: w.storage });
  const call = () => ask.ask('context-summary', { SUMMARY_CAP: '2400', PREVIOUS_SUMMARY_BLOCK: '(none)', STATE_BLOCK: 'state', TRANSCRIPT_BLOCK: 'user: hello' }, { maxValueChars: 24_000 });
  w.out('cap.day', w.credits.caps().perDay);
  for (let i = 1; i <= 4; i++) {
    const r = await call();
    w.out(`call.${i}`, r.ok ? 'ok' : `refused:${r.message}`);
    w.out(`used.${i}`, w.credits.ledger.used('day'));
  }
  w.out('sends.beforeRefusal', w.lm.sends.length);
  w.out('warned', w.warns.length > 0);
  w.out('stopped.beforeRefusal', (await w.sidecar.request<{ stopped: boolean }>('control/status', {})).stopped);
  const fifth = await call();
  w.out('call.5.ok', fifth.ok);
  w.out('call.5.message', fifth.ok ? '' : fifth.message);
  w.out('sends.afterRefusal', w.lm.sends.length);
  w.out('stopped.afterRefusal', (await w.sidecar.request<{ stopped: boolean }>('control/status', {})).stopped);
  w.out('byRole', w.credits.ledger.breakdown('day').byRole);
  // The day rolls over: the cap is no longer reached, but the stop stays until a person resumes.
  w.clock.t += 24 * HOUR;
  w.out('rollover.capReached', w.credits.check() !== undefined);
  w.out('rollover.stillStopped', (await w.sidecar.request<{ stopped: boolean }>('control/status', {})).stopped);
  await w.sidecar.request('control/start', {});
  w.out('resume.stopped', (await w.sidecar.request<{ stopped: boolean }>('control/status', {})).stopped);
  const again = await call();
  w.out('afterResume.ok', again.ok);
  w.out('sends.final', w.lm.sends.length);
  await (resilienceFlush());
  return w;
}

async function resilienceFlush(): Promise<void> {
  // Reports are sent without waiting; give the sidecar a moment to write the last one.
  await new Promise((r) => setTimeout(r, 400));
}

/** J02: a proposal accepted three times in a row becomes automatic (and one undo makes it ask again). */
async function modeAuto(a: Args): Promise<World> {
  const w = await boot(a);
  const m = master(w, 'w1');
  const r0 = await m.ask('please work on ABC-1');
  w.out('turn.0.proposal', proposalTrigger(r0));
  // A topic shift is a question ("New topic?"), no longer a compaction, so the learning is shown on a boundary that still is one:
  // a ticket delivered (a pull request opened).
  const delivered = (n: number): void => m.store.noteTicket(`ABC-${n}`, 'delivered (PR opened)');
  for (let i = 1; i <= 3; i++) {
    delivered(i);
    const r = await m.ask(`what is next?`);
    w.out(`turn.${i}.proposal`, proposalTrigger(r));
    w.out(`turn.${i}.learnedNote`, autoNote(r));
    const accepted = await m.compactor.accept('ticket-delivered'); // the person pressed "Compact now"
    w.out(`turn.${i}.accepted`, accepted.ok);
    w.out(`turn.${i}.tally`, await learnTally(w, 'ticket-delivered'));
  }
  delivered(4);
  const auto = await m.ask('what is next?');
  w.out('turn.4.proposal', proposalTrigger(auto));
  w.out('turn.4.learnedNote', autoNote(auto));
  w.out('turn.4.hasUndo', auto.buttons.some((b) => b.command === 'jobs.context.undoCompaction'));
  w.out('turn.4.hasNotNow', auto.buttons.some((b) => b.command === 'jobs.context.decline'));
  w.out('turn.4.autoRecord', m.store.get().compactions.at(-1)?.auto === true);
  w.out('compactions', m.store.get().compactions.length);
  // Taking an automatic compaction back ends the streak: it asks again.
  const undone = await m.compactor.undo();
  w.out('undo.ok', undone.ok);
  w.out('undo.tally', await learnTally(w, 'ticket-delivered'));
  delivered(5);
  const next = await m.ask('what is next?');
  w.out('turn.5.proposal', proposalTrigger(next));
  w.out('turn.5.learnedNote', autoNote(next));
  w.out('learned', (await m.compactor.learned()).split('\n').find((l) => l.includes('ticket-delivered')) ?? '');
  return w;
}

/** J03: a declined proposal is not repeated for the same trigger in a session. */
async function modeDeclined(a: Args): Promise<World> {
  const w = await boot(a);
  const m = master(w, 'w1');
  await m.ask('please work on ABC-1');
  const first = await m.ask('now ABC-2 please');
  w.out('shift.1.proposal', proposalTrigger(first));
  await m.compactor.decline('topic-shift'); // the person pressed "Not now"
  w.out('declined', m.store.get().declined);
  w.out('learn.tally', await learnTally(w, 'topic-shift'));
  for (const [i, key] of ['ABC-3', 'ABC-4', 'ABC-5'].entries()) {
    const r = await m.ask(`now ${key} please`);
    w.out(`shift.${i + 2}.proposal`, proposalTrigger(r));
  }
  w.out('compactions', m.store.get().compactions.length);
  // A different boundary is still proposed (a ticket was delivered).
  m.store.noteTicket('ABC-5', 'delivered (PR opened)');
  w.out('delivered.proposal', proposalTrigger(await m.ask('what is next?')));
  // The next window session asks again.
  m.session.activate('w2');
  w.out('newSession.declined', m.store.get().declined);
  w.out('newSession.proposal', proposalTrigger(await m.ask('now ABC-9 please')));
  return w;
}

/** J04: state survives a compaction: a decision, a pending approval and a handoff. */
async function modeSurvive(a: Args): Promise<World> {
  const w = await boot(a);
  const m = master(w, 'w1');
  await m.ask('please work on ABC-1');
  const handoff = await m.ask('reviewer PR-12 acme/widget-api#12', { command: 'handoff' });
  w.out('handoff.entry', /Entry in this chat:\*\* DONE at "review drafted"/.test(handoff.text));
  m.store.addDecision('Ship the small fix', 'less risk than the refactor');
  m.pending = [{ id: 'p1', kind: 'approval', text: 'ABC-1: apply the edits to src/date.ts?', at: w.clock.t }];
  await m.ask('and the tests?');
  w.out('turnLog.before', m.store.get().turnLog.length);
  const compacted = await m.ask('', { command: 'compact' });
  w.out('compacted', /^Compacted \d+ turn/.test(compacted.text));
  w.out('turnLog.after', m.store.get().turnLog.length);
  w.out('summary', m.store.get().summary?.text ?? '');
  w.out('reinject.pending', m.store.get().injectPending);
  const after = await m.ask('where are we?');
  const prompt = m.chatSent.at(-1) ?? '';
  w.out('after.answered', after.kind);
  w.out('survive.summaryFirst', prompt.indexOf('Rolling summary of the earlier conversation:') >= 0 && prompt.indexOf('Rolling summary of the earlier conversation:') < prompt.indexOf('Open tickets and their pipeline state:'));
  w.out('survive.decision', prompt.includes('Ship the small fix. Reason: less risk than the refactor'));
  w.out('survive.pendingApproval', prompt.includes('approval: ABC-1: apply the edits to src/date.ts?'));
  w.out('survive.handoff', /reviewer on PR-12 \[done\]: DONE at "review drafted"/.test(prompt));
  w.out('survive.ticket', prompt.includes('ABC-1'));
  w.out('survive.templateFields', ['Open tickets and their pipeline state:', 'Pending decisions and approvals:', 'Handoffs in flight:', 'Mode and autonomous state:', 'Budget used and remaining:', "The user's stated preferences:", 'The last 3 decisions, with their reasons:', 'Links to traces and reports:'].every((f) => prompt.includes(f)));
  const state = JSON.parse(fs.readFileSync(path.join(w.storage, 'context', 'master.json'), 'utf8')) as { decisions: unknown[]; pending: unknown[]; handoffs: unknown[] };
  w.out('disk.decisions', state.decisions.length);
  w.out('disk.pending', state.pending.length);
  w.out('disk.handoffs', state.handoffs.length);
  return w;
}

/** J05: a topic shift on a ticket-key change raises a proposal (a pasted link does not; weak signals ask the light model once). */
async function modeShift(a: Args): Promise<World> {
  const w = await boot(a);
  const m = master(w, 'w1');
  const light = (): number => w.lm.sends.filter((s) => s.id === 'haiku-5.5-id' && /shift/i.test(s.prompt)).length;
  w.out('t1.proposal', proposalTrigger(await m.ask('please work on ABC-1 in acme/widget-api')));
  w.out('t2.proposal', proposalTrigger(await m.ask('and what about the tests of ABC-1?')));
  w.out('link.proposal', proposalTrigger(await m.ask('is this the right page? https://ghe.example.test/wiki/home')));
  w.out('light.callsSoFar', light());
  // Weak signals only ("by the way ..."): the light model breaks the tie, once, and here says yes.
  const weak = await m.ask('by the way, what about the release notes?');
  w.out('weak.proposal', proposalTrigger(weak));
  w.out('weak.reason', /the message opens with "by the way"/.test(weak.text));
  w.out('light.callsAfterWeak', light());
  await m.compactor.accept('topic-shift'); // the person pressed "Compact now"
  // A weak signal the light model says no to: no proposal.
  const weakNo = await m.ask('also, one more detail on ABC-1');
  w.out('weakNo.proposal', proposalTrigger(weakNo));
  w.out('light.callsAfterWeakNo', light());
  // A strong signal, a ticket key change: a proposal at once, with the reason, and the light model is not asked.
  const t3 = await m.ask('now ABC-2 please');
  w.out('t3.proposal', proposalTrigger(t3));
  w.out('t3.reason', /ticket key changed from ABC-1 to ABC-2/.test(t3.text));
  w.out('t3.buttons', t3.buttons.map((b) => b.title));
  w.out('t3.compactionsSoFar', m.store.get().compactions.length);
  w.out('light.callsAfterStrong', light());
  return w;
}

/** J06 (step 1): a session with state, and the window closes. */
async function modeSeed(a: Args): Promise<World> {
  const w = await boot(a);
  const m = master(w, 'w1');
  await m.ask('please work on ABC-1');
  m.store.noteTicket('ABC-1', 'coding');
  m.store.addDecision('Use the small fix', 'less risk');
  m.store.addPreference('answers under five lines');
  m.pending = [{ id: 'p1', kind: 'approval', text: 'ABC-1: apply the edits?', at: w.clock.t }];
  await m.ask('what is left on ABC-1?');
  w.out('seed.turnLog', m.store.get().turnLog.length);
  w.out('seed.file', fs.existsSync(path.join(w.storage, 'context', 'master.json')));
  return w;
}

/** J06 (step 2): a new process, hours later: the saved state is put back in front of the master, and nothing is asked first. */
async function modeResume(a: Args): Promise<World> {
  const w = await boot(a);
  const m = master(w, 'w2');
  w.out('loaded.tickets', m.store.get().tickets.map((t) => `${t.key}:${t.stage}`));
  w.out('loaded.pending', m.store.get().pending.map((p) => p.text));
  w.out('loaded.injectPending', m.store.get().injectPending);
  w.out('loaded.hoursIdle', Math.round((w.clock.t - m.store.get().lastActiveAt) / HOUR));
  // The approval from before the reload is still waiting (the decision store would say so): the window knows it.
  m.pending = m.store.get().pending.slice();
  const first = await m.ask('where were we?');
  const prompt = m.chatSent[0] ?? '';
  w.out('first.answered', first.kind);
  w.out('first.modelCalls', m.chatSends);
  w.out('first.summaryCalls', w.lm.sends.filter((s) => s.id === 'haiku-5.5-id' && !/shift/i.test(s.prompt)).length);
  w.out('first.reinjected', prompt.includes('Open tickets and their pipeline state:'));
  w.out('first.ticket', prompt.includes('ABC-1: coding'));
  w.out('first.pendingApproval', prompt.includes('approval: ABC-1: apply the edits?'));
  w.out('first.decision', prompt.includes('Use the small fix. Reason: less risk'));
  w.out('first.preference', prompt.includes('answers under five lines'));
  w.out('first.question', /Question:\s+where were we\?/.test(prompt));
  w.out('first.coldResumeTraced', m.traces.some((l) => /cold resume after a long idle/.test(l)));
  w.out('first.proposalNow', proposalTrigger(first));
  w.out('first.deferredWhilePending', m.traces.some((l) => /compaction \(idle-return\) deferred: 1 decision\(s\) waiting on you/.test(l)));
  // The approval is answered; the next quiet turn raises the proposal, AFTER the answer. Nothing was forced first.
  m.pending = [];
  const second = await m.ask('and next?');
  const prompt2 = m.chatSent[1] ?? '';
  w.out('second.reinjectedAgain', prompt2.includes('Open tickets and their pipeline state:'));
  w.out('second.header', /Master: .*tickets: ABC-1 coding/.test(prompt2));
  w.out('second.proposal', proposalTrigger(second));
  w.out('second.proposalAfterAnswer', second.text.indexOf('Answer to:') >= 0 && second.text.indexOf('Answer to:') < second.text.indexOf('Compaction proposal'));
  w.out('second.why', /you are back after a long idle/.test(second.text));
  w.out('compactions', m.store.get().compactions.length);
  return w;
}

/** J07: a handoff opened in its own chat answers from the handoff, and what is decided there flows back to the master as one entry. */
async function modeChat(a: Args): Promise<World> {
  const w = await boot(a);
  const m = master(w, 'w1');
  await m.ask('hello master');
  const masterTurnLog = m.store.get().turnLog.length;
  const masterSummary = m.store.get().summary;
  const sendsBefore = m.chatSends;
  // The dedicated chat is a NEW chat: its own history. The first message is the opener `@jobs /open <title>`.
  const dedicated: HistoryTurn[] = [];
  const opened = await m.ask('Review - PR-12 acme/widget-api#12', { command: 'open', history: dedicated });
  w.out('open.kind', opened.kind);
  w.out('open.noModelCall', m.chatSends === sendsBefore);
  w.out('open.title', /\*\*Review - PR-12\*\* is open in this chat/.test(opened.text));
  w.out('open.stamped', /^h-reviewer-PR-12-/.test(opened.handoffId ?? ''));
  w.out('open.listedInMaster', m.store.get().handoffs.map((h) => `${h.role}:${h.ticket}:${h.status}`));
  const q = await m.ask('what files did the review touch?', { history: dedicated });
  const prompt = m.chatSent.at(-1) ?? '';
  w.out('question.fromHandoff', prompt.includes('dedicated chat of the reviewer handoff PR-12') && prompt.includes('<<<HANDOFF_BRIEF'));
  w.out('question.noMasterState', !prompt.includes('Master state') && !prompt.includes('Rolling summary'));
  w.out('question.stamped', q.handoffId === opened.handoffId);
  w.out('question.entriesBefore', m.store.get().handoffs[0]!.milestones.filter((x) => x.name === 'decided in chat').length);
  const decided = await m.ask('looks good, approve it and post the review', { history: dedicated });
  w.out('decision.stamped', decided.handoffId === opened.handoffId);
  const h = m.store.get().handoffs[0]!;
  w.out('decision.entries', h.milestones.filter((x) => x.name === 'decided in chat').length);
  w.out('decision.reportTail', /Chat: Decided: looks good, approve it and post the review$/.test(h.report));
  w.out('decision.inMasterDecisions', m.store.get().decisions.map((d) => `${d.text} (${d.reason})`));
  w.out('decision.chatTurns', h.chat?.turns ?? 0);
  w.out('master.turnLogUntouched', m.store.get().turnLog.length === masterTurnLog);
  w.out('master.summaryUntouched', m.store.get().summary === masterSummary);
  w.out('master.noCompaction', m.store.get().compactions.length === 0);
  // The master sees the handoff as one short entry, with a button to open it again.
  const ctx = await m.ask('', { command: 'context' });
  w.out('master.contextShowsEntry', /Review - PR-12/.test(ctx.text) && /decided in chat|Chat: Decided/.test(JSON.stringify(m.store.get().handoffs[0])));
  w.out('master.openButton', ctx.buttons.some((b) => b.command === 'jobs.openHandoff' && Array.isArray(b.arguments) && b.arguments[0] === opened.handoffId));
  // The transcript on disk has the turns, the master has only the entry.
  const transcript = fs.readFileSync(path.join(w.storage, 'context', 'handoffs', `${opened.handoffId}.md`), 'utf8');
  w.out('transcript.hasDecisionTurn', /Person: looks good, approve it and post the review/.test(transcript));
  w.out('master.doesNotHoldTranscript', !fs.readFileSync(path.join(w.storage, 'context', 'master.json'), 'utf8').includes('Person: looks good'));
  // /open in a chat that already has turns opens nothing.
  const again = await m.ask('Review - PR-13', { command: 'open' });
  w.out('masterOpen.opensNothing', /this chat already has turns, so nothing was opened/.test(again.text) && m.store.get().handoffs.length === 1);
  return w;
}

export async function runMaster(argv: string[]): Promise<number> {
  const a = parseArgs(argv);
  const modes: Record<string, (a: Args) => Promise<World>> = { budget: modeBudget, auto: modeAuto, declined: modeDeclined, survive: modeSurvive, shift: modeShift, seed: modeSeed, resume: modeResume, chat: modeChat };
  const run = modes[a.mode];
  if (!run) throw new Error(`master-run: unknown mode "${a.mode}" (${Object.keys(modes).join(', ')})`);
  let w: World | undefined;
  try {
    w = await run(a);
    await resilienceFlush();
  } finally {
    setCreditService(undefined);
    w?.manager.dispose();
  }
  process.stdout.write(`${w.lines.join('\n')}\n`);
  return 0;
}
