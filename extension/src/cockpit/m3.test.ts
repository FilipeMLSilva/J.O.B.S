// round-2 leftovers: Activity in chronological order, bar labels that never cut a word, the run's state in the header, the command box width.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue } from '../queue/states.js';
import { buildFocus, headLine } from './focus.js';
import type { WorkRecord } from './ledger.js';
import { COCKPIT_CSS } from './render.js';

const NOW = new Date(2026, 9, 18, 12, 0, 0).getTime();
const at = (hh: number, mm: number): number => new Date(2026, 9, 18, hh, mm, 0).getTime();
const queue = buildQueue({ now: NOW, me: { github: 'alice-dev', jira: 'alice-dev' }, runs: [{ key: 'ABC-4', title: 'A run', status: 'waiting', gate: 'validation', stage: 'Validation' }] });
const item = queue.items.find((i) => i.key === 'ABC-4')!;
const rec = (over: Partial<WorkRecord> = {}): WorkRecord => ({ id: 'ABC-4', kind: 'run', key: 'ABC-4', title: 'A run', status: 'waiting', gate: 'validation', stage: 'Validation', startedAt: at(11, 0), updatedAt: at(11, 50), ...over });

test('activity (2026-10-22): the most recent at the top, by the stamped time; a row without a time takes the record update time', () => {
  const f = buildFocus({
    item,
    now: NOW,
    record: rec({ log: '11:05 Fetched origin\n11:20 Writer proposed edits\nno stamp here\n11:30 Checker passed' }),
    handoff: { status: 'blocked', report: 'Waiting on the repo choice', milestones: [{ name: 'Research done', at: at(11, 2), note: '' }] },
  });
  const rows = f.tabs!.activity.rows;
  const times = rows.map((r) => r.t!);
  assert.deepEqual(times, [...times].sort().reverse(), 'descending');
  assert.equal(rows.at(-1)!.text, 'Research done');
  assert.deepEqual(rows.filter((r) => r.t! >= '11:05' && r.t! <= '11:30').map((r) => r.text), ['Checker passed', 'Writer proposed edits', 'Fetched origin']);
  assert.equal(times.at(-1), '11:02');
  assert.equal(rows.find((r) => r.text === 'no stamp here')!.t, '11:50');
});

test('bar labels wrap instead of ellipsising', () => {
  assert.doesNotMatch(COCKPIT_CSS, /\.stage span \{[^}]*text-overflow: ellipsis/);
  assert.match(COCKPIT_CSS, /\.stage span \{[^}]*white-space: normal/);
  assert.match(COCKPIT_CSS, /\.stage \{[^}]*min-width: min-content/);
});

test('header meta of a ticket with a run: the run state and the owner, not the Jira line', () => {
  const f = buildFocus({
    item,
    now: NOW,
    record: rec(),
    story: { type: 'Story', status: 'To Do', summary: 's', reporter: 'r', description: '', criteria: { rows: [], generalQuestions: [], actions: {}, headline: '' }, beforeYouStart: [] } as never,
  });
  assert.match(f.head.meta, /In Progress/);
  assert.doesNotMatch(f.head.meta, /Story|To Do/);
  assert.equal(headLine(rec({ status: 'done' }), 'x'), 'Done');
  assert.equal(headLine(rec({ status: 'failed' }), 'x'), 'Failed');
  assert.equal(headLine(undefined, 'Needs review'), 'Needs review');
});

test('the command box shrinks so the chips always stay at its side', () => {
  assert.match(COCKPIT_CSS, /\.tb-box \{ flex: 1 1 320px; min-width: 96px;/);
  assert.match(COCKPIT_CSS, /\.top \{[^}]*flex-wrap: nowrap/);
  assert.match(COCKPIT_CSS, /\.tb-r \{[^}]*flex-wrap: nowrap[^}]*flex: none/);
});

test('the panes fit the view under the header: the shell row is minmax(0, 1fr) and the panes do not take the whole view height', () => {
  assert.match(COCKPIT_CSS, /\.shell \{ display: grid; grid-template-rows: auto minmax\(0, 1fr\); height: 100vh; \}/);
  assert.match(COCKPIT_CSS, /\.panes \{[^}]*min-height: 0; height: auto; \}/);
  assert.match(COCKPIT_CSS, /\.focuspane \{[^}]*overflow-y: auto/);
});

test('the queue and the focus have a styled scrollbar, so its gutter is really reserved and never drawn over the rows', () => {
  assert.match(COCKPIT_CSS, /\.list::-webkit-scrollbar, \.focuspane::-webkit-scrollbar \{ width: 8px; \}/);
  assert.match(COCKPIT_CSS, /\.list \{[^}]*scrollbar-gutter: stable/);
});

test('a branch row lets its long name shrink', () => {
  assert.match(COCKPIT_CSS, /\.row\.kind-branch \.k \{ flex: 0 1 auto; \}/);
});
