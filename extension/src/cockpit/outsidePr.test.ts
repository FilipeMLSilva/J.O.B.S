// A matching own PR for a ticket whose run is WAITING at a gate raises Needs you "Delivered outside the run: PR #n" with Adopt / Keep the run.
// Adopt marks the ticket delivered, closes the gate and keeps the worktree. A working run asks at its next gate. Never adopted or skipped silently; the decline reason is traced.

import '../testEnv.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue } from '../queue/states.js';
import { buildFocus } from './focus.js';
import { MemoryLedgerStore, WorkLedger } from './ledger.js';

const PR = { repo: 'acme/api', number: 196 };
const ME = { github: 'a', jira: 'a' };
function rig() {
  const clock = { now: 1_000_000 };
  const ledger = new WorkLedger(new MemoryLedgerStore(), () => clock.now);
  const traces: string[] = [];
  ledger.onTrace = (l) => traces.push(l);
  return { ledger, clock, traces };
}
const rec = (l: WorkLedger) => l.list().find((r) => r.key === 'ABC-9')!;
const queueOf = (l: WorkLedger) => buildQueue({ now: 1_000_000, me: ME, runs: l.toRuns() });

test('D4 (9): a run WAITING at a gate is not synced silently: the PR raises Needs you "Delivered outside the run: PR #196", with the reason traced', () => {
  const { ledger, traces } = rig();
  ledger.startRun('ABC-9', 'Thing');
  ledger.gate('ABC-9', 'validation', 'Validate?');
  assert.equal(ledger.deliveredOutside('ABC-9', PR), false, 'nothing is adopted by itself');
  assert.equal(rec(ledger).status, 'waiting', 'the run is untouched');
  assert.deepEqual(rec(ledger).outsidePr, PR);
  assert.ok(traces.some((l) => /deliveredOutside: ABC-9 .*waiting at a gate.*asks/.test(l)), traces.join('|'));
  const item = queueOf(ledger).items.find((i) => i.key === 'ABC-9')!;
  assert.equal(item.state, 'Delivered outside the run: PR #196');
  const d = buildFocus({ item, now: 1_000_000, record: rec(ledger) }).decision!;
  assert.deepEqual(d.buttons.map((b) => [b.id, b.label]), [['outside-adopt', 'Adopt'], ['outside-keep', 'Keep the run']]);
});

test('D4 (9): Adopt marks the ticket delivered, closes the pending gate and keeps the worktree; Keep the run clears the question and does not ask again for that PR', () => {
  const a = rig();
  a.ledger.startRun('ABC-9', 'Thing');
  a.ledger.gate('ABC-9', 'validation', 'Validate?');
  a.ledger.patchRun('ABC-9', { worktrees: [{ repo: 'acme/api', path: '/wt/abc-9' }] });
  a.ledger.deliveredOutside('ABC-9', PR);
  assert.equal(a.ledger.adoptOutside('ABC-9'), true);
  const r = rec(a.ledger);
  assert.deepEqual([r.status, r.stage, r.gate, r.outsidePr, r.result], ['done', 'PR', undefined, undefined, 'PR acme/api#196 is open']);
  assert.deepEqual(r.worktrees, [{ repo: 'acme/api', path: '/wt/abc-9' }], 'the worktree is kept');
  assert.match(r.log ?? '', /adopted by you/);
  const k = rig();
  k.ledger.startRun('ABC-9', 'Thing');
  k.ledger.gate('ABC-9', 'validation', 'Validate?');
  k.ledger.deliveredOutside('ABC-9', PR);
  assert.equal(k.ledger.keepOutside('ABC-9'), true);
  assert.equal(rec(k.ledger).status, 'waiting');
  assert.equal(rec(k.ledger).outsidePr, undefined);
  assert.equal(k.ledger.deliveredOutside('ABC-9', PR), false);
  assert.equal(rec(k.ledger).outsidePr, undefined, 'not asked again for the same PR');
});

test('D4 (9): a run that is WORKING is not asked yet: it asks at its next gate; and the decline reasons (no run, working) are traced', () => {
  const { ledger, traces } = rig();
  assert.equal(ledger.deliveredOutside('ABC-9', PR), false);
  assert.ok(traces.some((l) => /deliveredOutside: ABC-9 .*no run record/.test(l)));
  ledger.startRun('ABC-9', 'Thing');
  assert.equal(ledger.deliveredOutside('ABC-9', PR), false);
  assert.ok(traces.some((l) => /deliveredOutside: ABC-9 .*working.*next gate/.test(l)));
  assert.equal(queueOf(ledger).items.find((i) => i.key === 'ABC-9')?.state === 'Delivered outside the run: PR #196', false, 'working: not asked yet');
  ledger.gate('ABC-9', 'validation', 'Validate?');
  assert.equal(queueOf(ledger).items.find((i) => i.key === 'ABC-9')!.state, 'Delivered outside the run: PR #196', 'the next gate asks');
});
