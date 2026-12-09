// the design notes F6: the guard around the sidecar's request.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ResilienceEvent } from './report.js';
import { guardSidecar, isReAskable, isShortRequest, type GuardableSidecar } from './sidecarGuard.js';
import { setTunableSource } from './tunables.js';

function fake(script: (n: number, method: string) => unknown) {
  let calls = 0;
  const exits: (() => void)[] = [];
  const states: ((s: 'starting' | 'ready' | 'restarting' | 'stopped') => void)[] = [];
  const m = {
    disposed: false,
    killed: 0,
    async request(method: string) {
      const v = script(++calls, method);
      if (v instanceof Error) {
        exits.forEach((f) => f());
        states.forEach((f) => f('ready'));
        throw v;
      }
      return v;
    },
    onUnexpectedExit: (f: () => void) => void exits.push(f),
    onStateChanged: (f: (s: 'starting' | 'ready' | 'restarting' | 'stopped') => void) => void states.push(f),
    killForTest() { m.killed++; },
    dispose() { m.disposed = true; },
  };
  const reports: ResilienceEvent[] = [];
  const g = guardSidecar(m as unknown as GuardableSidecar & typeof m, { sink: { report: (e) => void reports.push(e) }, sleep: async () => undefined });
  return { g, m, reports, get calls() { return calls; } };
}

const gone = () => new Error('sidecar exited (code=1, signal=null)');

test('r03 shape: a re-askable request that dies with the sidecar is repeated once after the restart, and reported', async () => {
  const r = fake((n) => (n === 1 ? gone() : { ok: true }));
  assert.deepEqual(await r.g.request('devagent/propose', {}), { ok: true });
  assert.equal(r.calls, 2);
  assert.deepEqual(r.reports.map((e) => [e.kind, e.outcome]), [['sidecar_restart', 'recovered'], ['sidecar_request_retry', 'recovered']]);
});

test('a request that changes state is NOT repeated: it fails with the cause and the next step, and is reported', async () => {
  const r = fake(() => gone());
  await assert.rejects(r.g.request('pipeline/runLive', {}), /sidecar exited[\s\S]*not repeated automatically[\s\S]*Next step: run it again/);
  assert.equal(r.calls, 1);
  assert.ok(r.reports.some((e) => e.kind === 'sidecar_request_retry' && e.outcome === 'gave-up'));
  assert.ok(!isReAskable('pipeline/runLive') && !isReAskable('decision/answer') && isReAskable('models/ask'));
});

test('a repeat is bounded: two deaths in a row fail', async () => {
  const r = fake(() => gone());
  await assert.rejects(r.g.request('inbox/diff', {}), /Next step/);
  assert.equal(r.calls, 2);
});

test('a crash loop stops the restarting and says so', async () => {
  setTunableSource((k) => (k === 'sidecar.crashLoop.max' ? 2 : undefined));
  try {
    const r = fake(() => gone());
    await assert.rejects(r.g.request('devagent/propose', {}));
    assert.ok(r.m.disposed, 'the manager is stopped so it does not restart again');
    assert.ok(r.reports.some((e) => e.kind === 'sidecar_crash_loop'));
    await assert.rejects(r.g.request('devagent/propose', {}), /kept stopping[\s\S]*Next step: reload the window/);
  } finally {
    setTunableSource(undefined);
  }
});

test('a hung short request is killed so the manager restarts it; a long one has no limit', async () => {
  setTunableSource((k) => (k === 'timeout.sidecar.requestMs' ? 1_000 : undefined));
  try {
    let n = 0;
    const m = { killed: 0, request: async () => (++n === 1 ? new Promise(() => undefined) : { pong: true }), onUnexpectedExit: () => undefined, onStateChanged: () => undefined, killForTest() { m.killed++; }, dispose: () => undefined };
    const reports: ResilienceEvent[] = [];
    const g = guardSidecar(m as unknown as GuardableSidecar, { sink: { report: (e) => void reports.push(e) }, sleep: async () => undefined });
    assert.deepEqual(await g.request('control/status', {}), { pong: true });
    assert.equal(m.killed, 1);
    assert.equal(reports[0]!.kind, 'sidecar_restart');
    assert.ok(isShortRequest('control/status') && !isShortRequest('pipeline/runLive') && !isShortRequest('devagent/propose'));
  } finally {
    setTunableSource(undefined);
  }
});

test('every other member of the manager is the manager\'s own', () => {
  const r = fake(() => ({}));
  r.g.dispose();
  assert.ok(r.m.disposed);
});

// close-out (real-window E02): confirming Expose runs expose/export, a long request; the cockpit's short polls queued behind
// it got no answer in 30 s and the guard killed the sidecar mid-export, so the .exposed marker was never written.
function oneAtATime() {
  // The real sidecar answers one request at a time: each request waits for the one before it.
  let tail: Promise<unknown> = Promise.resolve();
  let releaseLong: () => void = () => undefined;
  const m = {
    killed: 0,
    request(method: string) {
      const run = async (): Promise<unknown> => {
        if (method === 'expose/export') await new Promise<void>((r) => (releaseLong = r));
        return { method };
      };
      const p = tail.then(run);
      tail = p.catch(() => undefined);
      return p;
    },
    onUnexpectedExit: () => undefined,
    onStateChanged: () => undefined,
    killForTest() { m.killed++; },
    dispose: () => undefined,
  };
  const g = guardSidecar(m as unknown as GuardableSidecar, { sink: { report: () => undefined }, sleep: async () => undefined });
  return { g, m, release: () => releaseLong() };
}

test('a short request queued behind a long one that is still running is waiting, not hung: the sidecar is not killed', async () => {
  setTunableSource((k) => (k === 'timeout.sidecar.requestMs' ? 1_000 : undefined));
  try {
    const r = oneAtATime();
    const exported = r.g.request('expose/export', {});
    const poll = r.g.request('control/status', {});
    await new Promise((res) => setTimeout(res, 2_600)); // past two hang limits
    assert.equal(r.m.killed, 0, 'the sidecar is still working on the export, so it is not killed');
    r.release();
    assert.deepEqual(await exported, { method: 'expose/export' });
    assert.deepEqual(await poll, { method: 'control/status' });
    assert.equal(r.m.killed, 0);
  } finally {
    setTunableSource(undefined);
  }
});

test('a long request that started AFTER a short one does not excuse the short one: a silent sidecar is still killed', async () => {
  setTunableSource((k) => (k === 'timeout.sidecar.requestMs' ? 1_000 : undefined));
  try {
    let n = 0;
    const m = { killed: 0, request: async (method: string) => (method === 'control/status' && ++n === 1 ? new Promise(() => undefined) : method === 'pipeline/runLive' ? new Promise(() => undefined) : { pong: true }), onUnexpectedExit: () => undefined, onStateChanged: () => undefined, killForTest() { m.killed++; }, dispose: () => undefined };
    const g = guardSidecar(m as unknown as GuardableSidecar, { sink: { report: () => undefined }, sleep: async () => undefined });
    const poll = g.request('control/status', {});
    await new Promise((res) => setTimeout(res, 50));
    void g.request('pipeline/runLive', {});
    assert.deepEqual(await poll, { pong: true });
    assert.equal(m.killed, 1, 'the short request was sent first, so its silence still means hung');
  } finally {
    setTunableSource(undefined);
  }
});
