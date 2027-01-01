import assert from 'node:assert/strict';
import { test } from 'node:test';
import { OneTicket } from './oneTicket.js';

test('two askers in the same moment make one ticket; a failed one may be tried again', async () => {
  const one = new OneTicket();
  let made = 0;
  let key: string | undefined;
  const make = async () => (await new Promise((r) => setTimeout(r, 5)), made++, (key = 'ACME-7'), { key });
  const [a, b, other] = await Promise.all([one.run('adhoc-1', () => key, make), one.run('adhoc-1', () => key, make), one.run('adhoc-2', () => undefined, async () => 'its own')]);
  assert.deepEqual(a, { key: 'ACME-7' });
  assert.match((b as { error: string }).error, /right now/);
  assert.equal(other, 'its own');
  assert.match(((await one.run('adhoc-1', () => key, make)) as { error: string }).error, /is ACME-7 already/);
  assert.equal(made, 1);
  await assert.rejects(one.run('adhoc-3', () => undefined, async () => { throw new Error('Jira is down'); }));
  assert.equal(await one.run('adhoc-3', () => undefined, async () => 'made'), 'made');
});
