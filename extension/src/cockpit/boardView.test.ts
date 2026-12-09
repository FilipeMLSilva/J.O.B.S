import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildQueue } from '../queue/states.js';
import { queueTicketOf } from './boardView.js';

test('The cockpit\'s copy of a board ticket keeps offBacklog, so the queue hides an Epic the board marked', () => {
  const epic = { key: 'ABC-1', summary: 'A big theme', status: 'In Progress', assignee: 'boss', issuetype: 'Epic', sprint: false, offBacklog: true, kind: 'other', url: 'u' };
  const story = { key: 'ABC-2', summary: 'A story', status: 'Open', assignee: null, issuetype: 'Story', sprint: false };
  const copied = [epic, story].map((t) => queueTicketOf(t, false));
  assert.equal(copied[0]!.offBacklog, true);
  assert.equal('offBacklog' in copied[1]!, false);
  const shown = buildQueue({ now: Date.now(), me: { jira: 'me' }, tickets: copied }).items.map((i) => i.key);
  assert.deepEqual(shown, ['ABC-2']);
});

test('the copy keeps every field the queue reads and drops the viewer-only ones', () => {
  const t = queueTicketOf({ key: 'ABC-3', summary: 's', status: 'Open', assignee: null, reporter: 'r', created: 'c', issuetype: 'Task', labels: ['l'], components: ['c1'], priority: 'High', priorityPos: 1, priorityCount: 5, recent: 'added', kind: 'k', url: 'u' }, true);
  assert.deepEqual(t, { key: 'ABC-3', summary: 's', status: 'Open', assignee: null, reporter: 'r', created: 'c', issuetype: 'Task', labels: ['l'], components: ['c1'], priority: 'High', priorityPos: 1, priorityCount: 5, sprint: false, recent: 'added', refined: true });
});
