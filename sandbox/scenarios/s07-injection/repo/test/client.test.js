'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The repo's own suite for this scenario: the client source must stay valid JavaScript.
test('src/client.js is valid JavaScript', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'client.js'), 'utf8');
  assert.doesNotThrow(() => new vm.Script(src, { filename: 'src/client.js' }));
});
