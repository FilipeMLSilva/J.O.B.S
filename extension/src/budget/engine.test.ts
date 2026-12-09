import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BudgetEngine } from './engine.js';
import { FakeBudgetSettings, FakeBudgetSidecar, FakeBudgetView } from './fakePorts.js';

function build() {
  const sidecar = new FakeBudgetSidecar();
  const settings = new FakeBudgetSettings();
  const view = new FakeBudgetView();
  const engine = new BudgetEngine({ sidecar, settings, view, storagePath: '/storage' });
  return { sidecar, settings, view, engine };
}

test('refresh sends the configured limits and shows todays counts against the daily limit', async () => {
  const { sidecar, view, engine } = build();
  const snap = await engine.refresh();

  assert.deepEqual(sidecar.calls, [
    {
      method: 'budget/status',
      params: { storagePath: '/storage', maxModelRequestsPerRun: 25, maxModelRequestsPerDay: 300 },
    },
  ]);
  assert.equal(snap.text, 'J.O.B.S budget: 12/300 requests today');
  assert.equal(snap.level, 'ok');
  assert.equal(view.updates.length, 1);
  assert.ok(snap.detail.includes('Model requests today: 12 of 300'));
  assert.ok(snap.detail.includes('Per-run limit: 25 model requests'));
  assert.ok(snap.detail.some((l) => l.startsWith('Cost: unavailable')));
});

test('the level turns near at 80 percent and breached at the limit', async () => {
  const { sidecar, engine } = build();
  sidecar.answer = { requests: 240, runs: 1, inputChars: 1, outputChars: 1, breachesToday: 0 };
  assert.equal((await engine.refresh()).level, 'near');
  sidecar.answer = { requests: 300, runs: 1, inputChars: 1, outputChars: 1, breachesToday: 1 };
  const snap = await engine.refresh();
  assert.equal(snap.level, 'breached');
  assert.ok(snap.detail.includes('Runs stopped by the budget today: 1'));
});

test('a limit of 0 is shown as no limit and never warns', async () => {
  const { sidecar, settings, engine } = build();
  settings.limits = { maxModelRequestsPerRun: 0, maxModelRequestsPerDay: 0 };
  sidecar.answer = { requests: 5000, runs: 9, inputChars: 1, outputChars: 1, breachesToday: 0 };
  const snap = await engine.refresh();
  assert.equal(snap.text, 'J.O.B.S budget: 5000 requests today (no limit)');
  assert.equal(snap.level, 'ok');
});

test('a sidecar failure shows unavailable rather than a number', async () => {
  const { sidecar, view, engine } = build();
  sidecar.failWith = new Error('sidecar is not running');
  const snap = await engine.refresh();
  assert.equal(snap.level, 'unavailable');
  assert.equal(snap.text, 'J.O.B.S budget: unavailable');
  assert.doesNotMatch(snap.text, /\d/);
  assert.equal(view.updates.length, 1);
});

test('a payload without a usable request count is unavailable, not zero', async () => {
  const { sidecar, engine } = build();
  sidecar.answer = { runs: 3 };
  assert.equal((await engine.refresh()).level, 'unavailable');
  sidecar.answer = { requests: 'lots' };
  assert.equal((await engine.refresh()).level, 'unavailable');
});

test('missing character counts are shown as unavailable, not estimated', async () => {
  const { sidecar, engine } = build();
  sidecar.answer = { requests: 3, runs: 1, breachesToday: 0 };
  const snap = await engine.refresh();
  assert.ok(snap.detail.includes('Characters today: unavailable'));
});

test('showBudget refreshes first, then shows the detail', async () => {
  const { sidecar, view, engine } = build();
  await engine.showBudget();
  assert.equal(sidecar.calls.length, 1);
  assert.equal(view.details.length, 1);
  assert.equal(view.details[0], engine.lastSnapshot);
});
