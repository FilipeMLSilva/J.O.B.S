// Through the real `@jobs` entry point: the credit cap refuses a chat turn with nothing sent, an administrator's Blocked answer
// becomes a plain message plus a report (and is not re-routed to another model), `/budget`, `/context` and `/compact`, and the master
// session wired in. Real handleChat and a real master session over fakes.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { CreditLedger, CreditService, creditHook, setCreditService } from '../budget/credits.js';
import { chatTurn, makeRig, modelSummary, type Rig } from '../context/testRig.js';
import { NO_REPORTS, setResilienceSink, type ResilienceEvent } from '../resilience/report.js';
import { handleChat, type ChatDeps, type ChatModelPort, type HistoryTurn } from './core.js';

afterEach(() => {
  setResilienceSink(NO_REPORTS);
  setCreditService(undefined);
});

const NOW = Date.UTC(2026, 9, 14, 12);

function host(rig: Rig | undefined, model: Partial<ChatModelPort> & { sendImpl?: ChatModelPort['send'] } = {}) {
  const md: string[] = [];
  const buttons: string[] = [];
  const requests: string[] = [];
  const answers: Record<string, unknown> = {
    'control/status': { stopped: false },
    'mode/get': { mode: 'dev' },
    'plan/list': { plans: [] },
    'budget/status': { requests: 0, runs: 0, inputChars: 0, outputChars: 0, breachesToday: 0, limits: { perRun: 7, perDay: 70 }, cost: 'unavailable' },
    'budget/record': { recorded: true },
  };
  let sent = 0;
  const deps: ChatDeps = {
    sidecar: {
      request: async <T>(m: string) => {
        requests.push(m);
        return (answers[m] ?? {}) as T;
      },
    },
    degraded: () => ({ refusalFor: () => undefined }),
    storagePath: '/store',
    trace: () => undefined,
    tools: () => [],
    invokeTool: async () => '',
    waiting: () => 0,
    briefing: async () => undefined,
    credits: creditHook,
    ...(rig ? { master: rig.session } : {}),
  };
  const port: ChatModelPort = {
    id: 'claude-sonnet-5.5',
    send:
      model.sendImpl ??
      (async () => {
        sent++;
        return (async function* () {
          yield { kind: 'text' as const, text: 'a model answer' };
        })();
      }),
  };
  const stream = { markdown: (t: string) => void md.push(t), button: (b: { command: string }) => void buttons.push(b.command), progress: () => undefined };
  return { deps, md, buttons, requests, sent: () => sent, ask: (req: { command?: string; prompt: string; history?: HistoryTurn[]; chatKey?: string }) => handleChat(req, stream, deps, port) };
}

function service(caps: { perDay?: number; perMonth?: number; perRun?: number }, stops: string[] = [], enforce: () => boolean = () => true): CreditService {
  const svc = new CreditService({
    enforce,
    ledger: new CreditLedger(undefined, () => NOW),
    caps: () => ({ perDay: caps.perDay ?? 0, perMonth: caps.perMonth ?? 0, perRun: caps.perRun ?? 0 }),
    userRates: () => undefined,
    kill: { stopAll: async (m) => void stops.push(m) },
    now: () => NOW,
  });
  setCreditService(svc);
  return svc;
}

test('at a credit cap a chat turn is refused BEFORE the model is reached: the reason, a Show budget button, nothing sent, no request counted', async () => {
  const stops: string[] = [];
  const svc = service({ perDay: 10 }, stops);
  svc.record('chat', 'claude-sonnet-5.5', { inputTokens: 0, outputTokens: 10_000 });
  const h = host(undefined);
  const out = await h.ask({ prompt: 'explain ABC-1' });
  assert.equal(out.kind, 'refused');
  assert.match(h.md.join(''), /credit budget: per-day cap of 10 credits reached \(10 used\)\. Nothing was sent\./);
  assert.ok(h.buttons.includes('jobs.showBudget'));
  assert.equal(h.sent(), 0);
  assert.ok(!h.requests.includes('budget/record'), 'a refused turn is not a model request');
  assert.equal(stops.length, 1, 'running work is stopped once');
});

test('under the cap the turn is answered and its credits are recorded for the chat role', async () => {
  const svc = service({ perDay: 100 });
  const h = host(undefined);
  const out = await h.ask({ prompt: 'explain ABC-1' });
  assert.equal(out.kind, 'answered');
  assert.equal(h.sent(), 1);
  assert.equal(svc.ledger.breakdown('day').byRole.chat?.calls, 1);
  assert.equal(Object.keys(svc.ledger.breakdown('day').byModel)[0], 'claude-sonnet-5.5');
});

test('a Blocked answer from Copilot in the chat is a plain message that names the administrator budget, one report, and no second model is tried', async () => {
  const reports: ResilienceEvent[] = [];
  setResilienceSink({ report: (e) => void reports.push(e) });
  const blocked = Object.assign(new Error('You have no more AI credits'), { code: 'Blocked' });
  let tries = 0;
  const h = host(undefined, {
    sendImpl: async () => {
      tries++;
      throw blocked;
    },
  });
  h.deps.fallbackModel = async () => {
    throw new Error('the fallback must not be asked');
  };
  const out = await h.ask({ prompt: 'explain ABC-1' });
  assert.equal(out.kind, 'failed');
  assert.match(h.md.join(''), /J\.O\.B\.S chat failed: Copilot refused this request because an administrator or organisation budget is used up or blocks you \(not a J\.O\.B\.S cap\)\./);
  assert.match(h.md.join(''), /Copilot said: Blocked: You have no more AI credits/);
  assert.equal(tries, 1);
  assert.deepEqual(reports.map((r) => [r.kind, r.subject, r.stage]), [['model_fallback', 'admin-budget-blocked', 'chat']]);
});

test('/budget before the budget has started says so; after, it shows used and remaining and the model request counts', async () => {
  const h0 = host(undefined);
  await h0.ask({ command: 'budget', prompt: '' });
  assert.match(h0.md.join(''), /The credit budget has not started yet, so no credits are counted\./);
  const svc = service({ perDay: 140, perMonth: 3000, perRun: 40 });
  svc.record('chat', 'claude-sonnet-5.5', { inputTokens: 0, outputTokens: 12_500 });
  const h = host(undefined);
  await h.ask({ command: 'budget', prompt: '' });
  const text = h.md.join('');
  assert.match(text, /Copilot credits \(1 credit = \$0\.01\):/);
  assert.match(text, /- Credits today: 12\.5 of 140, 127\.5 remaining/);
  assert.match(text, /- Credits this month: 12\.5 of 3000, 2987\.5 remaining/);
  assert.match(text, /- Credits this run: 12\.5 of 40, 27\.5 remaining/);
  assert.match(text, /Credits by role today: chat 12\.5 \(1 call\)/);
  assert.match(text, /At a credit cap J\.O\.B\.S writes a report, stops running work and sends nothing more\./);
  assert.ok(h.buttons.includes('jobs.showBudget'));
});

test('/context and /compact reach the master session; /compact refuses mid-task', async () => {
  const rig = makeRig({ cap: 5000 });
  rig.ask.script['context-summary'] = modelSummary('short summary');
  const h = host(rig);
  await chatTurn(rig, 'hello');
  await h.ask({ command: 'context', prompt: '' });
  assert.match(h.md.join(''), /\*\*This @jobs chat\.\*\* Context: \d+ of 5000 tokens/);
  assert.ok(h.buttons.includes('jobs.context.compact'));
  h.md.length = 0;
  await h.ask({ command: 'compact', prompt: '' });
  assert.match(h.md.join(''), /^Compacted 4 turn\(s\) into a 13-character rolling summary\./);
  assert.ok(h.buttons.includes('jobs.context.undoCompaction'));
  rig.store.update((s) => void s.handoffs.push({ id: 'h', role: 'checker', ticket: 'ABC-1', status: 'running', startedAt: 1, updatedAt: 1, resumed: 0, report: '', milestones: [], transcript: '' }));
  h.md.length = 0;
  await h.ask({ command: 'compact', prompt: '' });
  assert.match(h.md.join(''), /Not compacting now: 1 handoff\(s\) in flight\. Compacting never happens mid-task/);
});

test('a chat turn through @jobs logs the turn, measures it, and asks "New topic?" under the answer on a ticket-key change, never a compaction', async () => {
  const rig = makeRig();
  const h = host(rig);
  const history: HistoryTurn[] = [];
  const a = await h.ask({ prompt: 'please work on ABC-1', history });
  assert.equal(a.kind, 'answered');
  assert.equal(rig.store.get().turnLog.length, 2);
  assert.ok(rig.store.get().contextTokens > 0);
  history.push({ role: 'user', text: 'please work on ABC-1' }, { role: 'assistant', text: 'a model answer' });
  h.md.length = 0;
  h.buttons.length = 0;
  await h.ask({ prompt: 'now ABC-2 please', history });
  assert.match(h.md.join(''), /\*\*New topic\?\*\* ticket key changed from ABC-1 to ABC-2/);
  assert.doesNotMatch(h.md.join(''), /Compaction proposal/);
  assert.deepEqual(h.buttons.slice(-2), ['jobs.chat.newTopic', 'jobs.context.decline']);
});

test('the master injects the saved state in front of the first model request after a reload', async () => {
  const rig = makeRig();
  rig.store.noteTicket('ABC-1', 'coding');
  const seen: string[] = [];
  const h = host(rig, {
    sendImpl: async (turns) => {
      seen.push(turns.map((t) => t.text ?? '').join('\n'));
      return (async function* () {
        yield { kind: 'text' as const, text: 'ok' };
      })();
    },
  });
  await h.ask({ prompt: 'where are we?', history: [] });
  assert.match(seen[0]!, /Open tickets and their pipeline state:\n- ABC-1: coding/);
  assert.match(seen[0]!, /Budget used and remaining:/);
  assert.match(seen[0]!, /Question:\nwhere are we\?/);
});

// D4(a), 2026-10-16: with jobs.budget.enforce off a chat turn is answered over the cap, /budget says caps are not enforced, and an
// admin Blocked from Copilot is still turned into its clear message plus the one report.
test('enforce off: a turn over the cap is answered and counted, /budget shows the credits and says the caps are not enforced', async () => {
  const stops: string[] = [];
  const svc = service({ perDay: 10 }, stops, () => false);
  svc.record('chat', 'claude-sonnet-5.5', { inputTokens: 0, outputTokens: 30_000 });
  const h = host(undefined);
  const out = await h.ask({ prompt: 'explain ABC-1' });
  assert.equal(out.kind, 'answered');
  assert.equal(h.sent(), 1);
  assert.equal(stops.length, 0, 'no kill switch');
  assert.ok(svc.ledger.breakdown('day').byRole.chat!.calls >= 2, 'still counted');
  const b = host(undefined);
  await b.ask({ command: 'budget', prompt: '' });
  const text = b.md.join('');
  assert.match(text, /- Credits today: \d+(\.\d+)? of 10, 0 remaining/);
  assert.match(text, /Credit caps are not enforced \(`jobs\.budget\.enforce` is off\)/);
  assert.doesNotMatch(text, /At a credit cap J\.O\.B\.S writes a report/);
});

test('enforce off: a Blocked answer from Copilot is still the clear admin-budget message and one report', async () => {
  const reports: ResilienceEvent[] = [];
  setResilienceSink({ report: (e) => void reports.push(e) });
  service({ perDay: 10 }, [], () => false);
  const h = host(undefined, { sendImpl: async () => { throw Object.assign(new Error('Your organisation budget is exhausted'), { code: 'Blocked' }); } });
  const out = await h.ask({ prompt: 'explain ABC-1' });
  assert.equal(out.kind, 'failed');
  assert.match(h.md.join(''), /Copilot refused this request because an administrator or organisation budget is used up or blocks you \(not a J\.O\.B\.S cap\)/);
  assert.deepEqual(reports.map((r) => [r.kind, r.subject, r.stage]), [['model_fallback', 'admin-budget-blocked', 'chat']]);
});

// ---- every chat has its own session (item 8) -------------------------------------------------------------------

/** A window base session plus per-chat item sessions, the way `context/register.ts` hands them out. */
function itemRig() {
  const base = makeRig();
  const items = new Map<string, Rig>();
  const asked: string[] = [];
  const h = host(base);
  h.deps.itemSession = (key) => {
    asked.push(key);
    let r = items.get(key);
    if (!r) {
      r = makeRig();
      r.ask.script['context-summary'] = modelSummary('item summary');
      items.set(key, r);
    }
    return r.session;
  };
  return { base, items, asked, h };
}

test('U4 a plain chat with a chatKey runs on ITS OWN session (key "chat-<chatKey>"); the base session stays untouched', async () => {
  const { base, items, asked, h } = itemRig();
  await h.ask({ prompt: 'hello there', history: [], chatKey: 'k1' });
  assert.deepEqual(asked, ['chat-k1']);
  assert.equal(items.get('chat-k1')!.store.get().turnLog.length, 2);
  assert.equal(base.store.get().turnLog.length, 0, 'the base session did not log it');
  assert.ok(items.get('chat-k1')!.store.get().contextTokens > 0);
});

test('U4 two chats do not share state or summary: compacting one leaves the other as it was', async () => {
  const { items, h } = itemRig();
  await h.ask({ prompt: 'first chat, first question', history: [], chatKey: 'A' });
  await h.ask({ prompt: 'second chat, only question', history: [], chatKey: 'B' });
  const a = items.get('chat-A')!;
  const b = items.get('chat-B')!;
  assert.match(a.store.get().turnLog[0]!.text, /first chat/);
  assert.match(b.store.get().turnLog[0]!.text, /second chat/);
  assert.equal((await a.compactor.manual()).ok, true);
  assert.equal(a.store.get().summary?.text, 'item summary');
  assert.equal(a.store.get().turnLog.length, 0);
  assert.equal(b.store.get().summary, undefined, 'B has no summary');
  assert.equal(b.store.get().turnLog.length, 2, 'and still has its turns');
  await h.ask({ prompt: 'more in B', history: [], chatKey: 'B' });
  assert.equal(b.store.get().turnLog.length, 4);
  assert.equal(a.store.get().turnLog.length, 0);
});

test('U4 the scope question of one chat is that chat\'s: a drift in A is asked in A, and B is not asked', async () => {
  const { h } = itemRig();
  await h.ask({ prompt: 'please work on ABC-1', history: [], chatKey: 'A' });
  await h.ask({ prompt: 'please work on ABC-1', history: [], chatKey: 'B' });
  h.md.length = 0;
  await h.ask({ prompt: 'now ABC-2 please', history: [], chatKey: 'A' });
  assert.match(h.md.join(''), /New topic\?/);
  h.md.length = 0;
  await h.ask({ prompt: 'and ABC-1 tests?', history: [], chatKey: 'B' });
  assert.doesNotMatch(h.md.join(''), /New topic\?/);
});

test('U4 without a chatKey, or when there is no item session, the base session stands in (the old behaviour)', async () => {
  const { base, asked, h } = itemRig();
  await h.ask({ prompt: 'no key', history: [] });
  assert.deepEqual(asked, [], 'no chatKey: itemSession is not even asked');
  assert.equal(base.store.get().turnLog.length, 2);
  h.deps.itemSession = () => undefined;
  await h.ask({ prompt: 'key but no session', history: [], chatKey: 'k' });
  assert.equal(base.store.get().turnLog.length, 4);
  delete h.deps.itemSession;
  await h.ask({ prompt: 'key and no hook', history: [], chatKey: 'k' });
  assert.equal(base.store.get().turnLog.length, 6);
});

test('U4 a handoff chat runs on the session of its title, is told its ticket, and a decision goes to THAT session, not the base', async () => {
  const base = makeRig();
  const item = makeRig();
  const h = host(base);
  const noted: string[] = [];
  const decided: string[] = [];
  const itemSession = item.session;
  const origNote = itemSession.noteItem.bind(itemSession);
  itemSession.noteItem = (k: string) => {
    noted.push(k);
    origNote(k);
  };
  const origDecision = itemSession.noteDecision.bind(itemSession);
  itemSession.noteDecision = (t: string, r: string) => {
    decided.push(`${t} | ${r}`);
    origDecision(t, r);
  };
  const view = { id: 'h-1', title: 'Dev - ABC-1', role: 'dev-writer', key: 'ABC-1', goal: 'g', context: 'HANDOFF CONTEXT', markdown: 'opened', created: false };
  base.session.hooks.openThread = async () => view as never;
  const ended: string[] = [];
  base.session.hooks.endThread = (id) => void ended.push(id);
  const asked: string[] = [];
  h.deps.itemSession = (key) => (asked.push(key), key === 'Dev - ABC-1' ? itemSession : undefined);
  const history: HistoryTurn[] = [{ role: 'user', text: 'x', handoffId: 'h-1' }];
  await h.ask({ prompt: "let's go with the map approach", history });
  assert.deepEqual(asked, ['Dev - ABC-1']);
  assert.deepEqual(noted, ['ABC-1']);
  assert.equal(item.store.get().turnLog.length, 2, 'the turn is logged on the item session');
  assert.equal(base.store.get().turnLog.length, 0);
  assert.equal(decided.length, 1);
  assert.match(decided[0]!, /^Decided: let's go with the map approach \| decided in Dev - ABC-1$/);
  assert.equal(base.store.get().decisions.length, 0, 'no master decision');
  assert.deepEqual(ended, ['h-1'], 'the transcript is still written through the base');
});

test('U4 a handoff chat with no item session still answers (the base only keeps the transcript)', async () => {
  const base = makeRig();
  const h = host(base);
  const view = { id: 'h-2', title: 'Review - PR-9', role: 'reviewer', key: 'PR-9', goal: 'g', context: 'CTX', markdown: 'opened', created: false };
  base.session.hooks.openThread = async () => view as never;
  const out = await h.ask({ prompt: 'how does it look?', history: [{ role: 'user', text: 'x', handoffId: 'h-2' }] });
  assert.equal(out.kind, 'answered');
  assert.equal(base.store.get().turnLog.length, 0);
});

// /context and /compact in a plain chat describe and compact THAT chat's own session, not the window's base session (they said "nothing to compact yet" with 10 turns logged).
test('/compact and /context in a chat with a chatKey act on that chat\'s own session; the base session is not touched', async () => {
  const { base, items, h } = itemRig();
  await h.ask({ prompt: 'first question', history: [], chatKey: 'K' });
  await h.ask({ prompt: 'second question', history: [], chatKey: 'K' });
  const item = items.get('chat-K')!;
  await h.ask({ command: 'context', prompt: '', history: [], chatKey: 'K' });
  assert.doesNotMatch(h.md.join('\n'), /Context: 0 of/, '/context reports the chat\'s own size (the base session has none: it would say 0)');
  await h.ask({ command: 'compact', prompt: '', history: [], chatKey: 'K' });
  assert.equal(item.store.get().compactions.length, 1, 'the chat was compacted');
  assert.equal(base.store.get().compactions.length, 0, 'the base session was not');
});
