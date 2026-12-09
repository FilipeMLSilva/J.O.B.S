// M4: the ITSM poll over the real client and the in-memory ServiceNow: the baseline, each kind of change (journal, assignment, state, SLA
// colour, a ticket arriving or leaving), the Activity lines, the keep-alive, and the quiet / loud absences.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SnowAuthError, SnowNotConfigured } from '../servicenow/errors.js';
import { createSnowClient } from '../servicenow/factory.js';
import { FakeSnow } from '../servicenow/fakeSnow.js';
import { ItsmActivity, memoryActivityStore } from './activity.js';
import type { ItsmChange } from './diff.js';
import { ItsmFeed, type ItsmClientPort } from './feed.js';
import { BOB, itsmTables, makeSnow, ME, sid, taskRow } from './testKit.js';

type Rows = ReturnType<typeof itsmTables>;
const task = (t: Rows, number: string) => (t.task as Record<string, unknown>[]).find((r) => (r.number as string) === number)!;

function harness(o: { client?: () => ItsmClientPort | undefined } = {}) {
  const made = makeSnow();
  const logs: string[] = [];
  const raised: ItsmChange[] = [];
  const activity = new ItsmActivity(memoryActivityStore());
  let clock = Date.UTC(2026, 10, 16, 10, 0, 0);
  const feed = new ItsmFeed({ client: o.client ?? (() => made.snow), notify: (c) => raised.push(c), activity, log: (l) => logs.push(l), now: () => clock });
  return { ...made, feed, logs, raised, activity, tick: (ms: number) => (clock += ms) };
}

/** Touches a ticket the way ServiceNow does: the update stamp and the modification count move. */
const touch = (row: Record<string, unknown>, stamp: string): void => {
  row.sys_updated_on = stamp;
  row.sys_mod_count = String(Number(row.sys_mod_count) + 1);
};

test('the first poll is the baseline: it reads, it keeps the snapshot and it tells nothing', async () => {
  const h = harness();
  const changes = await h.feed.poll();
  assert.deepEqual(changes, []);
  assert.equal(h.feed.snapshot!.records.length, 4);
  assert.deepEqual(h.raised, []);
});

test('a second poll with nothing new tells nothing', async () => {
  const h = harness();
  await h.feed.poll();
  assert.deepEqual(await h.feed.poll(), []);
});

test('every poll reads the instance, so it is the session keep-alive', async () => {
  const h = harness();
  await h.feed.poll();
  const n = h.fake.requests.length;
  await h.feed.poll();
  assert.ok(h.fake.requests.length > n);
  assert.equal(h.feed.polls, 2);
});

test('a new comment or work note by someone else is told, with its text; my own is not', async () => {
  const h = harness();
  await h.feed.poll();
  const rows = h.fake.tables.sys_journal_field ?? (h.fake.tables.sys_journal_field = []);
  rows.push({ sys_id: sid(300), element_id: sid(1), element: 'comments', value: 'Customer says it still fails', sys_created_by: 'bob', sys_created_on: '2026-11-16 10:05:00' });
  rows.push({ sys_id: sid(301), element_id: sid(1), element: 'work_notes', value: 'Checked the gateway logs', sys_created_by: 'Bob Other', sys_created_on: '2026-11-16 10:06:00' });
  rows.push({ sys_id: sid(302), element_id: sid(1), element: 'comments', value: 'my own answer', sys_created_by: 'alice', sys_created_on: '2026-11-16 10:07:00' });
  touch(task(h.fake.tables as Rows, 'INC0000001'), '2026-11-16 10:07:00');
  const changes = await h.feed.poll();
  assert.deepEqual(changes.map((c) => c.kind).sort(), ['comment', 'work-note']);
  assert.match(changes.find((c) => c.kind === 'comment')!.text, /bob commented on INC0000001: Customer says it still fails/);
  assert.match(changes.find((c) => c.kind === 'work-note')!.text, /added a work note on INC0000001: Checked the gateway logs/);
  assert.equal(h.raised.length, 2);
});

test('a journal entry older than the last poll is not told again', async () => {
  const h = harness();
  (h.fake.tables.sys_journal_field ??= []).push({ sys_id: sid(300), element_id: sid(1), element: 'comments', value: 'old news', sys_created_by: 'bob', sys_created_on: '2026-11-16 08:00:00' });
  await h.feed.poll();
  touch(task(h.fake.tables as Rows, 'INC0000001'), '2026-11-16 10:00:00');
  assert.deepEqual((await h.feed.poll()).filter((c) => c.kind === 'comment'), []);
});

test('an assignment change is told, to me with the needs-you tone', async () => {
  const h = harness();
  await h.feed.poll();
  const row = task(h.fake.tables as Rows, 'INC0000002');
  row.assigned_to = { value: ME, display: 'Alice Example' };
  touch(row, '2026-11-16 10:10:00');
  const changes = await h.feed.poll();
  const c = changes.find((x) => x.kind === 'assigned')!;
  assert.equal(c.number, 'INC0000002');
  assert.match(c.text, /now assigned to you/);
  assert.equal(c.tone, 'needs_you');
  const other = task(h.fake.tables as Rows, 'INC0000001');
  other.assigned_to = { value: BOB, display: 'Bob Other' };
  touch(other, '2026-11-16 10:20:00');
  const c2 = (await h.feed.poll()).find((x) => x.kind === 'assigned')!;
  assert.match(c2.text, /assigned to Bob Other \(was Alice Example\)/);
  assert.equal(c2.tone, 'info');
});

test('a state change is told with the instance labels', async () => {
  const h = harness();
  await h.feed.poll();
  const row = task(h.fake.tables as Rows, 'INC0000001');
  row.state = { value: '6', display: 'Resolved' };
  touch(row, '2026-11-16 10:10:00');
  const c = (await h.feed.poll()).find((x) => x.kind === 'state')!;
  assert.equal(c.text, 'INC0000001 moved from In Progress to Resolved');
});

test('an SLA colour change is told (yellow to red needs you); a percentage that stays in its colour is not', async () => {
  const h = harness();
  const sla = (h.fake.tables.task_sla as Record<string, unknown>[]).find((r) => r.sys_id === sid(101))!;
  await h.feed.poll();
  sla.percentage = '84'; // 82 -> 84: still red
  assert.deepEqual((await h.feed.poll()).filter((c) => c.kind === 'sla'), []);
  const calm = (h.fake.tables.task_sla as Record<string, unknown>[]).find((r) => r.sys_id === sid(103))!;
  calm.percentage = '55'; // grey -> yellow
  const yellow = (await h.feed.poll()).find((c) => c.kind === 'sla')!;
  assert.match(yellow.text, /INC0000002: its SLA is now yellow \(55%/);
  assert.equal(yellow.tone, 'info');
  calm.percentage = '80';
  const red = (await h.feed.poll()).find((c) => c.kind === 'sla')!;
  assert.match(red.text, /now red/);
  assert.equal(red.tone, 'needs_you');
  calm.stage = 'paused';
  assert.match((await h.feed.poll()).find((c) => c.kind === 'sla')!.text, /now paused/);
});

test('a ticket that arrives or leaves is told', async () => {
  const h = harness();
  await h.feed.poll();
  (h.fake.tables.task as Record<string, unknown>[]).push(taskRow({ id: sid(9), number: 'INC0000009', cls: 'incident', clsLabel: 'Incident', desc: 'brand new', state: ['1', 'New'], assignee: [ME, 'Alice Example'] }));
  (h.fake.tables.task as Record<string, unknown>[]).splice((h.fake.tables.task as Record<string, unknown>[]).findIndex((r) => r.number === 'CHG0000004'), 1);
  const changes = await h.feed.poll();
  assert.deepEqual(changes.map((c) => c.kind).sort(), ['left', 'new']);
  assert.match(changes.find((c) => c.kind === 'new')!.text, /INC0000009 is new in your ITSM: brand new/);
  assert.match(changes.find((c) => c.kind === 'left')!.text, /CHG0000004 left your ITSM/);
});

test('each change is an Activity line on its item, newest first', async () => {
  const h = harness();
  await h.feed.poll();
  const row = task(h.fake.tables as Rows, 'INC0000001');
  row.state = { value: '6', display: 'Resolved' };
  touch(row, '2026-11-16 10:10:00');
  await h.feed.poll();
  const row2 = task(h.fake.tables as Rows, 'INC0000001');
  row2.assigned_to = { value: BOB, display: 'Bob Other' };
  touch(row2, '2026-11-16 10:20:00');
  await h.feed.poll();
  const lines = h.activity.of('INC0000001');
  assert.equal(lines.length, 2);
  assert.match(lines[0]!.text, /assigned to Bob Other/);
  assert.match(lines[1]!.text, /moved from In Progress to Resolved/);
});

test('not configured: the section is absent, the reason is logged ONCE, nothing is thrown and nothing is raised', async () => {
  const made = makeSnow({}, null);
  const logs: string[] = [];
  const feed = new ItsmFeed({ client: () => made.snow, log: (l) => logs.push(l), now: () => 1 });
  assert.deepEqual(await feed.poll(), []);
  assert.deepEqual(await feed.poll(), []);
  assert.equal(feed.snapshot, undefined);
  assert.equal(logs.length, 1);
  assert.match(logs[0]!, /ITSM is off: .*who is signed in to ServiceNow/);
});

test('no client on the host: absent, logged once', async () => {
  const logs: string[] = [];
  const feed = new ItsmFeed({ client: () => undefined, log: (l) => logs.push(l), now: () => 1 });
  await feed.poll();
  await feed.poll();
  assert.equal(logs.length, 1);
  assert.equal(feed.snapshot, undefined);
});

test('not signed in: the section goes absent, the reason is logged once, and the error is THROWN for the failure channel every time', async () => {
  const fake = new FakeSnow({ tables: itsmTables() });
  const snow = createSnowClient({ env: { JOBS_SERVICENOW_CLIENT_SECRET: 'wrong' }, url: () => fake.origin, clientId: () => 'client-1', user: () => 'alice', transport: fake, sleep: async () => undefined });
  const logs: string[] = [];
  const feed = new ItsmFeed({ client: () => snow, log: (l) => logs.push(l), now: () => 1 });
  await assert.rejects(() => feed.poll());
  await assert.rejects(() => feed.poll());
  assert.equal(feed.snapshot, undefined);
  assert.equal(logs.filter((l) => /not signed in/.test(l)).length, 1);
});

test('a sign-in lost after a good poll takes the section away, throws for the failure channel, and the section returns with the sign-in', async () => {
  const made = makeSnow();
  let out = false;
  const flaky = Object.create(made.snow) as ItsmClientPort;
  flaky.query = async (q) => {
    if (out) throw new SnowAuthError('fake.service-now.test', 'session');
    return made.snow.query(q);
  };
  const logs: string[] = [];
  const feed = new ItsmFeed({ client: () => flaky, log: (l) => logs.push(l), now: () => 1 });
  await feed.poll();
  assert.ok(feed.snapshot);
  out = true;
  await assert.rejects(() => feed.poll(), SnowAuthError);
  assert.equal(feed.snapshot, undefined);
  assert.match(feed.signInNeeded ?? '', /refused your browser session/, 'the cockpit says "ITSM Login is Stale"');
  out = false;
  await feed.poll();
  assert.ok(feed.snapshot);
  assert.equal(feed.signInNeeded, undefined);
});

test('The address is set but nothing can sign in (a lapsed session, no login, no client): quiet, and a sign-in is needed; no address: neither', async () => {
  let missing: 'url' | 'client-id' = 'client-id';
  const made = makeSnow();
  const lapsed = Object.create(made.snow) as ItsmClientPort;
  lapsed.query = async () => {
    throw new SnowNotConfigured(missing);
  };
  const feed = new ItsmFeed({ client: () => lapsed, log: () => undefined, now: () => 1 });
  assert.deepEqual(await feed.poll(), [], 'not thrown: the stale-login line says it, not the failure line');
  assert.ok(feed.signInNeeded);
  missing = 'url';
  await feed.poll();
  assert.equal(feed.signInNeeded, undefined, 'no address: ITSM is not set up, so there is no sign-in to ask for');
});

test('a network failure keeps the data on screen and is thrown', async () => {
  const made = makeSnow();
  let down = false;
  const flaky = Object.create(made.snow) as ItsmClientPort;
  flaky.query = async (q) => {
    if (down) throw new Error('connect ETIMEDOUT');
    return made.snow.query(q);
  };
  const feed = new ItsmFeed({ client: () => flaky, log: () => undefined, now: () => 1 });
  await feed.poll();
  down = true;
  await assert.rejects(() => feed.poll(), /ETIMEDOUT/);
  assert.ok(feed.snapshot, 'the data stays');
});

test('an unknown state is logged once by its label', () => {
  const h = harness();
  h.feed.noteUnknownStates(['Frobnicating']);
  h.feed.noteUnknownStates(['Frobnicating', 'Other']);
  assert.equal(h.logs.length, 2);
  assert.match(h.logs[0]!, /unknown ITSM state "Frobnicating"/);
});

test('a notification that cannot be raised does not break the poll', async () => {
  const made = makeSnow();
  const logs: string[] = [];
  const feed = new ItsmFeed({ client: () => made.snow, notify: () => { throw new Error('bell broke'); }, log: (l) => logs.push(l), now: () => 1 });
  await feed.poll();
  const row = task(made.fake.tables as Rows, 'INC0000001');
  row.state = { value: '6', display: 'Resolved' };
  touch(row, '2026-11-16 10:10:00');
  assert.equal((await feed.poll()).length, 1);
  assert.ok(logs.some((l) => /bell broke/.test(l)));
});

test('the poll never writes', async () => {
  const h = harness();
  await h.feed.poll();
  await h.feed.poll();
  assert.equal(h.fake.writes().length, 0);
});
