import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flagFieldId, isFlagged, setFlag } from './flag.js';

test('a flag is the Flagged field holding Impediment (by its id, or any custom field when the id is not known)', () => {
  assert.equal(isFlagged({ customfield_10021: [{ value: 'Impediment' }] }), true);
  assert.equal(isFlagged({ customfield_10021: [{ value: 'Impediment' }] }, 'customfield_10021'), true);
  assert.equal(isFlagged({ customfield_10021: null }, 'customfield_10021'), false);
  assert.equal(isFlagged({ flagged: true }), true);
  assert.equal(isFlagged({ summary: 'x' }), false);
});

test('flag and unflag set the Flagged field through the write funnel; a site without the field is refused in words', async () => {
  const sets: unknown[] = [];
  const jira = { fields: async () => [{ id: 'customfield_1', name: 'Flagged', custom: true }], updateFields: async (_k: string, c: { set?: Record<string, unknown> }) => void sets.push(c.set) };
  assert.equal(await flagFieldId(jira), 'customfield_1');
  assert.deepEqual(await setFlag(jira, 'ABC-1', true, { runId: 'r1' }), { ok: true });
  assert.deepEqual(await setFlag(jira, 'ABC-1', false, { runId: 'r1' }), { ok: true });
  assert.deepEqual(sets, [{ customfield_1: [{ value: 'Impediment' }] }, { customfield_1: null }]);
  const none = await setFlag({ fields: async () => [], updateFields: async () => undefined }, 'ABC-1', true, { runId: 'r1' });
  assert.equal(none.ok, false);
});

test('The Flagged field id is cached per Jira instance, and setFlag writes on the ticket\'s own instance', async () => {
  const { ticketInScope } = await import('../projects/projects.js');
  const host = (): string => ((ticketInScope() ?? '').startsWith('BETA') ? 'https://beta.test' : 'https://alpha.test');
  const writes: Array<{ at: string; set: unknown }> = [];
  const jira = {
    baseUrl: () => host(),
    fields: async () => [{ id: host() === 'https://beta.test' ? 'customfield_222' : 'customfield_111', name: 'Flagged', custom: true }],
    updateFields: async (_k: string, c: { set?: Record<string, unknown> }) => void writes.push({ at: host(), set: c.set }),
  };
  assert.deepEqual(await setFlag(jira, 'ALPHA-1', true, { runId: 'r1' }), { ok: true });
  assert.deepEqual(await setFlag(jira, 'BETA-7', true, { runId: 'r2' }), { ok: true });
  assert.deepEqual(await setFlag(jira, 'BETA-7', false, { runId: 'r3' }), { ok: true });
  assert.deepEqual(writes, [
    { at: 'https://alpha.test', set: { customfield_111: [{ value: 'Impediment' }] } },
    { at: 'https://beta.test', set: { customfield_222: [{ value: 'Impediment' }] } },
    { at: 'https://beta.test', set: { customfield_222: null } },
  ]);
});
