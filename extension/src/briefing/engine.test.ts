import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BriefingEngine, DEFAULT_WINDOW_MS } from './engine.js';
import { FakeBriefingSidecar, FakeBriefingState } from './fakePorts.js';
import type { BriefingResult } from './types.js';

function emptyResult(sinceMs: number, nowMs: number): BriefingResult {
  return {
    sinceMs,
    nowMs,
    leftOff: null,
    projectTime: [],
    notRecorded: [],
    openThreads: [],
    pendingCount: 0,
    eventCount: 0,
  };
}

test('build calls briefing/build with storagePath, the window, and sidecarDownMs', async () => {
  const sidecar = new FakeBriefingSidecar((_method, params) => emptyResult((params as { sinceMs: number }).sinceMs, 2000));
  const engine = new BriefingEngine(sidecar);
  await engine.build('/store', 1000, 2000, 500);
  assert.deepEqual(sidecar.calls[0], {
    method: 'briefing/build',
    params: { storagePath: '/store', sinceMs: 1000, nowMs: 2000, sidecarDownMs: 500 },
  });
});

test('build defaults sidecarDownMs to 0 when omitted', async () => {
  const sidecar = new FakeBriefingSidecar((_method, params) => emptyResult((params as { sinceMs: number }).sinceMs, 2000));
  const engine = new BriefingEngine(sidecar);
  await engine.build('/store', 1000, 2000);
  assert.equal((sidecar.calls[0].params as { sidecarDownMs: number }).sidecarDownMs, 0);
});

test('openBriefing on a first-ever run windows back DEFAULT_WINDOW_MS, not from an arbitrary epoch', async () => {
  const nowMs = 10_000_000;
  const sidecar = new FakeBriefingSidecar((_method, params) => emptyResult((params as { sinceMs: number }).sinceMs, nowMs));
  const engine = new BriefingEngine(sidecar, () => nowMs);
  const state = new FakeBriefingState();

  await engine.openBriefing('/store', state);

  assert.deepEqual(sidecar.calls[0].params, {
    storagePath: '/store',
    sinceMs: nowMs - DEFAULT_WINDOW_MS,
    nowMs,
    sidecarDownMs: 0,
  });
});

test('openBriefing on a later run windows from the previous lastOpenAt, not the default', async () => {
  const previousOpenAt = 5_000_000;
  const nowMs = 10_000_000;
  const sidecar = new FakeBriefingSidecar((_method, params) => emptyResult((params as { sinceMs: number }).sinceMs, nowMs));
  const engine = new BriefingEngine(sidecar, () => nowMs);
  const state = new FakeBriefingState();
  await state.update('jobs.briefing.lastOpenAt', previousOpenAt);

  await engine.openBriefing('/store', state);

  assert.equal((sidecar.calls[0].params as { sinceMs: number }).sinceMs, previousOpenAt);
});

test('openBriefing records now as the new lastOpenAt for the next open', async () => {
  const nowMs = 10_000_000;
  const sidecar = new FakeBriefingSidecar((_method, params) => emptyResult((params as { sinceMs: number }).sinceMs, nowMs));
  const engine = new BriefingEngine(sidecar, () => nowMs);
  const state = new FakeBriefingState();

  await engine.openBriefing('/store', state);

  assert.equal(state.get('jobs.briefing.lastOpenAt'), nowMs);
});

test('openBriefing always sends sidecarDownMs 0 — no signal available in this milestone (see engine.ts doc)', async () => {
  const nowMs = 10_000_000;
  const sidecar = new FakeBriefingSidecar((_method, params) => emptyResult((params as { sinceMs: number }).sinceMs, nowMs));
  const engine = new BriefingEngine(sidecar, () => nowMs);
  await engine.openBriefing('/store', new FakeBriefingState());
  assert.equal((sidecar.calls[0].params as { sidecarDownMs: number }).sidecarDownMs, 0);
});

test('openBriefing returns whatever the sidecar answered', async () => {
  const nowMs = 10_000_000;
  const result: BriefingResult = {
    ...emptyResult(0, nowMs),
    pendingCount: 3,
  };
  const sidecar = new FakeBriefingSidecar(() => result);
  const engine = new BriefingEngine(sidecar, () => nowMs);
  const returned = await engine.openBriefing('/store', new FakeBriefingState());
  assert.deepEqual(returned, result);
});
