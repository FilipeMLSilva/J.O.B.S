import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cockpitHome, isWelcomeTab } from './placement.js';

test('the cockpit opens in the editor unless the person set sidebar; a contributed default of sidebar does not count', () => {
  assert.equal(cockpitHome(undefined), 'editor');
  assert.equal(cockpitHome({}), 'editor');
  assert.equal(cockpitHome({ globalValue: 'editor' }), 'editor');
  assert.equal(cockpitHome({ globalValue: 'sidebar' }), 'sidebar');
  assert.equal(cockpitHome({ globalValue: 'sidebar', workspaceValue: 'editor' }), 'editor');
  assert.equal(cockpitHome({ globalValue: 'editor', workspaceFolderValue: 'sidebar' }), 'sidebar');
});

test('only the Welcome page is replaced, not a file or webview that happens to be called Welcome', () => {
  assert.equal(isWelcomeTab({ label: 'Welcome', input: undefined }), true);
  assert.equal(isWelcomeTab({ label: 'Welcome', input: { uri: 'file:///Welcome' } }), false);
  assert.equal(isWelcomeTab({ label: 'J.O.B.S', input: undefined }), false);
});
