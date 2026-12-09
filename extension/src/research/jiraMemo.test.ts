import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { JiraResearchContext } from '../jira/research.js';
import { memoResearch, type ResearchReader } from './jiraMemo.js';

function counting(fail = false): { port: ResearchReader; calls: string[] } {
  const calls: string[] = [];
  const port: ResearchReader = {
    async researchContext(key) {
      calls.push(key);
      if (fail) throw new Error('jira down');
      return { key } as unknown as JiraResearchContext;
    },
    async attachmentText() {
      return undefined;
    },
  };
  return { port, calls };
}

test('the source and the sensitive scan share one read of the same ticket', async () => {
  const { port, calls } = counting();
  const m = memoResearch(port);
  await Promise.all([m.researchContext('ABC-1'), m.researchContext('ABC-1')]);
  await m.researchContext('ABC-1');
  assert.deepEqual(calls, ['ABC-1']);
});

test('another ticket is its own read', async () => {
  const { port, calls } = counting();
  const m = memoResearch(port);
  await m.researchContext('ABC-1');
  await m.researchContext('ABC-2');
  assert.deepEqual(calls, ['ABC-1', 'ABC-2']);
});

test('after the ttl the ticket is read again', async () => {
  const { port, calls } = counting();
  let t = 0;
  const m = memoResearch(port, 1000, () => t);
  await m.researchContext('ABC-1');
  t = 999;
  await m.researchContext('ABC-1');
  t = 1000;
  await m.researchContext('ABC-1');
  assert.deepEqual(calls, ['ABC-1', 'ABC-1']);
});

test('a failed read is not kept: the next caller tries again', async () => {
  const { port, calls } = counting(true);
  const m = memoResearch(port);
  await assert.rejects(m.researchContext('ABC-1'));
  await new Promise((r) => setImmediate(r));
  await assert.rejects(m.researchContext('ABC-1'));
  assert.deepEqual(calls, ['ABC-1', 'ABC-1']);
});
