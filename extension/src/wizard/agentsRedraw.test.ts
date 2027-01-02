// Item 4: a chat-made per-repo assignment redraws an open Agents screen (the roster map is a file, so no configuration event fires).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentsMapChanged, onAgentsMapChanged } from './agentsRedraw.js';
import { assertWired } from '../testWired.js';

test('a map write reaches every open screen; an unsubscribed one hears nothing; a failing redraw does not fail the write', () => {
  let a = 0;
  let b = 0;
  const offA = onAgentsMapChanged(() => { a += 1; });
  const offThrow = onAgentsMapChanged(() => { throw new Error('webview gone'); });
  const offB = onAgentsMapChanged(() => { b += 1; });
  assert.doesNotThrow(() => agentsMapChanged());
  assert.deepEqual([a, b], [1, 1]);
  offA();
  agentsMapChanged();
  assert.deepEqual([a, b], [1, 2]);
  offB();
  offThrow();
  agentsMapChanged();
  assert.deepEqual([a, b], [1, 2]);
});

test('the wiring: the configurator\'s map write signals, the Agents screen listens, redraws its agents section and unsubscribes on close', () => {
  const wire = readFileSync(join(__dirname, '..', 'lmtools', 'configWire.ts'), 'utf8');
  assertWired(wire, ['serializeMap', 'agentsMapChanged']);
  const panel = readFileSync(join(__dirname, 'agentsPanel.ts'), 'utf8');
  assert.match(panel, /const mapWatch = onAgentsMapChanged\(\(\) => void panel\.webview\.postMessage\(\{ type: 'section', id: 'agents-body'/);
  assertWired(panel, ['onDidDispose', 'mapWatch']);
});
