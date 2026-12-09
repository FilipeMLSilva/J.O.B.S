// New ticket's one Draft button reads what was pasted: one ticket or several, by a rule first, the model only when the rule cannot tell.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shapeAnswer, shapeOf, shapePrompt, topicsOf } from './shape.js';

test('one line, or one topic however long (paragraphs, a long line), is ONE ticket', () => {
  assert.deepEqual(shapeOf('Keep a guest basket for 7 days'), { kind: 'one', lean: 'one', items: 1, why: 'It is one line.' });
  const long = [
    'Guests lose their basket when they leave the shop and come back later.',
    'Today the basket lives in the session only, so a guest who returns',
    'the next day starts again.',
    '',
    'We want the basket kept for 7 days on the device, and restored when the guest comes back, unless an item went off sale.',
  ].join('\n');
  const one = shapeOf(long);
  assert.equal(one.kind, 'one');
  assert.equal(one.why, 'One text in 2 paragraphs.');
  assert.equal(shapeOf(`${'A very long description of one change '.repeat(6)}\nand its last line`).kind, 'one', 'a long line is prose');
});

test('a list, or short lines about different things, is SEVERAL tickets (one per line or list item)', () => {
  const list = shapeOf('- Checkout button does nothing on Safari 17\n- Discount code accepted twice\n- Typo in shipping banner');
  assert.deepEqual([list.kind, list.items, list.why], ['many', 3, 'A list of 3 items.']);
  const lines = shapeOf('Checkout button does nothing on Safari 17\nDiscount code accepted twice\nTypo in shipping banner\nBasket empties after login on Android app');
  assert.deepEqual([lines.kind, lines.items, lines.why], ['many', 4, '4 lines about different things.']);
  assert.equal(shapeOf('1. Export the report\n2. Rename the export button').kind, 'many');
});

test('the rule cannot tell: lines about the same thing, a list under a heading, a mix; each with its lean', () => {
  const same = shapeOf('Guest basket is kept for 7 days\nGuest basket is restored on return');
  assert.deepEqual([same.kind, same.lean], ['unsure', 'one']);
  const headed = shapeOf('Guest basket:\n- keep it for 7 days\n- show it after login');
  assert.equal(headed.kind, 'unsure');
  const mixed = shapeOf('Checkout button dead on Safari\nCheckout button dead on Safari 17\nTypo in shipping banner');
  assert.deepEqual([mixed.kind, mixed.lean, mixed.why], ['unsure', 'many', '3 lines, 2 different things.']);
  assert.equal(topicsOf(['Checkout button dead on Safari', 'Checkout button dead on Safari 17', 'Typo in shipping banner']), 2);
});

test('the model\'s question and its answer: JSON one or many, anything else is no answer', () => {
  assert.match(shapePrompt('a\nb'), /ONE ticket[\s\S]*SEVERAL separate tickets[\s\S]*\{"tickets": "one"\} or \{"tickets": "many"\}[\s\S]*TEXT:\na\nb$/);
  assert.equal(shapeAnswer('{"tickets": "many"}'), 'many');
  assert.equal(shapeAnswer('Sure: {"tickets":"One"}'), 'one');
  assert.equal(shapeAnswer('two'), undefined);
});
