'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { toResponse } = require('../src/widget.js');

test('toResponse keeps the id and the name', () => {
  const out = toResponse({ id: 7, name: 'Gear', color: 'red' });
  assert.equal(out.id, 7);
  assert.equal(out.name, 'Gear');
});
