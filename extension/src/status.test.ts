import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatStatusMessage } from './status.js';

test('formatStatusMessage includes the ISO timestamp', () => {
  const fixed = new Date('2026-09-28T12:00:00.000Z');
  const message = formatStatusMessage(fixed);
  assert.equal(message, 'J.O.B.S is alive — sidecar not yet connected (2026-09-28T12:00:00.000Z)');
});

test('formatStatusMessage never mentions network calls', () => {
  const message = formatStatusMessage(new Date());
  assert.ok(!/https?:\/\//.test(message));
});

test('F2b 11c: the status message names the loaded build when it is given one', { timeout: 10_000 }, () => {
  const now = new Date('2026-09-28T12:00:00.000Z');
  const line = 'Loaded build: shipped (the installed extension) 2.4.3, C:/x/dist/jobs.js, built 2026-11-20 08:00';
  assert.match(formatStatusMessage(now, { version: '2.4.3', sidecar: 'ready', build: line }), /Loaded build: shipped/);
  assert.ok(!/Loaded build/.test(formatStatusMessage(now, { version: '2.4.3', sidecar: 'ready' })));
});
