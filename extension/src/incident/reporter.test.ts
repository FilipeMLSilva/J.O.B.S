import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DegradedState } from '../degraded/ports.js';
import { IncidentReporter } from './reporter.js';

class RecordingSidecar {
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  fail = false;

  async request<T = unknown>(method: string, params: unknown): Promise<T> {
    this.calls.push({ method, params: params as Record<string, unknown> });
    if (this.fail) throw new Error('sidecar gone');
    return { incidentReport: `/store/incident-reports/${this.calls.length}.report.md` } as T;
  }
}

const HEALTHY: DegradedState = { degraded: false, down: [], sidecarDownMs: 0 };
const SIDECAR_DOWN: DegradedState = { degraded: true, down: ['sidecar'], sidecarDownMs: 2000 };
const MCP_DOWN: DegradedState = { degraded: true, down: ['mcp'], sidecarDownMs: 0 };

function build() {
  const sidecar = new RecordingSidecar();
  const toasts: string[] = [];
  const logs: string[] = [];
  const reporter = new IncidentReporter(
    sidecar,
    '/store',
    async (p) => {
      toasts.push(p);
    },
    (m) => logs.push(m),
  );
  return { sidecar, toasts, logs, reporter };
}

test('a sidecar crash writes one sidecar_crash report and fires the toast', async () => {
  const { sidecar, toasts, reporter } = build();
  await reporter.noteSidecarCrash();
  assert.equal(sidecar.calls.length, 1);
  assert.deepEqual(sidecar.calls[0].params, { storagePath: '/store', kind: 'sidecar_crash', stage: 'exit' });
  assert.equal(toasts.length, 1);
});

test('entering degraded because the MCP is down writes an mcp_unreachable report', async () => {
  const { sidecar, reporter } = build();
  await reporter.onDegradedChange(MCP_DOWN, HEALTHY);
  assert.equal(sidecar.calls[0].params.kind, 'mcp_unreachable');
  assert.equal(sidecar.calls[0].params.stage, 'probe');
});

test('a hung sidecar (no crash seen) writes sidecar_timeout carrying how long it was down', async () => {
  const { sidecar, reporter } = build();
  await reporter.onDegradedChange(SIDECAR_DOWN, HEALTHY);
  assert.equal(sidecar.calls[0].params.kind, 'sidecar_timeout');
  assert.equal(sidecar.calls[0].params.downMs, 2000);
});

test('a crash and the degraded banner it causes produce one report, not two', async () => {
  const { sidecar, reporter } = build();
  await reporter.noteSidecarCrash();
  await reporter.onDegradedChange(SIDECAR_DOWN, HEALTHY);
  assert.deepEqual(sidecar.calls.map((c) => c.params.kind), ['sidecar_crash']);
});

test('once the sidecar is ready again a later hang is reported afresh', async () => {
  const { sidecar, reporter } = build();
  await reporter.noteSidecarCrash();
  reporter.noteSidecarReady();
  await reporter.onDegradedChange(SIDECAR_DOWN, HEALTHY);
  assert.deepEqual(sidecar.calls.map((c) => c.params.kind), ['sidecar_crash', 'sidecar_timeout']);
});

test('a dependency that was already down is not re-reported', async () => {
  const { sidecar, reporter } = build();
  await reporter.onDegradedChange(MCP_DOWN, MCP_DOWN);
  assert.equal(sidecar.calls.length, 0);
});

test('requests never carry anything but the closed fields', async () => {
  const { sidecar, reporter } = build();
  await reporter.noteSidecarCrash();
  await reporter.onDegradedChange(MCP_DOWN, HEALTHY);
  for (const call of sidecar.calls) {
    assert.deepEqual(Object.keys(call.params).sort(), ['kind', 'stage', 'storagePath']);
  }
});

test('a failed report request is logged, never thrown into the extension host', async () => {
  const { sidecar, logs, toasts, reporter } = build();
  sidecar.fail = true;
  await reporter.noteSidecarCrash();
  assert.equal(toasts.length, 0);
  assert.match(logs[0], /incident report \(sidecar_crash\) failed/);
});
