import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReviewDrafter } from '../viewers/reviewDrafter.js';
import { flowWrites } from './writePorts.js';

const world = (staged: unknown, ticket: string | undefined = 'ABC-1') => {
  const calls: unknown[][] = [];
  const drafter = { stage: async (r: unknown) => (calls.push(['stage', r]), staged), post: async (id: string, o: unknown) => (calls.push(['post', id, o]), { posted: true, message: 'Posted.' }) } as unknown as ReviewDrafter;
  return { calls, w: flowWrites({ drafter: () => drafter, jira: () => undefined, cwd: () => undefined, ticketOf: async () => ticket, madeMine: async () => undefined }) };
};

test('an approved review is recorded first and then posted as a comment, never as an approval', async () => {
  const { calls, w } = world({ kind: 'staged', decisionId: 'd1' });
  assert.equal((await w.postReview({ repo: 'acme/widget', number: 7, body: 'My words' })).posted, true);
  assert.deepEqual(calls, [['stage', { key: 'ABC-1', repo: 'acme/widget', number: 7, body: 'My words', notAddressed: 0, partly: 0 }], ['post', 'd1', { verdict: 'comment' }]]);
});

test('what could not be recorded is not posted, and says why', async () => {
  const { calls, w } = world({ kind: 'refused', message: 'This is your own pull request.' }, undefined);
  assert.deepEqual(await w.postReview({ repo: 'acme/widget', number: 7, body: 'x' }), { posted: false, message: 'This is your own pull request.' });
  assert.deepEqual(calls.map((c) => c[0]), ['stage']);
});

test('without Jira a write says so', () => {
  assert.throws(() => world({}).w.jira(), /still starting/);
});
