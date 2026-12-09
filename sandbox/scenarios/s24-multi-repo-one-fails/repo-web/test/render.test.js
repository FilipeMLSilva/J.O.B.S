'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { renderWidget } = require('../src/render.js');

// Pins the exact old rendering. The scripted change adds the colour, so this repo's tests FAIL (s24).
test('renderWidget shows the name and the id', () => {
  assert.equal(renderWidget({ id: 7, name: 'Gear' }), 'Gear (#7)');
});
