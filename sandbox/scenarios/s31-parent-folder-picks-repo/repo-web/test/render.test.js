'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { renderWidget } = require('../src/render.js');

// The line starts with the name and the id; what follows (the colour, ABC-120) is not pinned here.
test('renderWidget shows the name and the id', () => {
  assert.match(renderWidget({ id: 7, name: 'Gear', color: 'red' }), /^Gear \(#7\)/);
});
