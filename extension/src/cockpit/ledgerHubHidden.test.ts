// The cockpit tells whoever waits on it WHY it went away: hidden (still open, in a background tab) or closed (disposed).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { notifyCockpitHidden, onCockpitHidden } from './ledgerHub.js';

test('listeners are told the reason: hidden or closed; no argument means closed', () => {
  const seen: (string | undefined)[] = [];
  const off = onCockpitHidden((reason) => void seen.push(reason));
  notifyCockpitHidden('hidden');
  notifyCockpitHidden('closed');
  notifyCockpitHidden();
  assert.deepEqual(seen, ['hidden', 'closed', 'closed']);
  off();
  notifyCockpitHidden('hidden');
  assert.equal(seen.length, 3);
});
