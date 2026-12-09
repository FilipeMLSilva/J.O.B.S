// Found by the real-window E2E (scripts/e2e-vscode.mjs): on a clean install every sidecar request failed with "Maximum call stack
// size exceeded" and J.O.B.S said "sidecar down". Cause: guardSidecar returns a Proxy, and learn's observeSidecar assigns
// `sidecar.request = ...` on it; with no `set` trap the wrapper landed on the raw manager that the guard itself calls, so the
// wrapper called the proxy, which called the manager, which was the wrapper again.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { guardSidecar, type GuardableSidecar } from '../../src/resilience/sidecarGuard';
import { observeSidecar, UsageRecorder } from '../../src/learn/usage';

function fakeManager(): GuardableSidecar & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    request: (async (method: string) => {
      calls.push(method);
      return { ok: true, method };
    }) as GuardableSidecar['request'],
    onUnexpectedExit: () => undefined,
    onStateChanged: () => undefined,
    dispose: () => undefined,
  };
}

test('a wrapper assigned over a guarded sidecar request does not recurse, and still sees the traffic', async () => {
  const manager = fakeManager();
  const guarded = guardSidecar(manager);
  const seen: string[] = [];
  const wrapped = ((): typeof guarded => {
    const original = guarded.request.bind(guarded);
    guarded.request = (async (method: string, params: unknown) => {
      const r = await original(method, params);
      seen.push(method);
      return r;
    }) as typeof guarded.request;
    return guarded;
  })();
  const out = await wrapped.request<{ ok: boolean }>('control/status', {});
  assert.equal(out.ok, true);
  assert.deepEqual(manager.calls, ['control/status'], 'the manager is asked exactly once');
  assert.deepEqual(seen, ['control/status'], 'the wrapper saw the call');
});

test('the learn observer on a guarded sidecar answers requests (the real wiring in extension.ts)', async () => {
  const manager = fakeManager();
  const guarded = guardSidecar(manager);
  observeSidecar(guarded as never, new UsageRecorder(guarded as never, 'unused', { enabled: () => false } as never));
  for (const m of ['control/status', 'mode/get', 'expose/status']) {
    const r = await guarded.request<{ method: string }>(m, {});
    assert.equal(r.method, m);
  }
  assert.equal(manager.calls.length, 3);
});
