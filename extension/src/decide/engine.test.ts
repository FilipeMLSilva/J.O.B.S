import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DecideEngine, keyToAnswer } from './engine.js';
import { FakeDecisionSidecar, FakeNotifier } from './fakePorts.js';
import type { Decision, PendingItem } from './types.js';

function decision(id: string): Decision {
  return {
    id,
    ticket_id: 'T-1',
    question: `${id} keeps failing. What next?`,
    context: 'agent reported failure twice',
    options: [
      { label: 'Retry once more', confidence: 0.71, recommended: true },
      { label: 'Take over yourself', confidence: 0.18, recommended: false },
      { label: 'Park the ticket', confidence: 0.11, recommended: false },
    ],
  };
}

function pendingItem(id: string, raisedAt = 1000): PendingItem {
  return { id, ticketId: 'T-1', kind: 'decision', payload: decision(id), raisedAt };
}

test('refresh loads the pending list from decision/list', async () => {
  const sidecar = new FakeDecisionSidecar((method) => {
    if (method === 'decision/list') return { pending: [pendingItem('d1')] };
    return {};
  });
  const notifier = new FakeNotifier();
  const engine = new DecideEngine(sidecar, notifier);

  const items = await engine.refresh();
  assert.equal(items.length, 1);
  assert.equal(engine.waitingOnMe.length, 1);
  assert.equal(engine.find('d1')?.id, 'd1');
});

test('refresh calls decision/list with empty params', async () => {
  const sidecar = new FakeDecisionSidecar(() => ({ pending: [] }));
  const engine = new DecideEngine(sidecar, new FakeNotifier());
  await engine.refresh();
  assert.equal(sidecar.calls[0]?.method, 'decision/list');
  assert.deepEqual(sidecar.calls[0]?.params, {});
});

test('a newly-arrived item fires exactly one notify, not one per item', async () => {
  let pending: PendingItem[] = [];
  const sidecar = new FakeDecisionSidecar(() => ({ pending }));
  const notifier = new FakeNotifier();
  const engine = new DecideEngine(sidecar, notifier);

  await engine.refresh(); // nothing pending yet
  assert.equal(notifier.calls.length, 0);

  pending = [pendingItem('d1'), pendingItem('d2')];
  await engine.refresh(); // two new items arrive together
  assert.equal(notifier.calls.length, 1, 'one toast for the whole batch, never one per item');
  assert.equal(notifier.calls[0], 2);
});

test('a question still open when VS Code closed is told once by the next window, and can be answered there', async () => {
  let pending = [pendingItem('d1'), pendingItem('d2')]; // what the sidecar keeps on disk (its own tests: kill_mid_stop_and_resume)
  const sidecar = new FakeDecisionSidecar(() => ({ pending }));
  await new DecideEngine(sidecar, new FakeNotifier()).refresh();

  const told = new FakeNotifier();
  const next = new DecideEngine(sidecar, told); // VS Code was closed and opened again
  assert.deepEqual([...next.waitingOnMe], []);
  await next.refresh();
  assert.deepEqual(told.calls, [2], 'one toast, with how many wait');
  await next.answer('d1', { kind: 'chosen', option: 1, why: null });
  pending = [pendingItem('d2')];
  await next.refresh();
  assert.deepEqual([next.waitingOnMe.map((i) => i.id), told.calls], [['d2'], [2]], 'the one that is left is not told again');
});

test('refreshing with no new items does not notify again', async () => {
  const pending = [pendingItem('d1')];
  const sidecar = new FakeDecisionSidecar(() => ({ pending }));
  const notifier = new FakeNotifier();
  const engine = new DecideEngine(sidecar, notifier);

  await engine.refresh();
  await engine.refresh();
  assert.equal(notifier.calls.length, 1, 'no new items on the second refresh, so no second toast');
});

test('an item leaving the pending list (already answered elsewhere) triggers no notify', async () => {
  let pending = [pendingItem('d1')];
  const sidecar = new FakeDecisionSidecar(() => ({ pending }));
  const notifier = new FakeNotifier();
  const engine = new DecideEngine(sidecar, notifier);

  await engine.refresh();
  pending = [];
  await engine.refresh();
  assert.equal(notifier.calls.length, 1);
  assert.equal(engine.waitingOnMe.length, 0);
});

test('answer calls decision/answer and removes the item from waitingOnMe', async () => {
  let pending = [pendingItem('d1')];
  const sidecar = new FakeDecisionSidecar((method) => {
    if (method === 'decision/list') return { pending };
    if (method === 'decision/answer') return { outcome: { status: 'failed' } };
    return {};
  });
  const engine = new DecideEngine(sidecar, new FakeNotifier());
  await engine.refresh();

  const result = await engine.answer('d1', { kind: 'chosen', option: 1, why: null });
  assert.deepEqual(result, { outcome: { status: 'failed' } });
  assert.equal(engine.waitingOnMe.length, 0);

  const answerCall = sidecar.calls.find((c) => c.method === 'decision/answer');
  assert.deepEqual(answerCall?.params, { id: 'd1', answer: { kind: 'chosen', option: 1, why: null } });
});

test('init calls decision/init with the storage path', async () => {
  const sidecar = new FakeDecisionSidecar((method) => {
    if (method === 'decision/init') return { pendingCount: 2, ledgerCount: 5 };
    return {};
  });
  const engine = new DecideEngine(sidecar, new FakeNotifier());
  const result = await engine.init('/store');
  assert.deepEqual(result, { pendingCount: 2, ledgerCount: 5 });
  assert.deepEqual(sidecar.calls[0], { method: 'decision/init', params: { storagePath: '/store' } });
});

// keyToAnswer

test('keys 1-3 pick that option', () => {
  const d = decision('d1');
  assert.deepEqual(keyToAnswer('1', d, () => undefined), { kind: 'chosen', option: 1, why: null });
  assert.deepEqual(keyToAnswer('2', d, () => undefined), { kind: 'chosen', option: 2, why: null });
  assert.deepEqual(keyToAnswer('3', d, () => undefined), { kind: 'chosen', option: 3, why: null });
});

test('key 4 picks Other using the current other-text', () => {
  const d = decision('d1');
  const answer = keyToAnswer('4', d, () => 'rebase onto main first');
  assert.deepEqual(answer, { kind: 'other', text: 'rebase onto main first', why: null });
});

test('key "o" (case-insensitive) also picks Other', () => {
  const d = decision('d1');
  assert.deepEqual(keyToAnswer('o', d, () => 'x'), { kind: 'other', text: 'x', why: null });
  assert.deepEqual(keyToAnswer('O', d, () => 'x'), { kind: 'other', text: 'x', why: null });
});

test('key 4 with empty other-text is not a valid pick', () => {
  const d = decision('d1');
  assert.equal(keyToAnswer('4', d, () => ''), undefined);
  assert.equal(keyToAnswer('4', d, () => undefined), undefined);
  assert.equal(keyToAnswer('4', d, () => '   '), undefined);
});

test('a key beyond the number of options is not a valid pick', () => {
  const d: Decision = { ...decision('d1'), options: decision('d1').options.slice(0, 2) };
  assert.equal(keyToAnswer('3', d, () => undefined), undefined);
});

test('an unrelated key is not a valid pick', () => {
  const d = decision('d1');
  assert.equal(keyToAnswer('q', d, () => undefined), undefined);
  assert.equal(keyToAnswer('0', d, () => undefined), undefined);
  assert.equal(keyToAnswer('Enter', d, () => undefined), undefined);
});
