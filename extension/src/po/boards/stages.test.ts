// Every board's columns land in the same five stages, whatever the board calls them.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lanesOf, mapColumns, stageOfStatus, type StatusCategory } from './stages.js';

const cols = (...names: string[]) => names.map((name, i) => ({ name, statusIds: [String(i + 1)] }));
const stages = (names: string[], cats?: StatusCategory[], overrides?: Record<string, string>) =>
  mapColumns(cols(...names), { ...(cats ? { category: (id: string) => cats[Number(id) - 1] } : {}), ...(overrides ? { overrides } : {}) }).columns.map((c) => c.stage);

test('ACME: "Prioritized" is Ready; two review columns are both In Review; Closed is Done', () => {
  assert.deepEqual(stages(['Open', 'Prioritized', 'In Progress', 'Code Review', 'Testing', 'Closed']), ['backlog', 'ready', 'progress', 'review', 'review', 'done']);
});

test('a Scrum board (To Do, In Progress, Done): To Do is Ready and the Backlog is the board\'s backlog section', () => {
  const m = mapColumns(cols('To Do', 'In Progress', 'Done'));
  assert.deepEqual(m.columns.map((c) => c.stage), ['ready', 'progress', 'done']);
  assert.equal(m.virtualBacklog, true);
  assert.deepEqual(lanesOf(m).map((l) => [l.name, l.columns.map((c) => c.name), l.virtual ?? false]), [['Backlog', [], true], ['Ready', ['To Do'], false], ['In Progress', ['In Progress'], false], ['In Review', [], false], ['Done', ['Done'], false]]);
});

test('names that mislead: "Ready for Development" and "Selected for Development" are Ready, "Ready for QA" is In Review, "Development" is In Progress', () => {
  assert.deepEqual(stages(['Backlog', 'Ready for Development', 'Development', 'Ready for QA', 'Done']), ['backlog', 'ready', 'progress', 'review', 'done']);
  assert.deepEqual(stages(['Selected for Development', 'In Progress', 'Done'], ['new', 'indeterminate', 'done']), ['ready', 'progress', 'done']);
});

test('Jira\'s categories place what the names do not; a To Do status is never past Ready; a Done status is Done whatever its name', () => {
  assert.deepEqual(stages(['Funnel', 'Column A', 'Column B', 'Column C', 'Shipped it'], ['new', 'new', 'indeterminate', 'indeterminate', 'done']), ['backlog', 'backlog', 'progress', 'progress', 'done']);
  assert.deepEqual(stages(['Inbox', 'Doing (waiting)', 'Archive'], ['new', 'new', 'done']), ['backlog', 'backlog', 'done'], 'a To Do status named like work in progress is not In Progress');
});

test('unknown columns take their place: the Backlog before a Ready column, else the stage before them; a stage never goes backwards ("Blocked")', () => {
  assert.deepEqual(stages(['Parking lot', 'Prioritized', 'In Progress', 'Blocked', 'Review', 'Done']), ['backlog', 'ready', 'progress', 'progress', 'review', 'done']);
  assert.deepEqual(stages(['Things', 'Doing', 'Done']), ['ready', 'progress', 'done']);
  assert.deepEqual(stages(['In Progress', 'Backlog?', 'Done']), ['progress', 'progress', 'done'], 'a backlog-like name after In Progress stays In Progress');
});

test('the person\'s mapping wins (by column name, any case), even against the board\'s order; a status finds its stage through its column', () => {
  assert.deepEqual(stages(['Open', 'Prioritized', 'Parked', 'Done'], undefined, { parked: 'backlog', PRIORITIZED: 'ready' }), ['backlog', 'ready', 'backlog', 'done']);
  assert.deepEqual(stages(['Open', 'Odd'], undefined, { odd: 'nonsense' }), ['backlog', 'backlog'], 'an unknown stage in the mapping is ignored');
  const m = mapColumns(cols('Open', 'Prioritized', 'Done'));
  assert.equal(stageOfStatus(m, '2'), 'ready');
  assert.equal(stageOfStatus(m, '99'), undefined);
  assert.match(m.columns[1]!.why, /its name/);
});
