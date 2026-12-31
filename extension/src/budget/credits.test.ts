// Item 2: the credit budget. The formula per model (and Grok's tier above 200K), the unknown-model rule, the caps (warn at 80%,
// stop at 100% for the day, the month and the run), the call refused with nothing sent, the latch that stays until resume, the summary
// and the credit lines. Real objects over injected clocks and fake ports; nothing here mirrors the implementation's own arithmetic:
// the expected numbers are worked by hand from the published rates (research, 2026-10-14).

import '../testEnv.js';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, test } from 'node:test';
import { ProbeBook } from '../models/roles.js';
import { RoutedLmProvider } from '../models/routing.js';
import { setTunableSource } from '../resilience/tunables.js';
import { forTicket } from '../projects/projects.js';
import { RunLedger, memoryRunStore } from './spend.js';
import {
  CreditCapError,
  CreditLedger,
  CreditService,
  creditHook,
  creditLines,
  creditsFor,
  currentCreditsSummary,
  describeBreach,
  resolveRates,
  setCreditService,
  type CreditBreach,
  type CreditCaps,
  type CreditRow,
  type CreditScope,
  type UserRates,
} from './credits.js';
import { DEFAULT_RATE_TABLE, estimateTokens } from './creditTable.js';

afterEach(() => {
  setTunableSource(undefined);
  setCreditService(undefined);
});

const NOW = Date.UTC(2026, 9, 14, 12, 0, 0);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** A call whose credits are easy to work by hand: only output tokens on Sonnet's $10 / 1M rate, so 1,000 tokens = 1 credit. */
const credits = (n: number) => ({ inputTokens: 0, outputTokens: n * 1000 });

function row(over: Partial<CreditRow> & { at: number; credits: number }): CreditRow {
  return { role: 'chat', model: 'claude-sonnet-5.5', inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, rates: 'sonnet', estimated: true, ...over };
}

interface Rig {
  svc: CreditService;
  ledger: CreditLedger;
  clock: { t: number };
  warns: [CreditScope, number, number][];
  reports: [CreditBreach, string | undefined][];
  stops: string[];
  caps: CreditCaps;
  /** `jobs.budget.enforce`, read per call like the setting. */
  enforce: boolean;
}

function rig(caps: Partial<CreditCaps> = {}, opts: { storage?: string; user?: UserRates; killFails?: boolean } = {}): Rig {
  const clock = { t: NOW };
  const ledger = new CreditLedger(opts.storage, () => clock.t);
  const r: Rig = { clock, ledger, warns: [], reports: [], stops: [], enforce: true, caps: { perDay: 0, perMonth: 0, perRun: 0, ...caps }, svc: undefined as unknown as CreditService };
  r.svc = new CreditService({
    ledger,
    caps: () => r.caps,
    userRates: () => opts.user,
    enforce: () => r.enforce,
    warn: (scope, used, limit) => void r.warns.push([scope, used, limit]),
    report: (b, role) => void r.reports.push([b, role]),
    kill: {
      stopAll: async (reason) => {
        r.stops.push(reason);
        if (opts.killFails) throw new Error('sidecar gone');
      },
    },
    now: () => clock.t,
  });
  return r;
}

// ---- the formula ------------------------------------------------------------------------------------------------

test('a call costs 100 x (uncached x r_in + cached x r_cached + out x r_out) / 1M, per model family', () => {
  // The research example: 40K input (30K cached) and 3K output.
  const t = { inputTokens: 40_000, cachedInputTokens: 30_000, outputTokens: 3_000 };
  assert.equal(creditsFor(resolveRates('claude-sonnet-5.5'), t), 5.3);
  assert.equal(creditsFor(resolveRates('claude-haiku-4.5'), t), 2.8);
  assert.equal(creditsFor(resolveRates('grok-4.7'), t), 5.3);
  // Other splits, worked by hand: Sonnet, 1M uncached input is $2 = 200 credits; 1M output is $10 = 1000 credits; 1M cached is $0.10 = 10.
  assert.equal(creditsFor(resolveRates('sonnet'), { inputTokens: 1_000_000, outputTokens: 0 }), 200);
  assert.equal(creditsFor(resolveRates('sonnet'), { inputTokens: 0, outputTokens: 1_000_000 }), 1000);
  assert.equal(creditsFor(resolveRates('sonnet'), { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 0 }), 10);
  assert.equal(creditsFor(resolveRates('haiku'), { inputTokens: 1_000_000, outputTokens: 1_000_000 }), 600);
  assert.equal(creditsFor(resolveRates('grok-4.6'), { inputTokens: 100_000, outputTokens: 100_000 }), 80); // under 200K: $0.20 + $0.60
});

test('the model is matched by family fragment, any case, in an id or a name', () => {
  assert.equal(resolveRates('Claude-HAIKU-4.5').source, 'haiku');
  assert.equal(resolveRates('copilot/grok-4.7-fast').source, 'grok');
  assert.equal(resolveRates('claude-sonnet-5.5').source, 'sonnet');
});

test('Grok bills at its long-context rates when the input is over 200K, not at exactly 200K', () => {
  const grok = resolveRates('grok-4.7');
  // At the threshold: base rates. 200,000 x $2 = $0.40 = 40 credits.
  assert.equal(creditsFor(grok, { inputTokens: 200_000, outputTokens: 0 }), 40);
  // One token over: the whole call is billed at 4.00 / 1.00 / 12.00. 250K in + 1K out = 250,000 x 4 + 1,000 x 12 = 1,012,000 -> 101.2.
  assert.equal(creditsFor(grok, { inputTokens: 250_000, outputTokens: 1_000 }), 101.2);
  assert.ok(creditsFor(grok, { inputTokens: 200_001, outputTokens: 0 }) > creditsFor(grok, { inputTokens: 200_000, outputTokens: 0 }) * 1.9);
  // The long tier's cached rate (1.00) applies to cached input too: 300K in, 100K cached, no output = (200K x 4 + 100K x 1) / 1M x 100 = 90.
  assert.equal(creditsFor(grok, { inputTokens: 300_000, cachedInputTokens: 100_000, outputTokens: 0 }), 90);
  // Models without a tier never switch.
  assert.equal(creditsFor(resolveRates('sonnet'), { inputTokens: 250_000, outputTokens: 0 }), 50);
});

test('cached input is clamped to the input and negative counts cost nothing', () => {
  const sonnet = resolveRates('sonnet');
  assert.equal(creditsFor(sonnet, { inputTokens: 1_000, cachedInputTokens: 5_000, outputTokens: 0 }), creditsFor(sonnet, { inputTokens: 1_000, cachedInputTokens: 1_000, outputTokens: 0 }));
  assert.equal(creditsFor(sonnet, { inputTokens: 1_000, cachedInputTokens: -50, outputTokens: -9 }), creditsFor(sonnet, { inputTokens: 1_000, outputTokens: 0 }));
});

test('an unknown model is billed at the dearest rates listed, so it is never under-counted', () => {
  for (const m of ['mystery-model-9', 'gpt-9', '', undefined]) {
    const r = resolveRates(m);
    assert.equal(r.source, 'other', `model ${String(m)}`);
    assert.deepEqual(r.rates, { input: 4, cachedInput: 1, output: 20 }, `model ${String(m)}`);
  }
  // 10K uncached x $4 + 30K cached x $1 + 3K out x $20 = $0.13.
  assert.equal(creditsFor(resolveRates('mystery'), { inputTokens: 40_000, cachedInputTokens: 30_000, outputTokens: 3_000 }), 13);
  // Never cheaper than any listed model, in any column, under or over a long-context threshold.
  const sizes = [40_000, 250_000];
  for (const row of DEFAULT_RATE_TABLE) {
    for (const inputTokens of sizes) {
      for (const t of [{ inputTokens, outputTokens: 0 }, { inputTokens, cachedInputTokens: inputTokens, outputTokens: 0 }, { inputTokens: 0, outputTokens: inputTokens }]) {
        assert.ok(creditsFor(resolveRates('mystery'), t) >= creditsFor(resolveRates(row.match[0] ?? 'zzz'), t) - 1e-9, `${row.id} ${JSON.stringify(t)}`);
      }
    }
  }
});

test('each model id or name finds its own row: Opus, Haiku 5.5 and Haiku 4.5', () => {
  assert.equal(resolveRates('claude-opus-5.5').source, 'opus');
  assert.equal(resolveRates('Claude Opus 5.5').source, 'opus');
  for (const m of ['claude-haiku-5.5', 'Claude Haiku 5.5', 'claude-haiku-5-5']) assert.equal(resolveRates(m).source, 'haiku55', m);
  for (const m of ['claude-haiku-4.5', 'Claude Haiku 4.5']) assert.equal(resolveRates(m).source, 'haiku', m);
  // Haiku 5.5: 100K in x $0.10 = 1 credit; one token more bills the whole call at $0.50.
  const h = resolveRates('claude-haiku-5.5');
  assert.equal(creditsFor(h, { inputTokens: 100_000, outputTokens: 0 }), 1);
  assert.equal(creditsFor(h, { inputTokens: 200_000, outputTokens: 10_000 }), 12.5);
  assert.equal(creditsFor(h, { inputTokens: 200_000, cachedInputTokens: 200_000, outputTokens: 0 }), 1);
});

test('a cap counts an Opus call double a Sonnet call of the same size', () => {
  const t = { inputTokens: 100_000, outputTokens: 10_000 };
  const sonnet = rig({ perDay: 50 });
  sonnet.svc.record('development', 'claude-sonnet-5.5', t);
  assert.equal(sonnet.ledger.used('day'), 30);
  assert.equal(sonnet.svc.check(), undefined);
  const opus = rig({ perDay: 50 });
  opus.svc.record('development', 'claude-opus-5.5', t);
  assert.equal(opus.ledger.used('day'), 60);
  assert.equal(opus.svc.check()?.scope, 'day');
});

test('rates are read from the tunables at call time, never written into the logic', () => {
  const t = { inputTokens: 1_000_000, outputTokens: 0 };
  assert.equal(creditsFor(resolveRates('sonnet'), t), 200);
  setTunableSource((key) => (key === 'budget.rate.sonnet.input' ? 300 : undefined)); // cents per 1M: $3.00
  assert.equal(creditsFor(resolveRates('sonnet'), t), 300);
  setTunableSource(undefined);
  assert.equal(creditsFor(resolveRates('sonnet'), t), 200);
  // The Grok threshold is a tunable too.
  setTunableSource((key) => (key === 'budget.rate.grok.long.aboveTokens' ? 1_000 : undefined));
  assert.ok(creditsFor(resolveRates('grok'), { inputTokens: 5_000, outputTokens: 0 }) > creditsFor(resolveRates('grok'), { inputTokens: 1_000, outputTokens: 0 }) * 4);
});

test('jobs.budget.rates wins over the table: the longest matching key, valid numbers only, the rest from the table', () => {
  const user: UserRates = { sonnet: { input: 3 }, 'claude-sonnet-5.5': { output: 20, cachedInput: -1 }, haiku: { input: Number.NaN, output: 7 } };
  const exact = resolveRates('claude-sonnet-5.5', user);
  assert.match(exact.source, /claude-sonnet-5\.5/);
  assert.deepEqual(exact.rates, { input: 2, cachedInput: 0.1, output: 20 }); // the longer key won; -1 is not a rate; input is the table's
  const short = resolveRates('sonnet-preview', user);
  assert.deepEqual(short.rates, { input: 3, cachedInput: 0.1, output: 10 });
  assert.deepEqual(resolveRates('claude-haiku-4.5', user).rates, { input: 1, cachedInput: 0.1, output: 7 }); // NaN ignored
  assert.equal(resolveRates('grok-4.7', user).source, 'grok'); // no key matches
  // A user long-context tier replaces the table's.
  const lc = resolveRates('grok-4.7', { grok: { longContext: { aboveTokens: 10, input: 9 } } });
  assert.equal(lc.longContext?.aboveTokens, 10);
  assert.equal(lc.longContext?.input, 9);
  assert.equal(lc.longContext?.output, 6); // falls back to the base output rate
});

test('estimateTokens is chars / 4 rounded up', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcd'), 1);
  assert.equal(estimateTokens('abcde'), 2);
  assert.equal(estimateTokens('x'.repeat(4001)), 1001);
});

// ---- recording and the ledger -----------------------------------------------------------------------------------

test('record() writes one row per call with the credits, the exact model id and the rate row used', () => {
  const r = rig();
  const a = r.svc.record('summarize', 'grok-4.7-id', { inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 1_000 });
  assert.equal(a.credits, 2.6); // 10K in at $2 + 1K out at $6 = $0.026
  assert.equal(a.model, 'grok-4.7-id');
  assert.equal(a.rates, 'grok');
  assert.equal(a.estimated, true);
  const b = r.svc.record('chat', undefined, credits(2));
  assert.equal(b.model, 'unknown');
  assert.equal(b.rates, 'other');
  const day = r.ledger.breakdown('day');
  assert.deepEqual(Object.keys(day.byRole).sort(), ['chat', 'summarize']);
  assert.equal(day.byRole.chat?.calls, 1);
  assert.equal(day.byModel.unknown?.credits, 4); // 2K out on the `other` row's $20
});

test('a ledger that cannot write keeps counting in memory, and record() never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-credits-'));
  try {
    // The storage path is a FILE, so the folder cannot be made; the call still counts.
    const blocker = path.join(dir, 'file');
    fs.writeFileSync(blocker, 'x');
    const r = rig({ perDay: 100 }, { storage: path.join(blocker, 'sub') });
    r.svc.record('chat', 'claude-sonnet-5.5', credits(10));
    assert.equal(r.ledger.used('day'), 10);
    const broken = new CreditService({ ledger: { record: () => { throw new Error('disk'); } } as unknown as CreditLedger, caps: () => ({ perDay: 0, perMonth: 0, perRun: 0 }), userRates: () => undefined });
    assert.doesNotThrow(() => broken.record('chat', 'x', credits(1)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the ledger survives a restart: this month is read back, last month and damaged lines are not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-credits-'));
  try {
    const file = path.join(dir, 'credits.jsonl');
    const lines = [
      JSON.stringify(row({ at: NOW - 40 * DAY, credits: 999 })), // September
      'not json at all',
      JSON.stringify({ at: 'x', credits: 'y' }),
      JSON.stringify(row({ at: NOW - 2 * DAY, credits: 7 })),
      JSON.stringify(row({ at: NOW - 5 * MIN, credits: 3 })),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    const ledger = new CreditLedger(dir, () => NOW);
    assert.equal(ledger.used('month'), 10);
    assert.equal(ledger.used('day'), 3);
    ledger.record(row({ at: NOW, credits: 1 }));
    assert.equal(new CreditLedger(dir, () => NOW).used('month'), 11); // the new row reached the file
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a run is the calls since the last idle gap, and an old run is over', () => {
  const r = rig();
  r.ledger.record(row({ at: NOW - 30 * MIN, credits: 5 }));
  r.ledger.record(row({ at: NOW - 12 * MIN, credits: 2 }));
  r.ledger.record(row({ at: NOW - 5 * MIN, credits: 1 }));
  assert.equal(r.ledger.used('run'), 3, 'a 7 minute gap is inside the run; the 18 minute gap before it is not');
  r.clock.t = NOW + 30 * MIN;
  assert.equal(r.ledger.used('run'), 0, 'the last call is older than the idle gap: no run is going');
  assert.equal(r.ledger.used('month'), 8);
});

// ---- the caps: warn at 80%, stop at 100% ------------------------------------------------------------------------

for (const scope of ['day', 'month', 'run'] as const) {
  test(`${scope}: nothing under 80%, one warning at 80%, a stop at 100%`, () => {
    const caps = { day: { perDay: 100 }, month: { perMonth: 100 }, run: { perRun: 100 } }[scope];
    const r = rig(caps);
    r.svc.record('chat', 'claude-sonnet-5.5', credits(79.9));
    assert.equal(r.svc.check(), undefined);
    assert.deepEqual(r.warns, [], '79.9% is not yet a warning');
    r.svc.record('chat', 'claude-sonnet-5.5', credits(0.1));
    assert.equal(r.svc.check(), undefined);
    assert.deepEqual(r.warns, [[scope, 80, 100]]);
    assert.equal(r.svc.check(), undefined);
    assert.equal(r.warns.length, 1, 'the warning is raised once per scope and period, not on every call');
    r.svc.record('chat', 'claude-sonnet-5.5', credits(19.9));
    assert.equal(r.svc.check(), undefined, '99.9% still goes through');
    r.svc.record('chat', 'claude-sonnet-5.5', credits(0.1));
    assert.deepEqual(r.svc.check(), { scope, limit: 100, used: 100 });
  });
}

test('exactly at the cap stops, one under does not, and a cap of 0 is no cap', () => {
  const r = rig({ perDay: 10 });
  r.svc.record('chat', 'claude-sonnet-5.5', credits(9.99));
  assert.equal(r.svc.check(), undefined);
  r.svc.record('chat', 'claude-sonnet-5.5', credits(0.01));
  assert.equal(r.svc.check()?.scope, 'day');
  const none = rig({ perDay: 0, perMonth: 0, perRun: 0 });
  none.svc.record('chat', 'claude-sonnet-5.5', credits(1_000_000));
  assert.equal(none.svc.check(), undefined);
  assert.deepEqual(none.warns, []);
});

test('the run cap is checked first, then the day, then the month', () => {
  const r = rig({ perRun: 10, perDay: 10, perMonth: 10 });
  r.svc.record('chat', 'claude-sonnet-5.5', credits(10));
  assert.equal(r.svc.check()?.scope, 'run');
  r.clock.t = NOW + 30 * MIN; // the run ends; the day cap still holds
  assert.equal(r.svc.check()?.scope, 'day');
  r.clock.t = NOW + 2 * DAY; // the day rolls over; the month cap still holds
  assert.equal(r.svc.check()?.scope, 'month');
});

test('the warn and stop shares are tunables', () => {
  setTunableSource((k) => (k === 'budget.credit.warnPct' ? 50 : k === 'budget.credit.stopPct' ? 150 : undefined));
  const r = rig({ perDay: 100 });
  r.svc.record('chat', 'claude-sonnet-5.5', credits(50));
  assert.equal(r.svc.check(), undefined);
  assert.deepEqual(r.warns, [['day', 50, 100]]);
  r.svc.record('chat', 'claude-sonnet-5.5', credits(99));
  assert.equal(r.svc.check(), undefined, '149% is under a 150% stop');
  r.svc.record('chat', 'claude-sonnet-5.5', credits(1));
  assert.deepEqual(r.svc.check(), { scope: 'day', limit: 150, used: 150 });
});

test('a warning that throws never blocks the call', () => {
  const r = rig({ perDay: 10 });
  const svc = new CreditService({ ledger: r.ledger, caps: () => r.caps, userRates: () => undefined, warn: () => { throw new Error('toast'); }, now: () => r.clock.t });
  svc.record('chat', 'claude-sonnet-5.5', credits(8));
  assert.doesNotThrow(() => svc.check());
});

test('a new day warns again; the same day does not', () => {
  const r = rig({ perDay: 100 });
  r.svc.record('chat', 'claude-sonnet-5.5', credits(85));
  r.svc.check();
  r.svc.check();
  assert.equal(r.warns.length, 1);
  r.clock.t = NOW + DAY; // the rows are yesterday's: 0 used today
  r.svc.check();
  assert.equal(r.warns.length, 1);
  r.svc.record('chat', 'claude-sonnet-5.5', credits(85));
  r.svc.check();
  assert.equal(r.warns.length, 2);
});

// ---- the call refused with nothing sent; the latch --------------------------------------------------------------

test('at a cap the call is refused BEFORE anything is sent: the model is never reached, a report is written, running work is stopped', async () => {
  const r = rig({ perDay: 10 });
  setCreditService(r.svc);
  r.svc.record('chat', 'claude-sonnet-5.5', credits(10));
  const sent: string[] = [];
  const provider = new RoutedLmProvider({
    lm: { list: async () => [{ id: 'haiku-id', family: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', send: async (p: string) => (sent.push(p), 'answer') }], pick: async () => undefined },
    settings: { wanted: () => undefined },
    decide: { askMissing: async () => 'stop' },
    book: new ProbeBook(() => NOW),
    credits: creditHook,
    log: () => undefined,
  });
  await assert.rejects(provider.requestCompletion({ prompt: 'secret prompt', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' }), (e: unknown) => {
    assert.ok(e instanceof CreditCapError);
    assert.deepEqual(e.breach, { scope: 'day', limit: 10, used: 10 });
    assert.match(e.message, /per-day cap of 10 credits reached \(10 used\)\. Nothing was sent/);
    return true;
  });
  assert.deepEqual(sent, [], 'nothing reached the model');
  assert.equal(r.reports.length, 1);
  assert.equal(r.reports[0]![1], 'light');
  assert.equal(r.stops.length, 1);
  assert.match(r.stops[0]!, /per-day cap of 10 credits reached/);
  // A refusal loop does not pile up reports or stops, and every attempt is still refused.
  for (let i = 0; i < 3; i++) await assert.rejects(provider.requestCompletion({ prompt: 'again', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' }), CreditCapError);
  assert.deepEqual(sent, []);
  assert.equal(r.reports.length, 1);
  assert.equal(r.stops.length, 1);
});

test('under the cap the call goes through and its credits are recorded from the counted tokens', async () => {
  const r = rig({ perDay: 100 });
  setCreditService(r.svc);
  const provider = new RoutedLmProvider({
    lm: {
      list: async () => [{ id: 'haiku-id', family: 'claude-haiku-4.5', name: 'Haiku', send: async () => 'out', countTokens: async (t: string) => (t === 'in' ? 1_000_000 : 500_000) }],
      pick: async () => undefined,
    },
    settings: { wanted: () => undefined },
    decide: { askMissing: async () => 'stop' },
    book: new ProbeBook(() => NOW),
    credits: creditHook,
    log: () => undefined,
  });
  await provider.requestCompletion({ prompt: 'in', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' });
  // Haiku: 1M input at $1 = 100 credits, 500K output at $5/M = 250 credits.
  assert.equal(r.ledger.used('day'), 350);
  assert.equal(r.ledger.breakdown('day').byRole.light?.calls, 1);
});

test('the latch: the stop is sent once per scope and period, never undone by the budget, and a failed stop does not lift the refusal', async () => {
  const r = rig({ perDay: 10, perMonth: 1000 }, { killFails: true });
  r.svc.record('chat', 'claude-sonnet-5.5', credits(10));
  const day: CreditBreach = r.svc.check()!;
  await r.svc.act(day, 'chat');
  await r.svc.act(day, 'chat');
  assert.equal(r.stops.length, 1, 'once per scope and period');
  assert.equal(r.reports.length, 1);
  // The stop failed (the sidecar was gone); the call is still refused on the next check.
  assert.equal(r.svc.check()?.scope, 'day');
  // The day rolls over: the day cap is no longer reached, yet the budget never sends a resume: only a person resumes.
  r.clock.t = NOW + DAY;
  assert.equal(r.svc.check(), undefined);
  assert.equal(r.stops.length, 1);
  // A different scope acts on its own.
  r.caps = { perDay: 0, perMonth: 1000, perRun: 0 };
  r.svc.record('chat', 'claude-sonnet-5.5', credits(1000));
  const month = r.svc.check()!;
  assert.equal(month.scope, 'month');
  await r.svc.act(month, 'chat');
  assert.equal(r.stops.length, 2);
  // The next day of the same month: the month stop was already sent for this period.
  r.clock.t = NOW + 2 * DAY;
  await r.svc.act(r.svc.check()!, 'chat');
  assert.equal(r.stops.length, 2);
});

test('The per-run cap refuses that run\'s calls and writes its report, but does not latch the kill switch for everything else', async () => {
  const r = rig({ perRun: 40, perDay: 1000, perMonth: 3000 });
  r.svc.record('development', 'claude-sonnet-5.5', credits(41));
  const breach = r.svc.check()!;
  assert.equal(breach.scope, 'run');
  await r.svc.act(breach, 'development');
  assert.equal(r.reports.length, 1, 'the report is written');
  assert.deepEqual(r.stops, [], 'no Stop all: only the run is refused');
});

test('a report that throws never stops the stop', async () => {
  const r = rig({ perDay: 1 });
  const stops: string[] = [];
  const svc = new CreditService({ ledger: r.ledger, caps: () => r.caps, userRates: () => undefined, report: () => { throw new Error('disk full'); }, kill: { stopAll: async (m) => void stops.push(m) }, now: () => r.clock.t });
  svc.record('chat', 'claude-sonnet-5.5', credits(1));
  await svc.act(svc.check()!, 'chat');
  assert.equal(stops.length, 1);
});

test('creditHook does nothing until a budget is started, and the guard is a no-op without one', async () => {
  await creditHook.guard('chat');
  creditHook.record('chat', 'm', credits(1));
  assert.deepEqual(currentCreditsSummary(), { usedToday: 0, capDay: undefined, usedMonth: 0, capMonth: undefined });
});

// ---- the summary and the credit lines ---------------------------------------------------------------------------

test('creditsSummary: used today and this month with the caps, and a cap of 0 reads as no cap', () => {
  const r = rig({ perDay: 140, perMonth: 0 });
  setCreditService(r.svc);
  r.ledger.record(row({ at: NOW - 3 * DAY, credits: 20 }));
  r.ledger.record(row({ at: NOW - 60 * MIN, credits: 5.5 }));
  assert.deepEqual(currentCreditsSummary(), { usedToday: 5.5, capDay: 140, usedMonth: 25.5, capMonth: undefined });
  r.caps = { perDay: 0, perMonth: 3000, perRun: 0 };
  assert.deepEqual(currentCreditsSummary(), { usedToday: 5.5, capDay: undefined, usedMonth: 25.5, capMonth: 3000 });
});

test('creditLines: used and remaining per period, per role and model, and the level near 80% and at the cap', () => {
  const r = rig({ perDay: 100, perMonth: 3000, perRun: 0 });
  r.svc.record('summarize', 'gemini-x', credits(5)); // unknown: $20 out, so 5K tokens are 10 credits
  r.svc.record('chat', 'claude-sonnet-5.5', credits(20));
  r.svc.record('chat', 'claude-sonnet-5.5', credits(20));
  let v = creditLines(r.svc);
  assert.equal(v.level, 'ok');
  assert.ok(v.lines.includes('Credits today: 50 of 100, 50 remaining'));
  assert.ok(v.lines.includes('Credits this month: 50 of 3000, 2950 remaining'));
  assert.ok(v.lines.includes('Credits this run: 50 (no cap)'));
  assert.ok(v.lines.includes('Credits by role today: chat 40 (2 calls), summarize 10 (1 call)'));
  assert.ok(v.lines.includes('Credits by model today: claude-sonnet-5.5 40 (2 calls), gemini-x 10 (1 call)'));
  r.svc.record('chat', 'claude-sonnet-5.5', credits(30));
  assert.equal(creditLines(r.svc).level, 'near');
  r.svc.record('chat', 'claude-sonnet-5.5', credits(20));
  v = creditLines(r.svc);
  assert.equal(v.level, 'breached');
  assert.ok(v.lines.includes('Credits today: 100 of 100, 0 remaining'));
  assert.match(v.lines.at(-1)!, /estimates.*unverified until the first run at work/);
});

test('describeBreach names the scope in words', () => {
  assert.match(describeBreach({ scope: 'run', limit: 40, used: 40.123 }), /per-run cap of 40 credits reached \(40\.12 used\)/);
  assert.match(describeBreach({ scope: 'month', limit: 3000, used: 3001 }), /per-month cap of 3000/);
});

// ---- D4(a), 2026-10-16: jobs.budget.enforce ----------------------------------------------------------------------------------
// Off: J.O.B.S still COUNTS and SHOWS credits, but a credit cap never warns, refuses a call, latches or fires the kill switch.

test('enforce off: no warning at 80%, no breach at or over 100%, in any scope; on again, the same ledger breaches at once (read per call)', () => {
  const r = rig({ perRun: 40, perDay: 100, perMonth: 3000 });
  r.enforce = false;
  r.svc.record('chat', 'claude-sonnet-5.5', credits(90)); // 90% of the day, over the run cap of 40
  assert.equal(r.svc.check(), undefined);
  r.svc.record('chat', 'claude-sonnet-5.5', credits(20)); // 110% of the day
  assert.equal(r.svc.check(), undefined);
  assert.deepEqual(r.warns, [], 'never warns');
  assert.equal(r.svc.enforcing(), false);
  r.enforce = true;
  assert.deepEqual(r.svc.check(), { scope: 'run', limit: 40, used: 110 });
});

test('enforce off: the guard lets the call through to the model, and nothing is reported, stopped or latched', async () => {
  const r = rig({ perDay: 10 });
  r.enforce = false;
  setCreditService(r.svc);
  r.svc.record('chat', 'claude-sonnet-5.5', credits(50)); // far over the cap
  const sent: string[] = [];
  const provider = new RoutedLmProvider({
    lm: { list: async () => [{ id: 'haiku-id', family: 'claude-haiku-4.5', name: 'Claude Haiku 4.5', send: async (p: string) => (sent.push(p), 'answer') }], pick: async () => undefined },
    settings: { wanted: () => undefined },
    decide: { askMissing: async () => 'stop' },
    book: new ProbeBook(() => NOW),
    credits: creditHook,
    log: () => undefined,
  });
  const out = await provider.requestCompletion({ prompt: 'go on', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' });
  assert.deepEqual(sent, ['go on'], 'the call reached the model');
  assert.equal(out.text, 'answer');
  assert.deepEqual([r.reports.length, r.stops.length], [0, 0], 'no report, no kill switch');
  assert.equal(r.ledger.breakdown('day').byRole.light?.calls, 1, 'the call was still counted');
  // act() itself is inert when off, so a stale breach cannot latch the kill switch either.
  await r.svc.act({ scope: 'day', limit: 10, used: 60 }, 'light');
  assert.deepEqual([r.reports.length, r.stops.length], [0, 0]);
  // Back on: the latch was never set, so the stop fires once now.
  r.enforce = true;
  await assert.rejects(provider.requestCompletion({ prompt: 'again', modelRole: 'light', model: 'claude-haiku-4.5', modelSource: 'default' }), CreditCapError);
  assert.deepEqual([r.reports.length, r.stops.length], [1, 1]);
});

test('enforce off: the ledger, the summary and the lines still show every credit and the caps, with no near or breached level and a plain notice', () => {
  const r = rig({ perDay: 100, perMonth: 3000, perRun: 0 });
  setCreditService(r.svc);
  r.enforce = false;
  r.svc.record('chat', 'claude-sonnet-5.5', credits(95));
  r.svc.record('chat', 'claude-sonnet-5.5', credits(20));
  assert.deepEqual(currentCreditsSummary(), { usedToday: 115, capDay: 100, usedMonth: 115, capMonth: 3000 });
  const v = creditLines(r.svc);
  assert.equal(v.level, 'ok', 'over the cap, but nothing is flagged');
  assert.ok(v.lines.includes('Credits today: 115 of 100, 0 remaining'));
  assert.ok(v.lines.includes('Credits by role today: chat 115 (2 calls)'));
  assert.ok(v.lines.some((l) => /not enforced \(jobs\.budget\.enforce is off\).*counted and shown.*no cap warns, refuses a call or stops work.*Copilot or your administrator still applies/.test(l)));
  r.enforce = true;
  const on = creditLines(r.svc);
  assert.equal(on.level, 'breached');
  assert.ok(!on.lines.some((l) => /not enforced/.test(l)));
});

test('a setting that cannot be read leaves enforcement on, and an absent one is on', () => {
  const r = rig({ perDay: 10 });
  const svc = new CreditService({ ledger: r.ledger, caps: () => r.caps, userRates: () => undefined, enforce: () => { throw new Error('config gone'); }, now: () => r.clock.t });
  assert.equal(svc.enforcing(), true);
  assert.equal(new CreditService({ ledger: r.ledger, caps: () => r.caps, userRates: () => undefined, now: () => r.clock.t }).enforcing(), true);
});

import { runCapFrom } from './creditTable.js';

test('The per-run cap is automatic unless set: none before a real budget read, then a quarter of what is left; a set value wins', () => {
  assert.equal(runCapFrom(undefined, undefined), 0, 'no real budget yet: no per-run cap');
  assert.equal(runCapFrom(undefined, { remainingUsd: 29 }), 725, '$29 left: 2,900 credits, a quarter per run');
  assert.equal(runCapFrom(undefined, { remainingUsd: 0 }), 1, 'nothing left: the next call stops');
  assert.equal(runCapFrom(40, { remainingUsd: 29 }), 40, 'the person\'s own value wins');
  assert.equal(runCapFrom(0, { remainingUsd: 29 }), 0, 'and 0 is still no cap');
});

import { periodCapsFrom } from './creditTable.js';

test('No daily limit and no guessed monthly one; the month follows the real budget once it is read, and a value the person set wins', () => {
  const none = { month: 0, sinceRead: 0 };
  assert.deepEqual(periodCapsFrom({}, undefined, none), { perDay: 0, perMonth: 0 }, 'nothing set, no budget read: no cap');
  assert.deepEqual(periodCapsFrom({ perDay: 50 }, undefined, none), { perDay: 50, perMonth: 0 });
  // $29 left at the read; J.O.B.S used 300 this month, 10 of them since the read.
  const real = { remainingUsd: 29, fetchedAt: 1 };
  assert.deepEqual(periodCapsFrom({}, real, { month: 300, sinceRead: 10 }), { perDay: 0, perMonth: 300 + 2890 }, 'used this month + left now, and still no daily limit');
  assert.deepEqual(periodCapsFrom({ perDay: 70, perMonth: 5000 }, real, { month: 300, sinceRead: 10 }), { perDay: 70, perMonth: 5000 }, 'set by the person: kept');
  assert.deepEqual(periodCapsFrom({ perMonth: 0 }, real, { month: 300, sinceRead: 10 }), { perDay: 0, perMonth: 0 }, '0 is no cap');
  assert.equal(periodCapsFrom({}, { remainingUsd: 0.05 }, { month: 40, sinceRead: 5 }).perMonth, 40, 'nothing left now: the month cap is what is already used, so the next call stops');
});

test('two windows on one ledger file: each sees what the other spent, so a cap is shared and the figures agree', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-ledger-'));
  try {
    const row = (credits: number): CreditRow => ({ at: Date.now(), role: 'planning', model: 'm', inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, credits, rates: 'other', estimated: true });
    const a = new CreditLedger(dir);
    const b = new CreditLedger(dir);
    a.record(row(1));
    assert.equal(b.used('day'), 1);
    b.record(row(2));
    a.record(row(4));
    assert.deepEqual([a.used('day'), b.used('day')], [7, 7], 'both count all three rows, none twice');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Runs side by side: each ticket\'s run cap counts its own calls (and calls made for no ticket), never another run\'s; the day cap still counts them all', async () => {
  const r = rig({ perRun: 10, perDay: 100 });
  setCreditService(r.svc);
  forTicket('ABC-1', () => creditHook.record('development', 'claude-sonnet-5.5', credits(6)));
  forTicket('ABC-2', () => creditHook.record('development', 'claude-sonnet-5.5', credits(6)));
  creditHook.record('development', 'claude-sonnet-5.5', credits(2)); // the sidecar's writer: no ticket in scope
  assert.equal(r.ledger.used('run', undefined, 'ABC-1'), 8);
  assert.equal(r.ledger.used('run', undefined, 'abc-2'), 8);
  assert.equal(r.ledger.used('run'), 14, 'with no ticket the run is every call, as before');
  assert.equal(r.svc.check('ABC-1'), undefined, 'ABC-1 is under its cap although the window used 14');
  await forTicket('ABC-1', () => creditHook.guard('development'));
  forTicket('ABC-1', () => creditHook.record('development', 'claude-sonnet-5.5', credits(2)));
  await assert.rejects(forTicket('ABC-1', () => creditHook.guard('development')), (e: unknown) => e instanceof CreditCapError && e.breach.scope === 'run');
  await forTicket('ABC-2', () => creditHook.guard('development'));
  assert.deepEqual(r.stops, [], 'a run cap never pulls the kill switch for the others');
  // the actuals behind the estimates: each call is charged to its own ticket's run
  const t = NOW;
  const runs = new RunLedger({ store: memoryRunStore(), idleMs: () => 10 * MIN, now: () => t });
  const a = runs.begin('start', 'ABC-1', 'ABC');
  const b = runs.begin('start', 'ABC-2', 'ABC');
  assert.equal(runs.cost('development', 'sonnet', 10, 'ABC-1'), a, 'not the most recent run, its own');
  assert.equal(runs.cost('development', 'sonnet', 10, 'ABC-2'), b);
  assert.equal(runs.cost('development', 'sonnet', 10), b, 'no ticket: the most recently active run, as before');
});
