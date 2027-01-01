// B3 M3 + M4: the mechanical estimate and the recorded actuals. No model call is ever made to estimate (spy + structure); the median, the narrowing at 5,
// the "No estimate yet" count, the three colours at their edges; red still startable; actuals per step and model; the delivery sum; the Planner reads, never makes.

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { buildQueue } from '../queue/states.js';
import { renderStart, buildFocus, renderFocus } from '../cockpit/focus.js';
import { startViewOf } from '../cockpit/startControl.js';
import { BudgetHub, scopeOf } from './hub.js';
import { BudgetSourceService } from './source.js';
import { CHAT_STEP, deliveredTicketCosts, MIN_RUNS, RunLedger, USD_PER_CREDIT, estimateFor, jobsOwnUsd, estimateTone, estimateView, fileRunStore, median, memoryDeliveryStore, memoryRunStore, spendLine, type ActionKind } from './spend.js';

const IDLE = 10 * 60_000;

/** A ledger with a movable clock. Each past run costs the given dollars in one call, then goes idle. */
function ledgerWith(past: { kind: ActionKind; key: string; scope: string; usd: number }[]) {
  let t = 1_000_000;
  const ledger = new RunLedger({ store: memoryRunStore(), idleMs: () => IDLE, now: () => t });
  for (const p of past) {
    ledger.begin(p.kind, p.key, p.scope);
    t += 1000;
    ledger.cost('research', 'sonnet', p.usd / 0.01);
    t += IDLE + 1000;
  }
  return { ledger, advance: (ms: number) => void (t += ms), clock: () => t };
}

test('the median of the recorded actuals of the same kind (odd and even counts)', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  const { ledger } = ledgerWith([1, 9, 2, 8, 5].map((usd, i) => ({ kind: 'start' as const, key: `ABC-${i}`, scope: 'ABC', usd })));
  const e = estimateFor(ledger, 'start', 'ABC');
  assert.deepEqual(e, { ok: true, usd: 5, n: 5, narrowed: true, scope: 'ABC' });
});

test('the kinds do not mix: five reviews do not make a start estimate', () => {
  const { ledger } = ledgerWith(Array.from({ length: 5 }, (_, i) => ({ kind: 'review' as const, key: `PR-${i}`, scope: 'r', usd: 2 })));
  assert.equal(estimateFor(ledger, 'start', 'ABC').ok, false);
  assert.equal(estimateFor(ledger, 'review', 'r').ok, true);
});

test('narrowed to the repo or project only once at least 5 exist there; otherwise the whole kind', () => {
  const rows = [
    ...[1, 1, 1, 1].map((usd, i) => ({ kind: 'start' as const, key: `AAA-${i}`, scope: 'AAA', usd })), // 4 in AAA: not enough to narrow
    ...[10, 10, 10].map((usd, i) => ({ kind: 'start' as const, key: `BBB-${i}`, scope: 'BBB', usd })),
  ];
  const { ledger } = ledgerWith(rows);
  const wide = estimateFor(ledger, 'start', 'AAA');
  assert.deepEqual(wide.ok && [wide.usd, wide.n, wide.narrowed], [1, 7, false], 'median of all seven, not of the four');
  const more = ledgerWith([...rows, { kind: 'start', key: 'AAA-9', scope: 'AAA', usd: 3 }]);
  const narrow = estimateFor(more.ledger, 'start', 'AAA');
  assert.deepEqual(narrow.ok && [narrow.usd, narrow.n, narrow.narrowed], [1, 5, true], 'the fifth AAA run narrows it');
  assert.equal(MIN_RUNS, 5);
});

test('under 5 recorded runs of the kind: "No estimate yet: n of 5 past <kind> recorded", muted, and never a number', () => {
  for (const n of [0, 1, 4]) {
    const { ledger } = ledgerWith(Array.from({ length: n }, (_, i) => ({ kind: 'start' as const, key: `ABC-${i}`, scope: 'ABC', usd: 4 })));
    const e = estimateFor(ledger, 'start', 'ABC');
    assert.equal(e.ok, false);
    const v = estimateView(e, 'start', 41.2);
    assert.equal(v.text, `No estimate yet: ${n} of 5 past pipeline runs recorded`);
    assert.equal(v.tone, 'grey');
    assert.ok(!/\$/.test(v.text), 'no invented number');
  }
  assert.match(estimateView({ ok: false, n: 2, scopeN: 0 }, 'triage', 10).text, /2 of 5 past triages recorded/);
  assert.match(estimateView({ ok: false, n: 2, scopeN: 0 }, 'refine', 10).text, /past refinements recorded/);
});

test('a run still in flight (not idle yet) and a run with no cost are not past runs', () => {
  const { ledger, advance } = ledgerWith(Array.from({ length: 4 }, (_, i) => ({ kind: 'start' as const, key: `ABC-${i}`, scope: 'ABC', usd: 4 })));
  ledger.begin('start', 'ABC-9', 'ABC');
  advance(500);
  ledger.cost('plan', 'opus', 400); // $4, but its run is not settled
  assert.equal(estimateFor(ledger, 'start', 'ABC').ok, false, 'four settled, one in flight: still "4 of 5"');
  advance(IDLE + 1);
  assert.equal(estimateFor(ledger, 'start', 'ABC').ok, true, 'once idle it counts');
  ledger.begin('start', 'ABC-10', 'ABC'); // no cost at all
  advance(IDLE * 2);
  assert.equal(ledger.settled('start').length, 5);
});

test('the three colours at their edges: 39.9 green, 40 yellow, 50 yellow, 50.1 red; nothing left is red', () => {
  assert.equal(estimateTone(0.399), 'green');
  assert.equal(estimateTone(0.4), 'yellow');
  assert.equal(estimateTone(0.5), 'yellow');
  assert.equal(estimateTone(0.501), 'red');
  assert.equal(estimateTone(Infinity), 'red');
  const mk = (usd: number) => ({ ok: true as const, usd, n: 9, narrowed: false, scope: '' });
  assert.equal(estimateView(mk(39.9), 'start', 100).tone, 'green');
  assert.equal(estimateView(mk(40), 'start', 100).tone, 'yellow');
  assert.equal(estimateView(mk(50), 'start', 100).tone, 'yellow');
  assert.equal(estimateView(mk(50.1), 'start', 100).tone, 'red');
  assert.equal(estimateView(mk(1), 'start', 0).tone, 'red');
});

test('the line reads "Estimate $x · y% of the $z left", and a percentage never sits on the wrong side of an edge', () => {
  const v = estimateView({ ok: true, usd: 6.4, n: 14, narrowed: true, scope: 'billing-svc' }, 'start', 41.2);
  assert.equal(v.text, 'Estimate $6.40 · 16% of the $41.20 left');
  assert.equal(v.tone, 'green');
  assert.match(v.title, /Median of the last 14 pipeline runs in billing-svc: J\.O\.B\.S's own model calls plus the runs' chat turns.*\(code, no model call\)/);
  const edge = estimateView({ ok: true, usd: 39.7, n: 9, narrowed: false, scope: '' }, 'start', 100);
  assert.equal(edge.tone, 'green');
  assert.match(edge.text, /39\.7% of the \$100\.00 left/, 'shown with its decimal: "40%" green would read as a mistake');
  assert.equal(estimateView({ ok: true, usd: 5, n: 9, narrowed: false, scope: '' }, 'start', undefined).text, 'Estimate $5.00', 'no budget known: no percentage');
});

test('red warns and never blocks: the Start button stays enabled and still carries its estimate line', () => {
  const red = estimateView({ ok: true, usd: 30, n: 9, narrowed: false, scope: '' }, 'start', 41.2);
  assert.equal(red.tone, 'red');
  const start = { ...startViewOf('start'), estimate: { text: red.text, tone: red.tone, title: red.title } };
  assert.equal(start.disabled, false);
  const btn = renderStart(start);
  assert.ok(!/disabled/.test(btn), 'the button is not disabled');
  assert.match(btn, /data-act="start-click"/);
  const NOW = Date.parse('2026-10-18T12:00:00Z');
  const item = buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, tickets: [{ key: 'ABC-1', summary: 'Do a thing', status: 'To Do', assignee: null, reporter: 'rita', created: new Date(NOW - 86_400_000).toISOString(), recent: 'added', labels: ['refine-by-devs'] }] }).items[0]!;
  const html = renderFocus(buildFocus({ item, now: NOW, start }));
  assert.match(html, /<p class="startnote est tone-red"[^>]*>Estimate \$30\.00 · 73% of the \$41\.20 left<\/p>/);
  assert.ok(!/<button[^>]*start-click[^>]*disabled/.test(html));
  const grey = renderFocus(buildFocus({ item, now: NOW, start: { ...startViewOf('start'), estimate: { text: 'No estimate yet: 2 of 5 past pipeline runs recorded', tone: 'grey', title: 't' } } }));
  assert.match(grey, /<p class="startnote est tone-grey"[^>]*>No estimate yet: 2 of 5 past pipeline runs recorded<\/p>/);
});

// ---- no model call to estimate ----------------------------------------------------------------------------------------------------------------

test('NO model or LM API is called while estimating: a spy on fetch and a fake model layer both stay untouched', async () => {
  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls.push('fetch');
    throw new Error('no network call may estimate');
  }) as typeof fetch;
  const model = new Proxy({}, { get: (_t, p) => () => void calls.push(`model.${String(p)}`) });
  (globalThis as { __fakeModelLayer?: unknown }).__fakeModelLayer = model;
  try {
    const { ledger } = ledgerWith(Array.from({ length: 6 }, (_, i) => ({ kind: 'start' as const, key: `ABC-${i}`, scope: 'ABC', usd: 3 })));
    const source = new BudgetSourceService({ readPortal: async () => ({ ok: false, reason: 'unconfigured', message: 'x' }), own: () => ({ usedUsd: 10, capUsd: 50 }), logOnce: () => undefined });
    await source.refresh();
    const hub = new BudgetHub(ledger, source);
    for (const k of ['start', 'triage', 'review', 'refine', 'address', 'checks', 'touchup'] as const) hub.estimate(k, 'ABC');
    hub.plannerLines({ start: 'ABC' });
    hub.bar();
    hub.deliveryLines('ABC-1');
    assert.deepEqual(calls, [], 'nothing was called');
  } finally {
    globalThis.fetch = realFetch;
    delete (globalThis as { __fakeModelLayer?: unknown }).__fakeModelLayer;
  }
});

test('structure: the estimate code imports no model, chat, sidecar or LM module', () => {
  for (const f of ['spend.ts', 'hub.ts', 'source.ts']) {
    const text = fs.readFileSync(path.join(__dirname, f), 'utf8');
    const imports = [...text.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]!);
    for (const i of imports) assert.ok(!/models\/|chat\/|lmtools|sidecar|vscode|anthropic|openai/i.test(i), `${f} imports ${i}`);
  }
});

// ---- the recorded actuals ---------------------------------------------------------------------------------------------------------------------

test('actuals: each call is charged to the active run per step and model, and survives a restart (the local file)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-runs-'));
  let t = 5_000_000;
  const mk = () => new RunLedger({ store: fileRunStore(dir), idleMs: () => IDLE, now: () => t });
  const a = mk();
  a.begin('start', 'ABC-1', 'ABC');
  t += 1000;
  a.cost('research', 'sonnet-5.5', 90);
  t += 1000;
  a.cost('plan', 'opus', 140);
  t += 1000;
  a.cost('write', 'sonnet-5.5', 350);
  const sum = a.spentOn('abc-1');
  assert.equal(sum.usd, 5.8);
  assert.deepEqual(sum.steps, [{ name: 'write', usd: 3.5 }, { name: 'plan', usd: 1.4 }, { name: 'research', usd: 0.9 }]);
  assert.deepEqual(sum.models, [{ name: 'sonnet-5.5', usd: 4.4 }, { name: 'opus', usd: 1.4 }]);
  assert.equal(spendLine(sum), 'Spent $5.80: Write $3.50 · Plan $1.40 · Research $0.90');
  assert.equal(mk().spentOn('ABC-1').usd, 5.8, 'a new ledger over the same file reads it back');
});

test('a call with no active run is not charged to anyone, and a run that went idle stops taking calls', () => {
  let t = 1_000;
  const l = new RunLedger({ store: memoryRunStore(), idleMs: () => IDLE, now: () => t });
  assert.equal(l.cost('chat', 'm', 10), undefined);
  const id = l.begin('review', 'PR-1', 'r');
  t += 1000;
  assert.equal(l.cost('review', 'm', 10), id);
  t += IDLE + 1;
  assert.equal(l.cost('chat', 'm', 10), undefined, 'idle: the next call is not this run\'s');
  const id2 = l.begin('start', 'ABC-2', 'ABC');
  t += 10;
  assert.equal(l.cost('plan', 'm', 10), id2, 'the most recently begun active run takes it');
});

test('scope: a review is narrowed by its repo, anything else by the Jira project of its key', () => {
  assert.equal(scopeOf('review', 'ABC-1', 'h/acme/billing-svc'), 'h/acme/billing-svc');
  assert.equal(scopeOf('start', 'abc-12'), 'ABC');
  assert.equal(scopeOf('triage', 'INC0012345'), '');
  assert.equal(scopeOf('review', 'PR-7'), 'PR');
});

test('delivery: Move to PR or Closed sums the ticket into a local record and ONE Activity line; no spend means no line', () => {
  let t = 9_000_000;
  const ledger = new RunLedger({ store: memoryRunStore(), idleMs: () => IDLE, now: () => t });
  const store = memoryDeliveryStore();
  const source = new BudgetSourceService({ readPortal: async () => ({ ok: false, reason: 'unconfigured', message: 'x' }), own: () => ({ usedUsd: 0, capUsd: undefined }), logOnce: () => undefined });
  const hub = new BudgetHub(ledger, source, store, () => t);
  assert.equal(hub.deliver('ABC-1', 'pr'), undefined, 'nothing spent: nothing recorded');
  hub.begin('start', 'ABC-1');
  t += 1000;
  ledger.cost('research', 'm', 90);
  ledger.cost('plan', 'm', 140);
  const rec = hub.deliver('ABC-1', 'pr')!;
  assert.equal(rec.line, 'Spent $2.30: Plan $1.40 · Research $0.90');
  assert.equal(store.rows.length, 1);
  assert.deepEqual(hub.deliveryLines('abc-1'), [{ at: t, text: 'Spent $2.30: Plan $1.40 · Research $0.90' }]);
});

test('the Planner may READ the budget left and every kind\'s estimate; the lines say they are computed by code', () => {
  const { ledger } = ledgerWith(Array.from({ length: 5 }, (_, i) => ({ kind: 'review' as const, key: `ABC-${i}`, scope: 'ABC', usd: 5 })));
  const source = new BudgetSourceService({ readPortal: async () => ({ ok: true, budget: { limit: 150, consumed: 108.8, remaining: 41.2, fetchedAt: 1 } }), own: () => ({ usedUsd: 0, capUsd: undefined }), logOnce: () => undefined });
  const hub = new BudgetHub(ledger, source);
  return source.refresh().then(() => {
    const lines = hub.plannerLines({ review: 'ABC' });
    assert.match(lines[0]!, /^Budget left: \$41\.20 of \$150\.00 \(developer portal\)/);
    assert.ok(lines.some((l) => /^Estimate, review: Estimate \$5\.00 · 12% of the \$41\.20 left/.test(l)));
    assert.ok(lines.some((l) => /^Estimate, start: No estimate yet: 0 of 5 delivered tickets recorded/.test(l)), 'a Start is estimated per delivered ticket');
    assert.ok(lines.every((l, n) => n === 0 || /read-only for you/.test(l)));
  });
});

// ---- runs that bypass jobs.dispatchInChat are recorded too, and never twice -------------------------------------------

test('M5b: a direct or autonomous start is recorded once; the dispatch that began it already is reused, not doubled', () => {
  const { ledger, advance } = ledgerWith([]);
  const a = ledger.beginOnce('start', 'ABC-1', 'ABC');
  assert.equal(ledger.beginOnce('start', 'abc-1', 'ABC'), a, 'the same key (any case) while the run is live is the same run');
  assert.equal(ledger.spentOn('ABC-1').key, 'ABC-1');
  assert.notEqual(ledger.beginOnce('start', 'ABC-2', 'ABC'), a, 'another ticket is another run');
  assert.notEqual(ledger.beginOnce('refine', 'ABC-1', 'ABC'), a, 'another kind is another run');
  advance(IDLE + 5000);
  assert.notEqual(ledger.beginOnce('start', 'ABC-1', 'ABC'), a, 'once the first has gone idle a new start is a new run');
});

test('M5b: a review begun by the dispatch is reused by the direct draft (the PR has no ticket key to match); without one it is recorded', () => {
  const { ledger } = ledgerWith([]);
  const dispatched = ledger.begin('review', 'ABC-1', 'acme/api');
  assert.equal(ledger.beginOnce('review', 'acme/api#7', 'acme/api', true), dispatched);
  const { ledger: other } = ledgerWith([]);
  const direct = other.beginOnce('review', 'acme/api#7', 'acme/api', true);
  other.cost('review', 'sonnet', 100);
  assert.equal(other.spentOn('acme/api#7').usd > 0, true, 'a direct draft collects its cost');
  assert.ok(direct);
});

test('M5b: the hub records a bypassing run once, and the model calls charged to it are collected', () => {
  const t = 1_000_000;
  const ledger = new RunLedger({ store: memoryRunStore(), idleMs: () => IDLE, now: () => t });
  const source = new BudgetSourceService({ readPortal: async () => ({ ok: false, reason: 'unconfigured', message: 'x' }), own: () => ({ usedUsd: 0, capUsd: undefined }), logOnce: () => undefined });
  const hub = new BudgetHub(ledger, source, memoryDeliveryStore(), () => t);
  const id = hub.beginOnce('start', 'ABC-9');
  assert.ok(id);
  assert.equal(hub.beginOnce('start', 'ABC-9'), id);
  ledger.cost('research', 'sonnet', 50);
  assert.ok(hub.spentOn('ABC-9').usd > 0);
});

test("A run's cost includes what its ticket's chats spent after it began (baseline at begin); the chat's past is never charged", () => {
  let t = 1_000_000;
  let chats: number | undefined = 400;
  const store = memoryRunStore();
  const mk = () => new RunLedger({ store, idleMs: () => IDLE, now: () => t, chatCredits: () => chats });
  const ledger = mk();
  const a = ledger.begin('start', 'ABC-1', 'repo');
  chats = 550;
  t += 60_000;
  ledger.sampleChats();
  assert.deepEqual(ledger.all().find((r) => r.id === a)!.costs.map((c) => [c.step, Math.round(c.usd * 100) / 100]), [[CHAT_STEP, 1.5]]);
  // A failed read changes nothing; a shrunk chat only moves the baseline (its growth after that is charged once).
  chats = undefined;
  ledger.sampleChats();
  chats = 100;
  ledger.sampleChats();
  chats = 130;
  ledger.sampleChats();
  assert.equal(Math.round(ledger.total(ledger.all().find((r) => r.id === a)!) * 100) / 100, 1.8);
  // Growth between runs goes to the run it happened in; then the next run counts from there. The baseline survives a reload.
  chats = 200;
  t += 3_600_000;
  const b = mk().begin('review', 'ABC-1', 'repo');
  const again = mk();
  assert.equal(Math.round(again.total(again.all().find((r) => r.id === a)!) * 100) / 100, 2.5);
  chats = 260;
  again.sampleChats();
  assert.equal(Math.round(again.total(again.all().find((r) => r.id === b)!) * 100) / 100, 0.6);
  assert.equal(jobsOwnUsd(again.spentOn('ABC-1')), 0);
});

test('A ticket with no baseline (its runs began before chats were counted) is never sampled', () => {
  const store = memoryRunStore();
  new RunLedger({ store, idleMs: () => IDLE }).begin('start', 'ABC-2', '');
  const ledger = new RunLedger({ store, idleMs: () => IDLE, chatCredits: () => 9000 });
  ledger.sampleChats();
  assert.equal(ledger.spentOn('ABC-2').usd, 0);
});

test('A Start is the median cost of delivered tickets (every run and chat to the PR), less what this ticket spent; runs from before the chats were counted do not pull estimates down', () => {
  const rec = (key: string, at: number, usd: number, step: 'pr' | 'closed' = 'pr', chat = true) => ({ key, at, step, usd, steps: chat ? [{ name: 'chat', usd: usd / 2 }, { name: 'development', usd: usd / 2 }] : [{ name: 'development', usd }], models: [], line: '' });
  const costs = deliveredTicketCosts([rec('ABC-1', 1, 3.3), rec('ABC-1', 2, 5.1, 'closed'), rec('ABC-2', 3, 3.8), rec('ABC-3', 4, 2.7, 'closed'), rec('ABC-4', 5, 5.6), rec('ABC-5', 6, 16.3), rec('ABC-6', 7, 0.8, 'pr', false)]);
  assert.deepEqual(costs, [3.3, 3.8, 2.7, 5.6, 16.3], 'the first delivery of each ticket (its PR), only with the chats counted');
  const { ledger } = ledgerWith([]);
  const e = estimateFor(ledger, 'start', 'ABC', costs, 1.2);
  assert.deepEqual(e, { ok: true, usd: 2.6, n: 5, narrowed: false, scope: '', perTicket: true, spent: 1.2 });
  assert.equal(estimateView(e, 'start', 1242.15).text, 'Estimate $2.60 more ($1.20 spent) · 0% of the $1242.15 left');
  assert.equal(estimateView(estimateFor(ledger, 'start', 'ABC', costs.slice(0, 3)), 'start', 100).text, 'No estimate yet: 3 of 5 delivered tickets recorded');
});

test('two windows on one storage charge a ticket\'s chat turns once', () => {
  const store = memoryRunStore();
  let chats = 100;
  let t = 1_000;
  const mk = () => new RunLedger({ store, idleMs: () => IDLE, now: () => t, chatCredits: () => chats });
  const one = mk();
  one.begin('start', 'ABC-1', 'api');
  const two = mk();
  chats = 150;
  t += 1_000;
  one.sampleChats();
  two.sampleChats();
  chats = 160;
  two.sampleChats();
  one.sampleChats();
  const usd = mk().all().flatMap((r) => r.costs).filter((c) => c.step === 'chat').reduce((a, c) => a + c.usd, 0);
  assert.equal(Math.round((usd / USD_PER_CREDIT) * 100) / 100, 60);
});
