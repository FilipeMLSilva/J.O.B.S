//
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CreditLedger, CreditService, setCreditService } from '../../src/budget/credits';
import { type RunningSidecar, startSidecar } from './support';

let sidecar: RunningSidecar;
before(async () => {
  sidecar = await startSidecar(() => ({ text: 'a model answer' }));
});
after(() => {
  setCreditService(undefined);
  sidecar.stop();
});

const DAY = 24 * 60 * 60_000;

test('a credit cap latches the kill switch, which holds across the day rolling over until the person resumes', async () => {
  const clock = { t: Date.UTC(2026, 9, 14, 23, 0, 0) };
  const ledger = new CreditLedger(undefined, () => clock.t);
  const svc = new CreditService({
    ledger,
    caps: () => ({ perDay: 10, perMonth: 0, perRun: 0 }),
    userRates: () => undefined,
    kill: { stopAll: async () => void (await sidecar.request('control/stopAll', {})) },
    now: () => clock.t,
  });
  assert.equal((await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped, false);
  // The same request is answered while the switch is clear, so the refusal below is the latch and nothing else.
  const ask = (): Promise<{ status: string }> => sidecar.request('models/ask', { storagePath: sidecar.storage, prompt: 'event-summary', vars: { EVENT_BLOCK: 'x' } });
  assert.equal((await ask()).status, 'answered');
  svc.record('chat', 'claude-sonnet-5.5', { inputTokens: 0, outputTokens: 10_000 }); // 10 credits at Sonnet's $10 / 1M output
  const breach = svc.check();
  assert.equal(breach?.scope, 'day');
  await svc.act(breach!, 'chat');
  assert.equal((await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped, true, 'the cap engaged the kill switch');

  // While it is engaged the sidecar sends no model request (the unit tests pin that the extension refuses before sending, too).
  const before = sidecar.calls.length;
  assert.notEqual((await ask().catch(() => ({ status: 'refused' }))).status, 'answered');
  assert.equal(sidecar.calls.length, before, 'no model request went out while stopped');

  // The day rolls over: the cap is no longer reached, but the budget does not lift the stop by itself.
  clock.t += DAY;
  assert.equal(svc.check(), undefined);
  assert.equal((await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped, true, 'still stopped on the new day');

  // Only a person resumes (J.O.B.S: Resume -> control/start).
  await sidecar.request('control/start', {});
  assert.equal((await sidecar.request<{ stopped: boolean }>('control/status', {})).stopped, false);
});
