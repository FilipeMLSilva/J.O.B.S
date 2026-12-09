// The read-only ITSM research source: which ITSM tickets stand for the Jira ticket, what is read of them, and the quiet ways out.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SnowLoginNeeded, SnowNotFound } from '../servicenow/errors.js';
import type { SnowJournalEntry, SnowRecord } from '../servicenow/types.js';
import { createItsmSource, itsmNumbersFor, type ItsmResearchReader } from './itsmSource.js';
import type { ResearchTicket } from './sources.js';

const BUDGET = { maxChars: 3_000 };
const f = (value: string, display = value) => ({ value, display });
const RECORD: SnowRecord = { sys_id: f('a'.repeat(32)), number: f('INC0012345'), short_description: f('Refund total off by a cent'), description: f('The customer was refunded 9.99 instead of 10.00.'), state: f('2', 'In Progress'), priority: f('3', '3 - Moderate') };

function fakeSnow(o: { fail?: (n: string) => Error | undefined } = {}) {
  const calls: string[] = [];
  const client: ItsmResearchReader = {
    async find(ref, table, fields) {
      calls.push(`find ${ref}${table ? ` ${table}` : ''} ${fields?.join(',')}`);
      const err = o.fail?.(ref);
      if (err) throw err;
      return { table: 'incident', record: { ...RECORD, number: f(ref) } };
    },
    async journal(sysId, max, table): Promise<SnowJournalEntry[]> {
      calls.push(`journal ${sysId.slice(0, 4)} ${max} ${table}`);
      return [{ field: 'work_notes', text: 'Rounding happens twice in refundTotal.', by: 'A. Agent', at: '2026-11-16 10:00:00' }];
    },
  };
  return { client, calls };
}

const ticket = (description: string): ResearchTicket => ({ key: 'ABC-7', title: 'Refund rounding', description });

test('itsmNumbersFor: the stored links first, then known ITSM numbers named in the text, without repeats, capped', () => {
  assert.deepEqual(itsmNumbersFor(ticket('From INC0099999 and RITM0045120; build20261117 is not one; again INC0012345.'), ['inc0012345'], 5), ['INC0012345', 'INC0099999', 'RITM0045120']);
  assert.deepEqual(itsmNumbersFor(ticket('INC0000001 INC0000002 INC0000003'), []), ['INC0000001', 'INC0000002']);
  assert.deepEqual(itsmNumbersFor(ticket('Nothing from ITSM.'), []), []);
});

test('no ITSM ticket for this Jira key: no call', async () => {
  const s = fakeSnow();
  const src = createItsmSource({ client: () => s.client, linked: () => [], report: () => assert.fail('no report') });
  assert.deepEqual(await src.gather(ticket('Nothing from ITSM.'), BUDGET), []);
  assert.equal(s.calls.length, 0);
});

test('a linked ITSM ticket: the record and its latest notes, as one block', async () => {
  const s = fakeSnow();
  const src = createItsmSource({ client: () => s.client, linked: (k) => (k === 'ABC-7' ? ['INC0012345'] : []), report: () => assert.fail('no report') });
  const blocks = await src.gather(ticket('Refunds are off.'), BUDGET);
  assert.deepEqual(s.calls, ['find INC0012345 number,short_description,description,state,priority,sys_updated_on', 'journal aaaa 4 incident']);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.source, 'itsm');
  assert.equal(blocks[0]!.title, 'ITSM INC0012345: Refund total off by a cent');
  assert.equal(blocks[0]!.ref, 'INC0012345');
  assert.match(blocks[0]!.text, /state In Progress · priority 3 - Moderate/);
  assert.match(blocks[0]!.text, /Description: The customer was refunded/);
  assert.match(blocks[0]!.text, /A\. Agent \(work note\): Rounding happens twice/);
});

test('signed out: [] and one trace line, no further read; ITSM off: [] and one trace line; a missing record is skipped', async () => {
  const lines: string[] = [];
  const out = fakeSnow({ fail: () => new SnowLoginNeeded('expired') });
  const src = createItsmSource({ client: () => out.client, report: () => assert.fail('no report'), trace: (l) => lines.push(l) });
  assert.deepEqual(await src.gather(ticket('From INC0012345 and INC0099999.'), BUDGET), []);
  assert.equal(out.calls.length, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /not configured or not signed in/);
  const off = createItsmSource({ client: () => undefined, report: () => assert.fail('no report'), trace: (l) => lines.push(l) });
  assert.deepEqual(await off.gather(ticket('From INC0012345.'), BUDGET), []);
  assert.match(lines.at(-1)!, /ITSM is off/);
  const missing = fakeSnow({ fail: (n) => (n === 'INC0099999' ? new SnowNotFound(`incident record ${n}`) : undefined) });
  const some = createItsmSource({ client: () => missing.client, report: () => assert.fail('no report'), trace: (l) => lines.push(l) });
  assert.deepEqual((await some.gather(ticket('From INC0099999 and INC0012345.'), BUDGET)).map((b) => b.ref), ['INC0012345']);
});

test('an unexpected failure: [] and one report per episode', async () => {
  const reports: string[] = [];
  const s = fakeSnow({ fail: () => new Error('socket hang up') });
  const src = createItsmSource({ client: () => s.client, report: (w) => reports.push(w) });
  assert.deepEqual(await src.gather(ticket('INC0012345'), BUDGET), []);
  assert.deepEqual(await src.gather(ticket('INC0012345'), BUDGET), []);
  assert.equal(reports.length, 1);
});
