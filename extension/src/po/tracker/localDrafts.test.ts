// The local drafts laid over the last tracker read: a draft's row is rebuilt from its creation record, so it moves between Needs you and Running as the draft
// changes, with no Jira read; what Jira gave stays; a created draft is gone.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withLocalDrafts, buildTracker } from './model.js';
import type { CreationRecord } from './types.js';

const rec = (number: string, status: CreationRecord['status'], over: Partial<CreationRecord> = {}): CreationRecord => ({ number, kind: 'ticket', title: 'New ticket', project: 'SHOP', status, startedAt: 1, updatedAt: 5, ...over });
const base = buildTracker({
  jira: [{ id: 'needs-you:SHOP-41', group: 'needs-you', kind: 'pending', key: 'SHOP-41', project: 'SHOP', title: 'Refund window', pill: 'Decide', tone: 'yellow', detail: 'Moved to Pending', priority: 0.2, since: 1, updatedAt: 1 }],
  agents: [],
  creations: [],
});

test('a draft waiting on the person joins Needs you after what Jira gave (Decide); the Jira rows stay', () => {
  const v = withLocalDrafts(base, [rec('Ticket #1', 'gaps', { gapsOpen: 4 })]);
  assert.deepEqual(v.needsYou.map((i) => [i.key, i.pill]), [['SHOP-41', 'Decide'], ['Ticket #1', 'Decide']]);
  assert.equal(v.needYouCount, 2);
  assert.equal(v.running.length, 0);
});

test('the same draft while a proposal is written is Running (Creating); one row, one group', () => {
  const v = withLocalDrafts(base, [rec('Ticket #1', 'drafting')]);
  assert.deepEqual(v.running.map((i) => [i.key, i.pill]), [['Ticket #1', 'Creating']]);
  assert.equal(v.needsYou.some((i) => i.key === 'Ticket #1'), false);
});

test('a read that already holds the draft is replaced by the live record, not doubled; created and abandoned ones are gone; batches are left alone', () => {
  const stale = buildTracker({ jira: [], agents: [], creations: [rec('Ticket #1', 'gaps', { gapsOpen: 6, title: 'Old title' }), { ...rec('Batch #1', 'drafting', { count: 3 }), kind: 'batch' }] });
  const v = withLocalDrafts(stale, [rec('Ticket #1', 'review', { title: 'Keep the basket' }), rec('Ticket #2', 'created', { createdKey: 'SHOP-9' })]);
  assert.deepEqual(v.needsYou.map((i) => [i.key, i.pill, i.title]), [['Ticket #1', 'Review', 'Keep the basket']]);
  assert.deepEqual(v.running.map((i) => i.key), ['Batch #1'], 'a batch row from the read stays');
  assert.equal(v.needsYou.some((i) => i.key === 'Ticket #2'), false);
});

test('with nothing read yet the drafts still show', () => {
  const v = withLocalDrafts({ needsYou: [], running: [], watching: [], needYouCount: 0, watchingCount: 0, needsSetup: false }, [rec('Ticket #1', 'gaps', { gapsOpen: 6 })]);
  assert.equal(v.needsYou.length, 1);
  assert.equal(v.needYouCount, 1);
});
