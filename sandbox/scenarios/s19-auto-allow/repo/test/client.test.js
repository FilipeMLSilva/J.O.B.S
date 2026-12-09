'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

test('src/ does not import request', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'client.js'), 'utf8');
  assert.ok(!/require\(['"]request['"]\)/.test(src));
});

test('package.json does not depend on request', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.ok(!(pkg.dependencies && pkg.dependencies.request));
});
