// The ITSM filter. No filter by default; an encoded query is ANDed with the base scope and can only narrow it (^OR inside it stays
// inside, a leading OR and ^NQ are refused); the test read shows the count, ServiceNow's own error for an invalid query, and a reason for an empty list.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { andFilter, checkFilter } from './filter.js';
import { effectiveFilter, savedFilterQuery, savedFilters, testFilter } from './filterTest.js';
import { mineQuery, readItsm } from './read.js';
import { itsmTables, makeSnow, ME, MY_GROUP, sid } from './testKit.js';

const BASE = mineQuery(ME, [MY_GROUP]);
const numbers = async (filter?: string, snow = makeSnow().snow): Promise<string[]> => (await readItsm(snow, { filter })).records.map((r) => r.number).sort();

test('no filter is the default: the base scope, unchanged, byte for byte', async () => {
  assert.equal(andFilter(BASE, undefined), BASE);
  assert.equal(andFilter(BASE, ''), BASE);
  assert.equal(andFilter(BASE, '   '), BASE);
  assert.deepEqual(await numbers(), ['CHG0000004', 'INC0000001', 'INC0000002', 'RITM0000003']);
});

test('a filter is ANDed with the base: it narrows', async () => {
  assert.equal(andFilter(BASE, 'state=2'), `${BASE}^state=2`);
  assert.deepEqual(await numbers('state=2'), ['INC0000001', 'RITM0000003']);
  assert.deepEqual(await numbers('state=1'), ['INC0000002']);
});

test('a filter containing ^OR stays inside the base scope: it cannot reach a record that is not yours', async () => {
  // INC0000005 is in state 2 and is not mine: a widening filter would show it.
  const q = 'state=1^ORstate=2';
  assert.equal(andFilter(BASE, q), `${BASE}^state=1^ORstate=2`);
  const got = await numbers(q);
  assert.deepEqual(got, ['INC0000001', 'INC0000002', 'RITM0000003']);
  assert.ok(!got.includes('INC0000005'), 'a record outside the base scope never comes in');
  assert.ok(!got.includes('INC0000006'), 'nor an inactive one');
});

test('a leading OR would join the base scope and widen it: refused with the reason', async () => {
  const c = checkFilter('ORstate=2');
  assert.equal(c.ok, false);
  assert.match(!c.ok ? c.error : '', /starts with OR/);
  assert.throws(() => andFilter(BASE, 'ORstate=2^state=1'), /starts with OR/);
  await assert.rejects(readItsm(makeSnow().snow, { filter: 'ORstate=2' }), /starts with OR/);
  // what it would have done, were it let through: INC0000005 (not mine) comes in
  const { snow } = makeSnow();
  const widened = await snow.queryAll({ table: 'task', query: `${BASE}^ORstate=2`, fields: ['number'] }, 50);
  assert.ok(widened.some((r) => r.number?.value === 'INC0000005'), 'the guard is needed: unguarded, a leading OR leaks a record that is not mine');
  // ORDERBY is not an OR
  assert.deepEqual(checkFilter('ORDERBYnumber'), { ok: true, query: 'ORDERBYnumber' });
});

test('^NQ (a second query: a union) is refused wherever it is', () => {
  for (const q of ['state=1^NQstate=2', 'state=1^NQ', '^NQstate=2', 'state=1^ORstate=3^NQassignment_group=x']) {
    const c = checkFilter(q);
    assert.equal(c.ok, false, q);
    assert.match(!c.ok ? c.error : '', /\^NQ/);
  }
  assert.ok(checkFilter('state=1^ORstate=3').ok);
});

test('lower-case field names that begin with "or" or "nq" are fine: only the keywords count', () => {
  assert.deepEqual(checkFilter('organization=x^nqfield=1'), { ok: true, query: 'organization=x^nqfield=1' });
});

test('stray carets and a trailing ^EQ are tidied; a line break is refused', () => {
  assert.deepEqual(checkFilter('^state=2^'), { ok: true, query: 'state=2' });
  assert.deepEqual(checkFilter('state=2^EQ'), { ok: true, query: 'state=2' });
  assert.equal(checkFilter('state=2\nstate=3').ok, false);
  assert.deepEqual(checkFilter('^^'), { ok: true, query: '' });
});

test('the test read shows the count of records in scope that match', async () => {
  const { snow } = makeSnow();
  assert.deepEqual(await testFilter(snow, 'state=2'), { ok: true, count: 2, capped: false, text: 'The filter matches 2 records in your scope.' });
  const one = await testFilter(snow, 'state=1');
  assert.equal(one.count, 1);
  assert.equal(one.text, 'The filter matches 1 record in your scope.');
  const none = await testFilter(snow, '');
  assert.equal(none.text, 'No filter: 4 records in your scope.');
});

test('a filter that matches nothing says why: valid, and how many the scope holds', async () => {
  const { snow } = makeSnow();
  const r = await testFilter(snow, 'state=99');
  assert.equal(r.ok, true);
  assert.equal(r.count, 0);
  assert.match(r.text, /matches 0 of the 4 records in your scope: it is valid/);
  const empty = makeSnow({ tables: { ...itsmTables(), task: [] } });
  assert.match((await testFilter(empty.snow, 'state=99')).text, /your scope holds none at all/);
});

test("an invalid query shows ServiceNow's own error text, and the list is not shown empty without it", async () => {
  const { snow } = makeSnow({ rejectQuery: (_t, q) => (q.includes('nosuchfield') ? 'Invalid field: nosuchfield on table task' : undefined) });
  const r = await testFilter(snow, 'nosuchfield=1');
  assert.equal(r.ok, false);
  assert.match(r.text, /ServiceNow did not accept it/);
  assert.match(r.text, /Invalid query: Invalid field: nosuchfield on table task/);
  assert.equal(r.count, undefined);
  // the same text reaches the poll, so the failure channel says it
  await assert.rejects(readItsm(snow, { filter: 'nosuchfield=1' }), /Invalid field: nosuchfield/);
});

test('a refused filter is told in the test too, before any read', async () => {
  const { snow, fake } = makeSnow();
  const r = await testFilter(snow, 'state=1^NQstate=2');
  assert.equal(r.ok, false);
  assert.match(r.text, /\^NQ/);
  assert.equal(fake.requests.length, 0, 'nothing was sent');
});

test('nobody signed in: the test says so instead of showing nothing', async () => {
  const { snow } = makeSnow({}, null);
  assert.match((await testFilter(snow, 'state=1')).text, /could not tell who is signed in to ServiceNow/);
});

function withFilters() {
  return makeSnow({
    tables: {
      ...itsmTables(),
      sys_filter: [
        { sys_id: sid(301), title: 'My urgent', table: 'incident', filter: 'state=2', user: ME },
        { sys_id: sid(302), title: 'Shared view', table: 'task', filter: 'state=1', user: '' },
        { sys_id: sid(303), title: 'Someone elses', table: 'incident', filter: 'state=2', user: sid(999) },
        { sys_id: sid(304), title: 'On a CMDB table', table: 'cmdb_ci', filter: 'name=x', user: ME },
        { sys_id: sid(305), title: 'Sneaky', table: 'incident', filter: 'state=1^NQstate=2', user: ME },
      ],
    },
  });
}

test('saved ServiceNow filters: mine and the shared ones, on task tables only', async () => {
  const { snow } = withFilters();
  const r = await savedFilters(snow);
  assert.deepEqual(r.filters.map((f) => f.name).sort(), ['My urgent', 'Shared view', 'Sneaky']);
  assert.equal(r.note, undefined);
});

test('picking a saved filter is the same as pasting its query (and gets the same safety checks)', async () => {
  const { snow } = withFilters();
  assert.deepEqual(await savedFilterQuery(snow, 'my URGENT'), { ok: true, query: 'state=2' });
  const bad = await savedFilterQuery(snow, 'Sneaky');
  assert.equal(bad.ok, false);
  assert.match(!bad.ok ? bad.error : '', /\^NQ/);
  const none = await savedFilterQuery(snow, 'Nope');
  assert.equal(none.ok, false);
  assert.match(!none.ok ? none.error : '', /No saved filter is named 'Nope'/);
  assert.deepEqual(await numbers(await effectiveFilter(snow, { name: 'My urgent' }), snow), ['INC0000001', 'RITM0000003']);
});

test('a pasted query wins over a saved filter name; neither is no filter; an unknown name throws (never a silently empty list)', async () => {
  const { snow } = withFilters();
  assert.equal(await effectiveFilter(snow, { filter: 'state=1', name: 'My urgent' }), 'state=1');
  assert.equal(await effectiveFilter(snow, {}), undefined);
  await assert.rejects(effectiveFilter(snow, { name: 'Nope' }), /No saved filter is named/);
});

test('with no saved filters the note says why', async () => {
  const { snow } = makeSnow({ tables: { ...itsmTables(), sys_filter: [] } });
  assert.match((await savedFilters(snow)).note ?? '', /no saved filters on a task table/);
});
