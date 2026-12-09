import assert from 'node:assert/strict';
import { test } from 'node:test';
import { proveHealth } from './healthStep.js';
import type { HealthAuditPort, HealthAuditResult } from './ports.js';

const port = (result: HealthAuditResult | Error): HealthAuditPort => ({
  async audit() {
    if (result instanceof Error) {
      throw result;
    }
    return result;
  },
});

test('a clean audit passes with the summary line as the detail', async () => {
  const proof = await proveHealth(port({ ok: true, summaryLine: 'J.O.B.S is healthy.', findings: [] }));
  assert.equal(proof.ok, true);
  assert.equal(proof.stepId, 'verify');
  assert.equal(proof.proofId, 'health-audit');
  assert.equal(proof.detail, 'J.O.B.S is healthy.');
});

test('warnings pass but are named; a failed check fails the proof and names it', async () => {
  const warn = await proveHealth(
    port({ ok: true, summaryLine: 'attention', findings: [{ id: 'budget', severity: 'warn', label: 'Budget', detail: 'x' }] }),
  );
  assert.equal(warn.ok, true);
  assert.match(warn.detail, /warnings: Budget/);

  const fail = await proveHealth(
    port({ ok: false, summaryLine: 'broken', findings: [{ id: 'ledger', severity: 'fail', label: 'Decision ledger', detail: 'x' }] }),
  );
  assert.equal(fail.ok, false);
  assert.match(fail.detail, /failing: Decision ledger/);
});

test('an unreachable sidecar is a couldn\'t-confirm, never a pass', async () => {
  const proof = await proveHealth(port(new Error('sidecar has not started')));
  assert.equal(proof.ok, false);
  assert.match(proof.detail, /couldn't confirm — sidecar has not started/);
});
