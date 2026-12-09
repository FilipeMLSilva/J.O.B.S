import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineDiff } from './lineDiff.js';
import { changeDiff } from './render.js';

test('a changed description reads as a diff: removed and added lines, unchanged runs far from a change folded', () => {
  const before = ['## Goal', 'a', 'b', 'c', 'd', 'e', 'old line', 'f'].join('\n');
  const after = ['## Goal', 'a', 'b', 'c', 'd', 'e', 'new line', 'f'].join('\n');
  assert.deepEqual(lineDiff(before, after), [{ op: 'gap', count: 4 }, { op: 'same', text: 'd' }, { op: 'same', text: 'e' }, { op: 'del', text: 'old line' }, { op: 'add', text: 'new line' }, { op: 'same', text: 'f' }]);
});

test('a one-line field shows Previous and Current; text shows the diff with its counts', () => {
  assert.match(changeDiff({ field: 'status', before: 'Open', after: 'Prioritized' }), /Previous<\/span>Open<\/div><div class="a tone-green"><span class="dl">Current<\/span>Prioritized/);
  const html = changeDiff({ field: 'description', before: 'one\ntwo', after: 'one\nthree' });
  assert.match(html, /−1<\/span><span class="add tone-green">\+1/);
  assert.match(html, /− two<\/div><div class="a tone-green">\+ three/);
});
