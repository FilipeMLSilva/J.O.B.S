// Found by the real-window E2E: `J.O.B.S: Show Status` always said "sidecar not yet connected", with the sidecar up and Home
// saying so, and never gave the version its Home card promises.
import '../../src/testEnv';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatStatusMessage } from '../../src/status';

test('with the real state it names the version and says the helper program is running', () => {
  const m = formatStatusMessage(new Date('2026-10-12T10:00:00.000Z'), { version: '1.4.1', sidecar: 'ready' });
  assert.match(m, /J\.O\.B\.S 1\.4\.1 is alive/);
  assert.match(m, /helper program is running/);
  assert.doesNotMatch(m, /not yet connected/);
});

test('a stopped sidecar is said plainly, and live mode is said too', () => {
  assert.match(formatStatusMessage(new Date(), { version: '1.4.1', sidecar: 'stopped' }), /helper program is not running/);
  assert.match(formatStatusMessage(new Date(), { version: '1.4.1', sidecar: 'ready', live: true }), /running from the exposed source/);
});
