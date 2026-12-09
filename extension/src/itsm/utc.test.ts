// Journal stamps are compared as instants in UTC, never as strings across time zones. The record's own text
// (`comments_and_work_notes`, the fallback when sys_journal_field is hidden) shows the PERSON's zone; the update stamp is stored UTC.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shownToUtc, zoneOffsetMs } from '../servicenow/client.js';
import type { FakeRow } from '../servicenow/fakeSnow.js';
import { ItsmFeed } from './feed.js';
import { journalChanges } from './diff.js';
import { itsmTables, makeSnow, sid } from './testKit.js';
import type { ItsmRecord } from './types.js';

const ME = { userName: 'alice', name: 'Alice Example' };
const stamp = (utc: string, shown: string): FakeRow[string] => ({ value: utc, display: shown });

/** A rig whose user lives `hours` ahead of (or behind) UTC: every datetime comes stored in UTC and shown in that zone. */
function rig(hours: number) {
  const made = makeSnow({ journalTableHidden: true });
  made.fake.tables.incident = made.fake.tables.task; // the ticket is read by its own class's table too, as the real instance allows
  const row = (made.fake.tables.task as FakeRow[]).find((r) => r.number === 'INC0000001')!;
  const shown = (utc: string): string => new Date(Date.parse(`${utc.replace(' ', 'T')}Z`) + hours * 3600_000).toISOString().slice(0, 19).replace('T', ' ');
  const setUpdated = (utc: string): void => {
    row.sys_updated_on = stamp(utc, shown(utc));
    row.sys_mod_count = String(Number(row.sys_mod_count) + 1);
  };
  /** The text of the record's journal, the stamps as the person's zone shows them. */
  const setJournal = (entries: { utc: string; by: string; text: string }[]): void => {
    row.comments_and_work_notes = entries.map((e) => `${shown(e.utc)} - ${e.by} (Additional comments)\n${e.text}\n\n`).join('');
  };
  setUpdated('2026-11-16 10:00:00');
  return { ...made, row, setUpdated, setJournal, shown };
}

test('the zone offset is read off a datetime field as stored and as shown', () => {
  assert.equal(zoneOffsetMs({ value: '2026-11-16 10:00:00', display: '2026-11-16 19:00:00' }), 9 * 3600_000);
  assert.equal(zoneOffsetMs({ value: '2026-11-16 10:00:00', display: '2026-11-16 02:00:00' }), -8 * 3600_000);
  assert.equal(zoneOffsetMs({ value: '2026-11-16 10:00:00', display: '2026-11-16 10:00:00' }), 0);
  assert.equal(zoneOffsetMs(undefined), 0);
  assert.equal(shownToUtc('2026-11-16 19:05:00', 9 * 3600_000), '2026-11-16 10:05:00');
  assert.equal(shownToUtc('2026-11-16 01:30:00', 9 * 3600_000), '2026-11-15 16:30:00', 'across midnight');
  assert.equal(shownToUtc('not a stamp', 3600_000), 'not a stamp');
});

for (const hours of [9, -8]) {
  test(`the client's fallback journal comes back in UTC for a user ${hours > 0 ? '+' : ''}${hours} h from UTC`, async () => {
    const r = rig(hours);
    r.setJournal([{ utc: '2026-11-16 10:05:00', by: 'Bob Other', text: 'newer' }, { utc: '2026-11-16 09:30:00', by: 'Bob Other', text: 'older' }]);
    const entries = await r.snow.journal(r.row.sys_id as string, 5, 'incident');
    assert.deepEqual(entries.map((e) => e.at), ['2026-11-16 10:05:00', '2026-11-16 09:30:00']);
  });

  test(`the poll tells exactly the comments newer than the last update, for a user ${hours > 0 ? '+' : ''}${hours} h from UTC`, async () => {
    const r = rig(hours);
    r.setJournal([{ utc: '2026-11-16 09:30:00', by: 'Bob Other', text: 'old, before the baseline' }]);
    const raised: string[] = [];
    const feed = new ItsmFeed({ client: () => r.snow, notify: (c) => raised.push(c.text), log: () => undefined, now: () => Date.UTC(2026, 10, 16, 10, 30) });
    await feed.poll();
    r.setUpdated('2026-11-16 10:10:00');
    r.setJournal([{ utc: '2026-11-16 10:05:00', by: 'Bob Other', text: 'the customer answered' }, { utc: '2026-11-16 09:30:00', by: 'Bob Other', text: 'old, before the baseline' }]);
    await feed.poll();
    const told = raised.filter((t) => /commented on/.test(t));
    assert.equal(told.length, 1, told.join(' | '));
    assert.match(told[0]!, /the customer answered/);
  });
}

test('journalChanges compares instants: the same stamps give the same answer whichever way they are written', () => {
  const rec = { number: 'INC1', sysId: sid(1), shortDescription: 'x', updatedAt: '2026-11-16 10:00:00' } as ItsmRecord;
  const e = (at: string) => ({ field: 'comments' as const, text: 't', by: 'Bob', at });
  assert.equal(journalChanges(rec, rec, [e('2026-11-16 10:05:00')], ME, 0).length, 1);
  assert.equal(journalChanges(rec, rec, [e('2026-11-16 09:59:59')], ME, 0).length, 0);
  assert.equal(journalChanges(rec, rec, [e('2026-11-16T10:05:00Z')], ME, 0).length, 1, 'an ISO stamp is the same instant');
  assert.equal(journalChanges(rec, rec, [e('2026-11-16T09:00:00Z')], ME, 0).length, 0, 'an ISO stamp from before is not new (a string compare would say it is)');
  assert.equal(journalChanges(rec, rec, [e('2026-11-16 10:05:00')], { userName: 'bob', name: 'Bob' }, 0).length, 0, 'my own comment is not told');
});

void itsmTables;
