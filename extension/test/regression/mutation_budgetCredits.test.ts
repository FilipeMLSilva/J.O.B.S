// Mutation-killing tests for src/budget/credits.ts (see mutation/REPORT.md for the survivors left, each justified there).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, test } from 'node:test';
import { CreditLedger, CreditService, creditLines, resolveRates, type CreditRow } from '../../src/budget/credits';
import { setTunableSource } from '../../src/resilience/tunables';

afterEach(() => setTunableSource(undefined));
const NOW = Date.UTC(2026, 9, 14, 12, 0, 0);
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const row = (over: Partial<CreditRow> & { at: number; credits: number }): CreditRow => ({ role: 'chat', model: 'm', inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, rates: 'sonnet', estimated: true, ...over });

interface Rig {
  svc: CreditService;
  ledger: CreditLedger;
  clock: { t: number };
  warns: string[];
  stops: string[];
  caps: { perDay: number; perMonth: number; perRun: number };
}
function rig(caps: Partial<Rig['caps']> = {}): Rig {
  const clock = { t: NOW };
  const ledger = new CreditLedger(undefined, () => clock.t);
  const r = { ledger, clock, warns: [] as string[], stops: [] as string[], caps: { perDay: 0, perMonth: 0, perRun: 0, ...caps } } as Rig;
  r.svc = new CreditService({ ledger, caps: () => r.caps, userRates: () => undefined, warn: (s) => void r.warns.push(s), kill: { stopAll: async (m) => void r.stops.push(m) }, now: () => clock.t });
  return r;
}
const credits = (n: number) => ({ inputTokens: 0, outputTokens: n * 1000 });

test('a user rate must be a finite number of zero or more: strings and infinity are ignored, zero is a rate', () => {
  const r = resolveRates('claude-sonnet-5.5', { sonnet: { input: '3' as never, output: Number.POSITIVE_INFINITY, cachedInput: 0 } });
  assert.deepEqual(r.rates, { input: 2, cachedInput: 0, output: 10 });
});

test('user rate keys are trimmed, and a blank key matches nothing', () => {
  assert.equal(resolveRates('claude-sonnet-5.5', { '  sonnet  ': { input: 9 } }).rates.input, 9);
  assert.equal(resolveRates('claude-sonnet-5.5', { '   ': { input: 9 } }).rates.input, 2);
  assert.equal(resolveRates('claude-sonnet-5.5', { ' SONNET ': { input: 7 } }).rates.input, 7, 'the key is matched in lower case');
});

test('the ledger reads back only well-formed rows: a bad time or bad credits is dropped, not summed or fatal', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-credits-mut-'));
  try {
    const lines = [row({ at: NOW - MIN, credits: 4 }), { ...row({ at: NOW, credits: 5 }), at: 'x' }, { ...row({ at: NOW, credits: 5 }), credits: '5' }];
    fs.writeFileSync(path.join(dir, 'credits.jsonl'), lines.map((x) => JSON.stringify(x)).join('\n'));
    const l = new CreditLedger(dir, () => NOW);
    assert.equal(l.used('month'), 4);
    assert.equal(l.used('day'), 4);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a row recorded in another month or on another day is not in this month or this day', () => {
  const r = rig();
  r.ledger.record(row({ at: NOW - 40 * DAY, credits: 100 }));
  r.ledger.record(row({ at: NOW - 2 * DAY, credits: 10 }));
  r.ledger.record(row({ at: NOW, credits: 1 }));
  assert.equal(r.ledger.used('month'), 11);
  assert.equal(r.ledger.used('day'), 1);
});

test('a gap exactly as long as the idle limit still belongs to the run', () => {
  const r = rig();
  r.ledger.record(row({ at: NOW - 10 * MIN, credits: 3 }));
  assert.equal(r.ledger.used('run'), 3);
  const late = rig();
  late.ledger.record(row({ at: NOW - 10 * MIN - 1, credits: 9 }));
  assert.equal(late.ledger.used('run'), 0, 'one millisecond more and it does not');
});

test('record() trims the model and keeps the cached figure', () => {
  const r = rig();
  const a = r.svc.record('chat', '  claude-sonnet-5.5  ', { inputTokens: 100, cachedInputTokens: 40, outputTokens: 0 });
  assert.equal(a.model, 'claude-sonnet-5.5');
  assert.equal(a.cachedInputTokens, 40);
  assert.equal(r.svc.record('chat', '   ', credits(1)).model, 'unknown');
});

test('the run cap sees calls up to the idle limit (a tunable, in minutes) and not older ones', () => {
  const r = rig({ perRun: 10 });
  r.ledger.record(row({ at: NOW - 5 * MIN, credits: 10 }));
  assert.equal(r.svc.check()?.scope, 'run');
  const old = rig({ perRun: 10 });
  old.ledger.record(row({ at: NOW - 30 * MIN, credits: 10 }));
  assert.equal(old.svc.check(), undefined, 'a call 30 minutes ago is a run that ended');
  setTunableSource((k) => (k === 'budget.credit.runIdleMinutes' ? 60 : undefined));
  const long = rig({ perRun: 10 });
  long.ledger.record(row({ at: NOW - 30 * MIN, credits: 10 }));
  assert.equal(long.svc.check()?.scope, 'run', 'with a 60 minute idle limit it is still the run');
});

test('a warning is raised once per period: the day, the month and the run each keep their own window', () => {
  const day = rig({ perDay: 100 });
  day.svc.record('c', 'claude-sonnet-5.5', credits(85));
  day.svc.check();
  day.clock.t += 30 * MIN;
  day.svc.check();
  assert.equal(day.warns.length, 1, 'half an hour later, the same day: not again');
  const month = rig({ perMonth: 100 });
  month.svc.record('c', 'claude-sonnet-5.5', credits(85));
  month.svc.check();
  month.clock.t += 2 * DAY;
  month.svc.check();
  assert.equal(month.warns.length, 1, 'two days later, the same month: not again');
  const run = rig({ perRun: 100 });
  run.svc.record('c', 'claude-sonnet-5.5', credits(85));
  run.svc.check();
  run.clock.t += 1000;
  run.svc.check();
  assert.equal(run.warns.length, 1, 'one second later, the same run window: not again');
});

test("the stop is sent again for a new day, by the service's own clock", async () => {
  const r = rig({ perDay: 10 });
  r.svc.record('c', 'claude-sonnet-5.5', credits(10));
  await r.svc.act(r.svc.check()!, 'c');
  r.clock.t += DAY;
  r.svc.record('c', 'claude-sonnet-5.5', credits(10));
  await r.svc.act(r.svc.check()!, 'c');
  assert.equal(r.stops.length, 2);
});

test('a service with no warn, report or kill port still acts and warns without failing', async () => {
  const ledger = new CreditLedger(undefined, () => NOW);
  const svc = new CreditService({ ledger, caps: () => ({ perDay: 10, perMonth: 0, perRun: 0 }), userRates: () => undefined, now: () => NOW });
  svc.record('c', 'claude-sonnet-5.5', credits(9));
  assert.equal(svc.check(), undefined);
  svc.record('c', 'claude-sonnet-5.5', credits(1));
  await svc.act(svc.check()!, 'c');
});

test('the credit lines count a run by the idle limit, and a later "near" never lowers an earlier "breached"', () => {
  const r = rig({ perDay: 10, perMonth: 100, perRun: 0 });
  r.ledger.record(row({ at: NOW - 5 * MIN, credits: 12 }));
  const lines = creditLines(r.svc);
  assert.ok(lines.lines.includes('Credits this run: 12 (no cap)'), 'a call five minutes ago is in the run');
  assert.equal(lines.level, 'breached', 'the day is over its cap although the month (12 of 100) is not near');
  const r2 = rig({ perDay: 10, perMonth: 14, perRun: 0 });
  r2.ledger.record(row({ at: NOW - 5 * MIN, credits: 12 }));
  assert.equal(creditLines(r2.svc).level, 'breached', 'the month is at 86%, near; the day is breached and stays so');
});
