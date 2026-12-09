import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WEEKDAYS, ALL_DAYS, type Recipe, type TimeTrigger } from './model.js';
import { DAY, dueRun, nextSlot, slotsBetween, wallToInstant, zonedParts, describeDays } from './schedule.js';

const utc = (iso: string) => Date.parse(iso);
const daily = (at: string, timezone: string, days = [...ALL_DAYS]): TimeTrigger => ({ type: 'time', at, days, timezone });
const recipe = (trigger: TimeTrigger, paused = false): Recipe => ({
  id: 'r',
  name: 'R',
  paused,
  trigger,
  action: { behaviour: 'fetch-jira-tickets', params: {} },
  output: { type: 'inbox' },
});

test('10:00 daily in UTC yields exactly one slot per day', () => {
  const t = daily('10:00', 'UTC');
  const slots = slotsBetween(t, utc('2026-10-01T00:00:00Z'), utc('2026-10-04T00:00:00Z'));
  assert.deepEqual(
    slots.map((s) => new Date(s).toISOString()),
    ['2026-10-01T10:00:00.000Z', '2026-10-02T10:00:00.000Z', '2026-10-03T10:00:00.000Z'],
  );
});

test('a slot is after the baseline and at or before now (boundaries)', () => {
  const t = daily('10:00', 'UTC');
  assert.equal(slotsBetween(t, utc('2026-10-01T10:00:00Z'), utc('2026-10-01T10:00:00Z')).length, 0);
  assert.equal(slotsBetween(t, utc('2026-10-01T09:59:59Z'), utc('2026-10-01T10:00:00Z')).length, 1);
  assert.equal(slotsBetween(t, utc('2026-10-01T10:00:00Z'), utc('2026-10-02T09:59:59Z')).length, 0);
});

test('fires exactly once per day as the clock ticks every 30 seconds for 3 days', () => {
  const r = recipe(daily('10:00', 'UTC'));
  let handled = utc('2026-10-01T00:00:00Z');
  const fired: number[] = [];
  for (let now = handled; now <= utc('2026-10-04T00:00:00Z'); now += 30_000) {
    const due = dueRun(r, handled, now);
    if (due) {
      fired.push(due.slotMs);
      handled = now;
      assert.equal(due.catchUp, false);
    }
  }
  assert.equal(fired.length, 3);
});

test('Mon-Fri skips the weekend', () => {
  const t = daily('10:00', 'UTC', [...WEEKDAYS]);
  // is a Saturday, 2026-10-04 a Sunday.
  const slots = slotsBetween(t, utc('2026-10-02T00:00:00Z'), utc('2026-10-06T00:00:00Z'));
  assert.deepEqual(
    slots.map((s) => new Date(s).toISOString().slice(0, 10)),
    ['2026-10-02', '2026-10-05'],
  );
  assert.equal(describeDays(WEEKDAYS), 'Mon-Fri');
  assert.equal(describeDays(ALL_DAYS), 'every day');
});

test('a late tick beyond the grace window is a catch-up; a prompt one is not', () => {
  const r = recipe(daily('10:00', 'UTC'));
  const handled = utc('2026-10-01T09:00:00Z');
  assert.equal(dueRun(r, handled, utc('2026-10-01T10:00:20Z'))?.catchUp, false);
  const late = dueRun(r, handled, utc('2026-10-01T11:30:00Z'));
  assert.equal(late?.catchUp, true);
  assert.equal(late?.skipped, 0);
});

test('many missed days make exactly one catch-up run for the latest slot', () => {
  const r = recipe(daily('10:00', 'UTC'));
  const due = dueRun(r, utc('2026-10-01T12:00:00Z'), utc('2026-10-05T12:00:00Z'));
  assert.equal(due?.catchUp, true);
  assert.equal(due?.skipped, 3);
  assert.equal(new Date(due!.slotMs).toISOString(), '2026-10-05T10:00:00.000Z');
});

test('a paused recipe is never due', () => {
  const r = recipe(daily('10:00', 'UTC'), true);
  assert.equal(dueRun(r, utc('2026-10-01T00:00:00Z'), utc('2026-10-09T00:00:00Z')), undefined);
});

test('event triggers are never due by the clock', () => {
  const r: Recipe = { ...recipe(daily('10:00', 'UTC')), trigger: { type: 'event', event: 'prOpened' } };
  assert.equal(dueRun(r, 0, utc('2026-10-09T00:00:00Z')), undefined);
});

test('timezone: 10:00 in Lisbon in summer is 09:00Z, in winter 10:00Z', () => {
  const t = daily('10:00', 'Europe/Lisbon');
  const summer = slotsBetween(t, utc('2026-07-01T00:00:00Z'), utc('2026-07-02T00:00:00Z'));
  const winter = slotsBetween(t, utc('2026-12-01T00:00:00Z'), utc('2026-12-02T00:00:00Z'));
  assert.equal(new Date(summer[0]).toISOString(), '2026-07-01T09:00:00.000Z');
  assert.equal(new Date(winter[0]).toISOString(), '2026-12-01T10:00:00.000Z');
});

test('timezone: a zone far east lands the slot on the previous UTC day', () => {
  const t = daily('07:00', 'Asia/Tokyo');
  const slots = slotsBetween(t, utc('2026-10-01T00:00:00Z'), utc('2026-10-02T00:00:00Z'));
  assert.equal(new Date(slots[0]).toISOString(), '2026-10-01T22:00:00.000Z'); // 07:00 on Oct 2 in Tokyo
});

test('DST spring forward (US): 02:30 does not exist, runs once at the end of the gap', () => {
  const tz = 'America/New_York';
  const t = daily('02:30', tz);
  // clocks go 02:00 -> 03:00 EST->EDT.
  const slots = slotsBetween(t, utc('2026-03-07T12:00:00Z'), utc('2026-03-10T12:00:00Z'));
  assert.equal(slots.length, 3, 'one per day, none lost, none doubled');
  const gapDay = slots.find((s) => zonedParts(s, tz).day === 8)!;
  const p = zonedParts(gapDay, tz);
  assert.deepEqual([p.hour, p.minute], [3, 30]);
});

test('DST fall back (US): 01:30 happens twice, runs once at the first occurrence', () => {
  const tz = 'America/New_York';
  const t = daily('01:30', tz);
  // 02:00 EDT -> 01:00 EST.
  const slots = slotsBetween(t, utc('2026-10-31T12:00:00Z'), utc('2026-11-03T12:00:00Z'));
  assert.equal(slots.length, 3);
  const dup = slots.find((s) => zonedParts(s, tz).day === 1)!;
  assert.equal(new Date(dup).toISOString(), '2026-11-01T05:30:00.000Z'); // EDT, the first 01:30
});

test('DST: a 10:00 daily recipe across the change keeps wall time, with a 23 or 25 hour gap between runs', () => {
  const tz = 'Europe/Lisbon';
  const t = daily('10:00', tz);
  const slots = slotsBetween(t, utc('2026-03-27T00:00:00Z'), utc('2026-03-31T00:00:00Z')); // Lisbon DST starts 2026-03-29
  assert.equal(slots.length, 4);
  for (const s of slots) assert.equal(zonedParts(s, tz).hour, 10);
  const gaps = slots.slice(1).map((s, i) => (s - slots[i]) / 3_600_000);
  assert.deepEqual(gaps, [24, 23, 24]);
});

test('DST fall back also keeps one slot per day for a recipe at 10:00 (a 25 hour day)', () => {
  const tz = 'Europe/Lisbon';
  const slots = slotsBetween(daily('10:00', tz), utc('2026-10-23T00:00:00Z'), utc('2026-10-28T00:00:00Z')); // ends 2026-10-25
  assert.equal(slots.length, 5);
  assert.deepEqual(
    slots.slice(1).map((s, i) => (s - slots[i]) / 3_600_000),
    [24, 25, 24, 24],
  );
});

test('half-hour zones (Asia/Kolkata) and the date line (Pacific/Kiritimati +14)', () => {
  const kol = slotsBetween(daily('10:00', 'Asia/Kolkata'), utc('2026-10-01T00:00:00Z'), utc('2026-10-02T00:00:00Z'));
  assert.equal(new Date(kol[0]).toISOString(), '2026-10-01T04:30:00.000Z');
  const kir = slotsBetween(daily('10:00', 'Pacific/Kiritimati'), utc('2026-10-01T00:00:00Z'), utc('2026-10-02T00:00:00Z'));
  assert.equal(new Date(kir[0]).toISOString(), '2026-10-01T20:00:00.000Z'); // 10:00 on Oct 2 at +14
});

test('midnight 00:00 and 23:59 are valid wall times', () => {
  assert.equal(slotsBetween(daily('00:00', 'UTC'), utc('2026-10-01T00:00:00Z'), utc('2026-10-03T00:00:00Z')).length, 2);
  assert.equal(slotsBetween(daily('23:59', 'UTC'), utc('2026-10-01T00:00:00Z'), utc('2026-10-03T00:00:00Z')).length, 2);
});

test('a leap day exists as a slot (2028-02-29)', () => {
  const slots = slotsBetween(daily('10:00', 'UTC'), utc('2028-02-28T00:00:00Z'), utc('2028-03-01T23:00:00Z'));
  assert.deepEqual(
    slots.map((s) => new Date(s).toISOString().slice(0, 10)),
    ['2028-02-28', '2028-02-29', '2028-03-01'],
  );
});

test('nextSlot finds the next weekday slot over a weekend', () => {
  const t = daily('10:00', 'UTC', [...WEEKDAYS]);
  const next = nextSlot(t, utc('2026-10-02T10:00:01Z')); // Friday after the run
  assert.equal(new Date(next!).toISOString(), '2026-10-05T10:00:00.000Z');
});

test('wallToInstant round trips for ordinary times', () => {
  const ms = wallToInstant(2026, 10, 2, 10, 0, 'Europe/Lisbon');
  assert.deepEqual(zonedParts(ms, 'Europe/Lisbon'), { year: 2026, month: 10, day: 2, hour: 10, minute: 0 });
  assert.ok(ms > 0 && DAY > 0);
});
