// Budget and limits through the real sidecar: exactly at the cap, one over the cap, and the context cap with multi-byte
// characters; plus the settings readers that feed them (negative, fractional, huge and non-numeric values).
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { budgetLimitsFrom, budgetParams } from '../../src/live/budgetParams';
import { contextParams } from '../../src/live/contextParams';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type RunningSidecar, startSidecar, tmpDir } from './support';

let sidecar: RunningSidecar;
before(async () => {
  sidecar = await startSidecar(() => ({ text: JSON.stringify({ summary: 's', plan: [], edits: [{ path: 'src/a.ts', content: 'x\n' }] }) }));
});
after(() => sidecar.stop());

interface Reply {
  status: string;
  budget?: { scope: string; limit: number; used: number };
  contextCap?: { trimmedCalls: number; largestSentChars: number } | null;
}
let storage = '';
const propose = (extra: Record<string, unknown> = {}, files = [{ path: 'src/a.ts', content: 'export const x = 1;\n' }]): Promise<Reply> =>
  sidecar.request<Reply>('devagent/propose', { storagePath: storage || sidecar.storage, task: 'ABC-1: add a limit', files, ...extra });
const spend = (n: number): Promise<unknown>[] => Array.from({ length: n }, () => sidecar.request('budget/record', { storagePath: storage || sidecar.storage, inChars: 1, outChars: 1 }));
/** A storage folder of its own, so the day's spend starts at zero. */
function freshStorage(): string {
  storage = tmpDir('jobs-reg-budget-');
  fs.writeFileSync(path.join(storage, 'mode.json'), JSON.stringify({ mode: 'dev' }));
  return storage;
}

test('the settings readers: negative, fractional, huge and non-numeric values never produce a limit the sidecar misreads', () => {
  const read = (v: unknown) => budgetLimitsFrom(() => v);
  assert.deepEqual(read(10), { maxModelRequestsPerRun: 10, maxModelRequestsPerDay: 10 });
  assert.deepEqual(read(0), { maxModelRequestsPerRun: 0, maxModelRequestsPerDay: 0 }, 'zero is "no limit", and is kept');
  assert.deepEqual(read(24.9), { maxModelRequestsPerRun: 24, maxModelRequestsPerDay: 24 });
  for (const bad of [-1, -0.5, Number.NaN, Number.POSITIVE_INFINITY, '25', null, undefined, {}, [], true]) {
    assert.deepEqual(read(bad), { maxModelRequestsPerRun: 25, maxModelRequestsPerDay: 300 }, String(bad));
  }
  assert.deepEqual(budgetParams(undefined), {}, 'no source: the sidecar default applies');
  assert.deepEqual(contextParams(() => -1), {});
  assert.deepEqual(contextParams(() => Number.NaN), {});
  assert.deepEqual(contextParams(() => 0), { maxContextChars: 0 });
  assert.deepEqual(contextParams(() => 1000.9), { maxContextChars: 1000 });
  assert.deepEqual(contextParams(undefined), {});
});

test('the run cap through the sidecar: a cap of 1 allows the request, a cap of 0 is unlimited', async () => {
  assert.equal((await propose({ maxModelRequestsPerRun: 1, maxModelRequestsPerDay: 0 })).status, 'proposed');
  assert.equal((await propose({ maxModelRequestsPerRun: 0, maxModelRequestsPerDay: 0 })).status, 'proposed');
});

test('the day cap, exactly at the cap and one over: with N-1 spent the Nth request goes through, with N spent it is stopped before the model', async () => {
  const day = 6;
  freshStorage();
  await Promise.all(spend(day - 1));
  const before = sidecar.calls.length;
  const last = await propose({ maxModelRequestsPerRun: 0, maxModelRequestsPerDay: day });
  assert.equal(last.status, 'proposed', 'one under the day cap');
  assert.equal(sidecar.calls.length - before, 1);
  await Promise.all(spend(1));
  const over = await propose({ maxModelRequestsPerRun: 0, maxModelRequestsPerDay: day });
  assert.equal(over.status, 'budget_stopped');
  assert.equal(over.budget?.scope, 'day');
  assert.equal(over.budget?.limit, day);
  assert.ok((over.budget?.used ?? 0) >= day);
  assert.equal(sidecar.calls.length - before, 1, 'the stopped request never reached the model');
});

test('a stopped request writes a report that holds the counts and nothing else', async () => {
  freshStorage();
  await Promise.all(spend(1));
  const over = (await propose({ maxModelRequestsPerRun: 0, maxModelRequestsPerDay: 1 })) as Reply & { budget?: { incidentReport?: string } };
  assert.equal(over.status, 'budget_stopped');
  const report = over.budget?.incidentReport;
  assert.ok(report, 'a sanitised report path');
  const text = fs.readFileSync(report!, 'utf8');
  assert.match(text, /per-day limit of 1/);
  assert.ok(!text.includes('ABC-1') && !text.includes('add a limit'), 'no ticket text in the report');
});

test('the context cap counts characters: 5,000 emoji under a 1,000 character cap are trimmed to 1,000 characters, not 1,000 bytes', async () => {
  const emoji = '\u{1F680}\u{4E2D}\u{05E9}'.repeat(1700); // 5,100 characters, ~13,600 bytes
  const before = sidecar.calls.length;
  const r = await propose({ maxContextChars: 1000, maxModelRequestsPerRun: 0, maxModelRequestsPerDay: 0 }, [{ path: 'src/a.ts', content: emoji }]);
  assert.equal(r.status, 'proposed');
  const prompt = sidecar.calls[before]!.prompt;
  assert.ok(Array.from(prompt).length <= 1000, `${Array.from(prompt).length} characters reached the model`);
  assert.ok(Array.from(prompt).length > 600, 'it was not cut far below the cap');
  assert.ok(r.contextCap && r.contextCap.trimmedCalls === 1, 'the trim is reported');
  assert.ok(!/�/.test(prompt), 'no character was split');
});

test('a prompt that fits is sent whole and nothing is reported as trimmed', async () => {
  const before = sidecar.calls.length;
  const r = await propose({ maxContextChars: 0, maxModelRequestsPerRun: 0, maxModelRequestsPerDay: 0 }, [{ path: 'src/a.ts', content: '\u{1F680}'.repeat(100_000) }]);
  assert.equal(r.status, 'proposed');
  assert.ok(sidecar.calls[before]!.prompt.includes('\u{1F680}'.repeat(100_000)), 'a cap of 0 sends everything');
  assert.equal(r.contextCap ?? null, null);
});
