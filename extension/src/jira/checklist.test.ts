// The checklist at Done: only what was proved is ticked, and the rest of the field goes back as it was.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CriteriaMarks, HANDED_OVER, MemoryMarksStore } from '../acceptance/marks.js';
import { MemoryTransitionMemory } from '../viewers/transitions.js';
import { ticked, tickChecklist } from './checklist.js';
import { FakeJira, restIssue } from './fakeJira.js';
import { MemoryLifecycleMemory, TicketLifecycle } from './lifecycle.js';

const LIST = [
  { id: 1, name: 'The order', isHeader: true, checked: false },
  { id: 2, name: 'The total shows the *discount*', checked: false, mandatory: true, rank: 1 },
  { id: 3, name: 'An empty cart says so', checked: false, mandatory: false, rank: 2, status: 'notApplicable' },
  { id: 4, name: 'The mail is sent once', checked: true, rank: 3 },
];
const FIELD = { id: 'customfield_10200', name: 'Acceptance Criteria', custom: true, type: 'array', plugin: 'com.okapya.jira.checklist:checklist' };
const W = { runId: 'r1' };
const jiraWith = (value: unknown, fields: object[] = [FIELD], status: object = { name: 'In Review' }) =>
  new FakeJira({ issues: { 'ABC-1': restIssue('ABC-1', { status, [FIELD.id]: value }) }, transitions: { default: [{ id: '31', name: 'Done' }] }, fields } as never);

test('an item is ticked when its criterion was met; headers, other items and everything else in them stay as they are', () => {
  const t = ticked(LIST, ['the total  shows the *discount*', 'The order', 'The mail is sent once', 'Something else'])!;
  assert.deepEqual(t.items, ['The total shows the *discount*']);
  assert.deepEqual(t.value, [LIST[0], { ...LIST[1], checked: true }, LIST[2], LIST[3]]);
  assert.equal(ticked(LIST, []), undefined);
  assert.equal(ticked(LIST, ['']), undefined);
  for (const v of [undefined, null, 'Proxy to Checklist', [], ['a line']]) assert.equal(ticked(v, ['a line']), undefined, 'no checklist of items: left alone');
});

test('on the ticket: the checklist as it is in Jira now, in one write; with nothing to tick, nothing is written', async () => {
  const jira = jiraWith(LIST);
  assert.deepEqual(await tickChecklist(jira, 'ABC-1', ['An empty cart says so'], W), ['An empty cart says so']);
  assert.equal(jira.writes().length, 1);
  for (const [value, met, fields] of [[LIST, ['not one of them'], [FIELD]], [LIST, [], [FIELD]], [LIST, ['An empty cart says so'], [{ ...FIELD, plugin: 'com.okapya.jira.checklist:checklistReadOnly' }]], [LIST, ['An empty cart says so'], [{ ...FIELD, name: 'Acceptance Criteria (old)' }]]] as const) {
    const j = jiraWith(value, [...fields]);
    assert.deepEqual([await tickChecklist(j, 'ABC-1', met, W), j.writes()], [[], []]);
  }
});

test('what counts as met: the person\'s word first, then a proof, then the checker; partly met and handed over do not', () => {
  const m = new CriteriaMarks(new MemoryMarksStore());
  const rows = ['a', 'b', 'c', 'd', 'e'].map((x) => ({ text: `criterion ${x}` }));
  m.fromAgent('abc-1', rows, [{ acc: '1', state: 'met' }, { acc: '2', state: 'met' }, { acc: '3', state: 'partial' }, { acc: '4', state: 'met', note: `${HANDED_OVER}SHOP-9` }], 'checker');
  m.toggle('ABC-1', rows, 1);
  m.toggle('ABC-1', rows, 4);
  assert.deepEqual(m.metTexts('ABC-1'), ['criterion a', 'criterion e']);
  assert.deepEqual(m.metTexts('ABC-2'), []);
});

const life = (jira: FakeJira, met: string[], trace: string[] = []) =>
  new TicketLifecycle({ jira, config: () => ({ transitions: {}, autoTransitions: false }), memory: new MemoryLifecycleMemory(), transitionMemory: new MemoryTransitionMemory(), chooseTransition: async () => undefined, notify: () => undefined, trace: (l) => void trace.push(l), met: () => met });

test('moving to Done ticks first and then moves; another step ticks nothing', async () => {
  const jira = jiraWith(LIST);
  assert.equal((await life(jira, ['An empty cart says so']).moveTo('ABC-1', 'done', 'r1')).status, 'moved');
  assert.deepEqual(jira.writes().map((c) => c.op), ['updateFields', 'transition']);
  const review = jiraWith(LIST, [FIELD], { name: 'In Progress' });
  await life(review, ['An empty cart says so']).moveTo('ABC-1', 'review', 'r1');
  assert.ok(!review.writes().some((c) => c.op === 'updateFields'));
});

test('a ticket somebody already moved to Done is ticked too, and a checklist Jira refuses never holds the move back', async () => {
  const there = jiraWith(LIST, [FIELD], { name: 'Done', statusCategory: { key: 'done' } });
  await life(there, ['An empty cart says so']).moveTo('ABC-1', 'done', 'r1');
  assert.deepEqual(there.writes().map((c) => c.op), ['updateFields']);
  const jira = jiraWith(LIST);
  jira.updateFields = async () => Promise.reject(new Error('the field is not on the screen'));
  const trace: string[] = [];
  assert.equal((await life(jira, ['An empty cart says so'], trace).moveTo('ABC-1', 'done', 'r1')).status, 'moved');
  assert.match(trace.join('\n'), /ABC-1: its checklist was not ticked \(the field is not on the screen\)/);
});
