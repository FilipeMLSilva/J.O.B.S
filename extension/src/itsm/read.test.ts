// M1: the ITSM read layer over the real client and the in-memory ServiceNow: who is "mine" (four ways), the SLA rows, the state choices per
// table, read only, and the failures it names.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ItsmNotConfigured, mineQuery, readItsm, snowTime } from './read.js';
import { itsmTables, makeSnow, ME, MY_GROUP, taskRow, sid } from './testKit.js';

test('the read finds a task that is mine in any of the four ways, and nothing else', async () => {
  const { snow } = makeSnow();
  const snap = await readItsm(snow, { now: () => 5 });
  assert.deepEqual(snap.records.map((r) => r.number).sort(), ['CHG0000004', 'INC0000001', 'INC0000002', 'RITM0000003']);
  const by = Object.fromEntries(snap.records.map((r) => [r.number, r]));
  assert.equal(by.INC0000001!.assignedToMe, true);
  assert.equal(by.INC0000002!.inMyGroup, true);
  assert.equal(by.INC0000002!.assignedToMe, false);
  assert.equal(by.RITM0000003!.watching, true);
  assert.equal(by.CHG0000004!.openedByMe, true);
  assert.equal(snap.me.userName, 'alice');
  assert.deepEqual(snap.groups.map((g) => g.name), ['Payments']);
  assert.equal(snap.readAt, 5);
});

test('every task class is kept with its sys_class_name and the state as value plus the instance label', async () => {
  const { snow } = makeSnow();
  const snap = await readItsm(snow);
  const by = Object.fromEntries(snap.records.map((r) => [r.number, r]));
  assert.equal(by.INC0000001!.table, 'incident');
  assert.equal(by.INC0000001!.className, 'Incident');
  assert.equal(by.RITM0000003!.table, 'sc_req_item');
  assert.deepEqual(by.RITM0000003!.state, { value: '2', label: 'Work in Progress' });
  assert.equal(by.CHG0000004!.table, 'change_request');
  assert.equal(by.INC0000001!.shortDescription, 'assigned to me');
});

test('each record carries its task_sla rows: percentage, breached, planned end (UTC) and stage', async () => {
  const { snow } = makeSnow();
  const snap = await readItsm(snow);
  const inc1 = snap.records.find((r) => r.number === 'INC0000001')!;
  assert.equal(inc1.sla.length, 2);
  const res = inc1.sla.find((s) => s.name === 'Resolution 4h')!;
  assert.equal(res.percentage, 82);
  assert.equal(res.breached, false);
  assert.equal(res.stage, 'in_progress');
  assert.equal(res.plannedEnd, Date.UTC(2026, 10, 16, 15, 8, 0));
  assert.equal(snap.records.find((r) => r.number === 'CHG0000004')!.sla.length, 0);
});

test('the state choices come per table from the instance, once per session', async () => {
  const { snow, fake } = makeSnow();
  const cache = new Map();
  const snap = await readItsm(snow, { choices: cache });
  assert.deepEqual(Object.keys(snap.choices).sort(), ['change_request', 'incident', 'sc_req_item']);
  assert.ok(snap.choices.incident!.some((c) => c.value === '6' && c.label === 'Resolved'));
  const metaCalls = fake.requests.filter((r) => r.path.startsWith('/api/now/ui/meta')).length;
  await readItsm(snow, { choices: cache });
  assert.equal(fake.requests.filter((r) => r.path.startsWith('/api/now/ui/meta')).length, metaCalls, 'the second poll does not read the metadata again');
});

test('the read is read only: nothing but GETs reach the instance', async () => {
  const { snow, fake } = makeSnow();
  await readItsm(snow);
  assert.equal(fake.writes().length, 0);
  assert.ok(fake.requests.every((r) => r.method === 'GET' || r.path.endsWith('oauth_token.do')));
});

test('nobody signed in, or an unknown JOBS_SERVICENOW_USER, says so (ItsmNotConfigured)', async () => {
  await assert.rejects(() => readItsm(makeSnow({}, null).snow), ItsmNotConfigured);
  await assert.rejects(() => readItsm(makeSnow({}, 'nobody').snow), /No ServiceNow user has the user name 'nobody'/);
});

test('a hold reason and the watch list are read; a user with no group still reads the other three ways', async () => {
  const t = itsmTables();
  t.sys_user_grmember = [];
  t.task!.push(taskRow({ id: sid(7), number: 'INC0000007', cls: 'incident', clsLabel: 'Incident', desc: 'held', state: ['3', 'On Hold'], assignee: [ME, 'Alice Example'], hold: 'Awaiting caller' }));
  const { snow } = makeSnow({ tables: t });
  const snap = await readItsm(snow);
  assert.deepEqual(snap.groups, []);
  assert.equal(snap.records.find((r) => r.number === 'INC0000007')!.holdReason, 'Awaiting caller');
  assert.equal(snap.records.some((r) => r.number === 'INC0000002'), false, 'no group: the unassigned group ticket is not mine');
});

test('mineQuery: four ORed ways, and a bad id cannot break out of the query', () => {
  assert.equal(mineQuery(ME, [MY_GROUP]), `active=true^assigned_to=${ME}^ORassignment_groupIN${MY_GROUP}^ORwatch_listLIKE${ME}^ORopened_by=${ME}`);
  assert.equal(mineQuery(ME, ['x^y']), `active=true^assigned_to=${ME}^ORwatch_listLIKE${ME}^ORopened_by=${ME}`);
  assert.throws(() => mineQuery('1^active=false', []), /not a sys_id/);
});

test('snowTime reads ServiceNow stamps as UTC and nothing else as a guess', () => {
  assert.equal(snowTime('2026-11-16 15:08:00'), Date.UTC(2026, 10, 16, 15, 8, 0));
  assert.equal(snowTime(''), undefined);
  assert.equal(snowTime('soon'), undefined);
});
