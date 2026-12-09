// A run's position survives the window that ran it (runLease.ts): leases, and the runs nothing runs any more.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FileLeaseStore, interruptedRuns, interruptedText, LEASE_FRESH_MS } from './runLease.js';
import { RunRegistry } from './runs.js';

const NOW = 10_000_000;
const rec = (over: Record<string, unknown>) => ({ kind: 'run', key: 'ABC-1', status: 'running' as const, stage: 'Development', steps: [{ id: 'development' }], updatedAt: NOW - 600_000, ...over });

test('a run the ledger shows as live with no fresh lease and nothing running here was interrupted; a run another window owns is left alone', () => {
  const none = () => undefined;
  const no = () => false;
  assert.deepEqual(interruptedRuns([rec({})], none, no, NOW), [{ key: 'ABC-1', stage: 'Development' }]);
  assert.deepEqual(interruptedRuns([rec({ status: 'waiting', gate: 'validation', stage: 'Validation' })], none, no, NOW), [{ key: 'ABC-1', stage: 'Validation', gate: 'validation' }]);
  assert.deepEqual(interruptedRuns([rec({})], () => ({ key: 'ABC-1', owner: 'other', pid: 1, at: NOW - 10_000 }), no, NOW), [], 'another window refreshes its lease');
  assert.equal(interruptedRuns([rec({})], () => ({ key: 'ABC-1', owner: 'other', pid: 1, at: NOW - LEASE_FRESH_MS - 1 }), no, NOW).length, 1, 'a lease nobody refreshes is gone');
  assert.deepEqual(interruptedRuns([rec({})], none, () => true, NOW), [], 'it runs in this window');
  assert.deepEqual(interruptedRuns([rec({ updatedAt: NOW - 5_000 })], none, no, NOW), [], 'it just changed: a run starting has not written its lease yet');
  for (const other of [rec({ status: 'waiting', gate: 'stopped' }), rec({ status: 'waiting', gate: 'promoted' }), rec({ status: 'waiting', gate: 'live' }), rec({ status: 'done' }), rec({ kind: 'agent' }), rec({ kind: 'adhoc', key: undefined })]) assert.deepEqual(interruptedRuns([other], none, no, NOW), [], JSON.stringify(other));
  assert.deepEqual(interruptedRuns([rec({ steps: undefined })], none, no, NOW), [], 'no milestones: ad-hoc work promoted to a ticket, no pipeline ran it');
  assert.match(interruptedText({ gate: 'validation' }), /^Interrupted: the window that ran it was reloaded or closed while it was waiting for your answer at validation\. Resume runs it again from there/);
});

test('the registry keeps a lease per run while it lives, and drops it when the run ends (only its own)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-leases-'));
  const mine = new FileLeaseStore(dir, 'w1', () => NOW);
  const theirs = new FileLeaseStore(dir, 'w2', () => NOW);
  const reg = new RunRegistry(() => NOW);
  reg.useLeases(mine);
  const c = reg.begin('abc-2');
  assert.ok(c.ok);
  assert.equal(reg.isRunning('ABC-2'), true);
  assert.deepEqual([mine.read('ABC-2')?.owner, mine.read('ABC-2')?.at], ['w1', NOW]);
  theirs.drop('ABC-2');
  assert.ok(mine.read('ABC-2'), 'another window never drops this window\'s lease');
  if (c.ok) c.end();
  assert.equal(mine.read('ABC-2'), undefined);
  assert.equal(reg.isRunning('ABC-2'), false);
  reg.useLeases(undefined);
});

test('Review A-01/B-12: begin() refuses, in words, a ticket whose fresh lease another window owns; a stale or own lease is taken over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-leases-'));
  const a = new FileLeaseStore(dir, 'wA', () => NOW);
  const bStore = new FileLeaseStore(dir, 'wB', () => NOW + 1000);
  a.put('ABC-7');
  const b = new RunRegistry(() => NOW + 1000);
  b.useLeases(bStore);
  const refused = b.begin('abc-7');
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.match(refused.reason, /ABC-7 is running in another VS Code window.*One run per ticket.*Nothing was started here/);
  assert.equal(b.isRunning('ABC-7'), false, 'nothing was claimed');
  assert.equal(a.read('ABC-7')?.owner, 'wA', 'the lease of the other window is not overwritten');
  const late = new RunRegistry(() => NOW + LEASE_FRESH_MS + 1);
  late.useLeases(new FileLeaseStore(dir, 'wB', () => NOW + LEASE_FRESH_MS + 1));
  assert.equal(late.begin('ABC-7').ok, true, 'a lease nobody refreshes is taken over');
  const own = new RunRegistry(() => NOW);
  own.useLeases(a);
  a.put('ABC-8');
  assert.equal(own.begin('ABC-8').ok, true, 'a lease of this window itself is no one else');
  b.useLeases(undefined);
  late.useLeases(undefined);
  own.useLeases(undefined);
});

test('Review B-13: an unreadable or half-written lease is unknown (never Stopped), a pass after a suspend calls nothing interrupted, and leases are written whole (temp + rename)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobs-leases-'));
  const store = new FileLeaseStore(dir, 'w1', () => NOW);
  store.put('ABC-9');
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind');
  writeFileSync(join(dir, 'ABC-9.json'), '{"key":"ABC-9","own');
  assert.equal(store.probe('ABC-9'), 'unknown');
  const none = (k: string) => store.probe(k);
  assert.deepEqual(interruptedRuns([rec({ key: 'ABC-9' })], none, () => false, NOW), [], 'half-written: look again at the next sweep');
  assert.equal(interruptedRuns([rec({ key: 'ABC-10' })], none, () => false, NOW).length, 1, 'no file at all is still no lease');
  assert.deepEqual(interruptedRuns([rec({})], () => undefined, () => false, NOW, LEASE_FRESH_MS, 3 * 60_000), [], 'the host slept: every heartbeat is late, nothing is called interrupted this pass');
});
