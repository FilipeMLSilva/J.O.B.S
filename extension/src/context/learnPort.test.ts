// Item 5: the compaction decisions go into the E6 usage record through the sidecar's `learn/*` methods. This is the port
// itself: the tool id, what each decision is written as, learning off, and a sidecar that fails.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMPACTION_TRIGGERS } from './types.js';
import { sidecarLearnPort, triggerTool } from './learnPort.js';
import { FakeLearnSidecar } from './testRig.js';

function port(over: { enabled?: () => boolean; log?: (m: string) => void } = {}) {
  const sidecar = new FakeLearnSidecar();
  const logs: string[] = [];
  const p = sidecarLearnPort(sidecar, { storagePath: '/store', enabled: over.enabled ?? (() => true), repo: () => '/ws/r', now: () => 1234, log: over.log ?? ((m) => void logs.push(m)) });
  return { sidecar, logs, p };
}

test('each trigger has a closed tool id the usage store accepts', () => {
  assert.deepEqual(COMPACTION_TRIGGERS.map(triggerTool), ['jobs.compact_ticket_delivered', 'jobs.compact_mode_switch', 'jobs.compact_topic_shift', 'jobs.compact_near_cap', 'jobs.compact_idle_return']);
  for (const t of COMPACTION_TRIGGERS) assert.match(triggerTool(t), /^jobs\.[a-z_]+$/);
});

test('accepted, declined and undone are written as ok, declined+rejected_draft, and ok+undo', async () => {
  const { sidecar, p } = port();
  await p.record('topic-shift', 'dev', 'accepted');
  await p.record('near-cap', 'po', 'declined');
  await p.record('idle-return', undefined, 'undone');
  const records = sidecar.requests.filter((r) => r.method === 'learn/record').map((r) => r.params);
  assert.deepEqual(records, [
    { tool: 'jobs.compact_topic_shift', mode: 'dev', repo: '/ws/r', kind: 'command', outcome: 'ok', at: 1234 },
    { tool: 'jobs.compact_near_cap', mode: 'po', repo: '/ws/r', kind: 'command', outcome: 'declined', correction: 'rejected_draft', at: 1234 },
    { tool: 'jobs.compact_idle_return', mode: 'any', repo: '/ws/r', kind: 'command', outcome: 'ok', correction: 'undo', at: 1234 },
  ]);
});

test('the store is initialised once, with the storage path', async () => {
  const { sidecar, p } = port();
  await p.record('topic-shift', 'dev', 'accepted');
  await p.tally('topic-shift', 'dev');
  await p.record('topic-shift', 'dev', 'accepted');
  const inits = sidecar.requests.filter((r) => r.method === 'learn/init');
  assert.equal(inits.length, 1);
  assert.deepEqual(inits[0]!.params, { storagePath: '/store' });
});

test('the tally is the newest outcomes first, for this trigger and this mode only', async () => {
  const { p } = port();
  await p.record('topic-shift', 'dev', 'accepted');
  await p.record('topic-shift', 'dev', 'declined');
  await p.record('topic-shift', 'dev', 'accepted');
  await p.record('topic-shift', 'po', 'declined');
  await p.record('near-cap', 'dev', 'accepted');
  assert.deepEqual(await p.tally('topic-shift', 'dev'), { last: ['accepted', 'declined', 'accepted'], total: 3 });
  assert.deepEqual(await p.tally('topic-shift', 'po'), { last: ['declined'], total: 1 });
  assert.deepEqual(await p.tally('idle-return', 'dev'), { last: [], total: 0 });
});

test('an undone compaction counts as not accepted in the tally', async () => {
  const { p } = port();
  await p.record('topic-shift', 'dev', 'accepted');
  await p.record('topic-shift', 'dev', 'undone');
  assert.deepEqual((await p.tally('topic-shift', 'dev'))!.last, ['declined', 'accepted']);
});

test('learning off: nothing is recorded, nothing is read, so nothing can become automatic', async () => {
  const { sidecar, p } = port({ enabled: () => false });
  await p.record('topic-shift', 'dev', 'accepted');
  assert.equal(await p.tally('topic-shift', 'dev'), undefined);
  assert.equal(sidecar.requests.length, 0);
});

test('a sidecar that fails is logged, never thrown, and a later call tries to initialise again', async () => {
  const { sidecar, logs, p } = port();
  sidecar.failWith = new Error('sidecar down');
  await p.record('topic-shift', 'dev', 'accepted');
  assert.equal(await p.tally('topic-shift', 'dev'), undefined);
  assert.equal(logs.length, 2);
  assert.match(logs[0]!, /compaction decision not recorded: sidecar down/);
  assert.match(logs[1]!, /compaction pattern not read: sidecar down/);
  sidecar.failWith = undefined;
  await p.record('topic-shift', 'dev', 'accepted');
  assert.equal(sidecar.events.length, 1);
});

test('an unexpected answer shape reads as a declined or empty tally, not a crash', async () => {
  const sidecar: { request: (m: string) => Promise<unknown> } = { request: async (m) => (m === 'learn/tally' ? { last: ['accepted', 'weird', 5] } : {}) };
  const p = sidecarLearnPort(sidecar as never, { storagePath: '/s', enabled: () => true, repo: () => undefined, now: () => 1 });
  assert.deepEqual(await p.tally('topic-shift', 'dev'), { last: ['accepted', 'declined', 'declined'], total: 0 });
});
