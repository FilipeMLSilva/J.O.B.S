import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DocsReindexEngine } from './engine.js';
import { FakeDocsIndexer, FakeFileWatcher, FakeScheduler } from './fakePorts.js';

function build(overrides: { debounceMs?: number } = {}) {
  const watcher = new FakeFileWatcher();
  const indexer = new FakeDocsIndexer();
  const scheduler = new FakeScheduler();
  const logs: string[] = [];
  const engine = new DocsReindexEngine({
    watcher,
    indexer,
    scheduler,
    debounceMs: overrides.debounceMs,
    log: (message) => logs.push(message),
  });
  return { watcher, indexer, scheduler, logs, engine };
}

test('a markdown change does not reindex until the debounce window elapses', () => {
  const { watcher, indexer, scheduler, engine } = build();
  engine.start();

  watcher.fire();
  assert.equal(indexer.incrementalCalls, 0, 'must not fire before the debounce timer runs');
  assert.equal(scheduler.pendingCount, 1);

  scheduler.flush();
  assert.equal(indexer.incrementalCalls, 1);
});

test('a burst of changes before the debounce fires is coalesced into one incremental reindex', () => {
  const { watcher, indexer, scheduler, engine } = build();
  engine.start();

  watcher.fire();
  watcher.fire();
  watcher.fire();
  watcher.fire();
  assert.equal(scheduler.pendingCount, 1, 'each new event should reset the same single pending timer');

  scheduler.flush();
  assert.equal(indexer.incrementalCalls, 1, 'a burst of saves must produce exactly one reindex call');
});

test('two separate bursts, each allowed to settle, produce two reindex calls', () => {
  const { watcher, indexer, scheduler, engine } = build();
  engine.start();

  watcher.fire();
  scheduler.flush();
  watcher.fire();
  scheduler.flush();

  assert.equal(indexer.incrementalCalls, 2);
});

test('the default debounce window is used when none is supplied', () => {
  const { watcher, scheduler, engine } = build();
  engine.start();
  watcher.fire();
  assert.equal(scheduler.lastDelayMs, 1500);
});

test('a custom debounce window is honoured', () => {
  const { watcher, scheduler, engine } = build({ debounceMs: 250 });
  engine.start();
  watcher.fire();
  assert.equal(scheduler.lastDelayMs, 250);
});

test('reindexFullCommand runs a full rebuild immediately, without touching the scheduler', async () => {
  const { indexer, scheduler, engine } = build();
  const status = await engine.reindexFullCommand();

  assert.equal(indexer.fullCalls, 1);
  assert.equal(indexer.incrementalCalls, 0);
  assert.equal(scheduler.pendingCount, 0);
  assert.ok(status);
});

test('a failed incremental reindex is logged, not thrown', () => {
  const { watcher, indexer, scheduler, logs, engine } = build();
  indexer.failNext = 'incremental';
  engine.start();

  watcher.fire();
  assert.doesNotThrow(() => scheduler.flush());
  // The rejection is handled asynchronously (a `.catch` on a promise); give
  // it a microtask turn before asserting the log landed.
  return Promise.resolve().then(() => {
    assert.equal(logs.length, 1);
    assert.match(logs[0], /incremental reindex failed/);
  });
});

test('a failed full reindex is logged and resolves to undefined rather than throwing', async () => {
  const { indexer, logs, engine } = build();
  indexer.failNext = 'full';

  const status = await engine.reindexFullCommand();

  assert.equal(status, undefined);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /full reindex failed/);
});

test('dispose stops watching and cancels a pending debounce', () => {
  const { watcher, indexer, scheduler, engine } = build();
  engine.start();
  watcher.fire();
  assert.equal(scheduler.pendingCount, 1);
  assert.equal(watcher.listenerCount, 1);

  engine.dispose();
  assert.equal(scheduler.pendingCount, 0, 'the pending timer must be cancelled');
  assert.equal(watcher.listenerCount, 0, 'the watcher subscription must be disposed');

  watcher.fire(); // no listeners left; must be a no-op
  assert.equal(indexer.incrementalCalls, 0);
});
