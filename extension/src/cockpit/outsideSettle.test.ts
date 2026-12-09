// Adopt / Keep on "Delivered outside the run" settle the live question in the in-memory GateRegistry.
// Adopt: the waiting run's question is closed (replaced), the run ends quietly, no question left pending. Keep: the run stays waiting, never asked again for that PR.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GateRegistry } from '../devagent/pipeline/gates.js';
import { MemoryLedgerStore, WorkLedger } from './ledger.js';
import { settleOutside } from './outsideSettle.js';

const PR = { repo: 'acme/api', number: 196 };
function rig() {
  const ledger = new WorkLedger(new MemoryLedgerStore(), () => 1_000_000);
  const gates = new GateRegistry();
  ledger.startRun('ABC-9', 'Thing');
  ledger.gate('ABC-9', 'validation', 'Validate?');
  const opened = gates.register({ runId: 'run-1', step: 'validation', repos: [{ repo: 'acme/api', files: [] }], key: 'ABC-9', title: 'Validate', message: 'Validate?' });
  ledger.deliveredOutside('ABC-9', PR);
  return { ledger, gates, opened };
}
const rec = (l: WorkLedger) => l.list().find((r) => r.key === 'ABC-9')!;

test('D5: Adopt ends the waiting run: its question is closed, none is left pending, the run learns why and ends quietly', async () => {
  const { ledger, gates, opened } = rig();
  assert.equal(gates.pendingFor('ABC-9').length, 1);
  assert.equal(settleOutside(ledger, gates, 'ABC-9', 'adopt'), true);
  assert.equal(gates.pendingFor('ABC-9').length, 0, 'no question left pending');
  assert.deepEqual(await opened.answer, { action: 'decline' });
  assert.match(gates.replacedReason('run-1') ?? '', /outside/i, 'the run reads the reason, so it ends quietly');
  assert.equal(rec(ledger).status, 'done');
});

test('D5: Keep leaves the run waiting, its question pending, and never asks again for that PR', () => {
  const { ledger, gates } = rig();
  assert.equal(settleOutside(ledger, gates, 'ABC-9', 'keep'), true);
  assert.equal(gates.pendingFor('ABC-9').length, 1, 'the run still waits');
  assert.equal(gates.replacedReason('run-1'), undefined);
  assert.equal(rec(ledger).status, 'waiting');
  assert.equal(ledger.deliveredOutside('ABC-9', PR), false);
  assert.equal(rec(ledger).outsidePr, undefined, 'not asked again for the same PR');
});

test('D5: with nothing to adopt, nothing is settled (a live-action question of the ticket is never closed by Adopt)', () => {
  const ledger = new WorkLedger(new MemoryLedgerStore(), () => 1_000_000);
  const gates = new GateRegistry();
  ledger.startRun('ABC-9', 'Thing');
  const live = gates.register({ runId: 'live-1', step: 'live', repos: [], key: 'ABC-9', title: 't', message: 'm' });
  assert.equal(settleOutside(ledger, gates, 'ABC-9', 'adopt'), false);
  assert.equal(gates.pendingFor('ABC-9').length, 1);
  void live;
});

test('D5: the cockpit panel routes both buttons through it, and sets ledger.onTrace in production', () => {
  const src = readFileSync(join(__dirname, 'panel.ts'), 'utf8').replace(/\/\/.*$/gm, '');
  assert.match(src, /settleOutside\(ledger, gateRegistry\(\)/);
  assert.match(src, /ledger\.onTrace\s*=/);
});
