// Caveat 4: the criteria checklist marks: the checker's and the reviewer's verdicts, the person's override.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CriteriaMarks, criterionIndex, MemoryMarksStore } from './marks.js';

const rows = [{ text: 'It retries three times' }, { text: 'It logs the cause' }, { text: 'It times out after 30 s' }];

test('criterionIndex: ACC-2, AC 2, #2 and 2 are the second criterion; the text finds it too; an unknown label finds nothing', () => {
  for (const l of ['ACC-2', 'AC 2', 'ac2', '#2', '2', 'ACC-2: It logs the cause']) assert.equal(criterionIndex(l, rows), 1, l);
  assert.equal(criterionIndex('It times out after 30 s', rows), 2);
  assert.equal(criterionIndex('ACC-9', rows), undefined);
  assert.equal(criterionIndex('something else', rows), undefined);
});

test('the agent marks, your override wins, and clearing it shows the agent again', () => {
  let now = 1;
  const m = new CriteriaMarks(new MemoryMarksStore(), () => now++);
  const out = m.fromAgent('abc-1', rows, [{ acc: 'ACC-1', state: 'met', note: 'retry loop in client.ts' }, { acc: 'ACC-2', state: 'not' }, { acc: 'ACC-7', state: 'met' }], 'checker');
  assert.deepEqual(out, { marked: 2, unmatched: ['ACC-7'] });
  let marks = m.marksFor('ABC-1', rows);
  assert.equal(marks[0]?.state, 'met');
  assert.equal(marks[0]?.by, 'checker');
  assert.equal(marks[0]?.note, 'retry loop in client.ts');
  assert.equal(marks[1]?.state, 'not');
  assert.equal(marks[2], undefined);
  assert.equal(m.toggle('ABC-1', rows, 1)?.state, 'met', 'not met -> met');
  marks = m.marksFor('ABC-1', rows);
  assert.equal(marks[1]?.by, 'you');
  m.fromAgent('ABC-1', rows, [{ acc: '2', state: 'not' }], 'reviewer');
  assert.equal(m.marksFor('ABC-1', rows)[1]?.by, 'you', 'a later agent verdict does not beat your own mark');
  m.clearYours('ABC-1', rows, 1);
  assert.deepEqual([m.marksFor('ABC-1', rows)[1]?.state, m.marksFor('ABC-1', rows)[1]?.by], ['not', 'reviewer']);
  assert.equal(m.toggle('ABC-1', rows, 9), undefined, 'a place that is not in the list is ignored');
});

test('a reordered or edited list keeps each mark on its criterion by text', () => {
  const m = new CriteriaMarks(new MemoryMarksStore());
  m.fromAgent('ABC-1', rows, [{ acc: '1', state: 'met' }, { acc: '3', state: 'partial' }], 'reviewer');
  const reordered = [rows[2]!, { text: 'A new criterion' }, rows[0]!];
  const marks = m.marksFor('ABC-1', reordered);
  assert.equal(marks[0]?.state, 'partial');
  assert.equal(marks[1], undefined);
  assert.equal(marks[2]?.state, 'met');
});
