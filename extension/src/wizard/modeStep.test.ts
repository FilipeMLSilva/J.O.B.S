import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MODE, describeModeRestriction, readModeDefault, writeModeDefault } from './modeStep.js';
import { FakeFsPort } from './fakePorts.js';

test('DEFAULT_MODE is dev, per the Mode gate default', () => {
  assert.equal(DEFAULT_MODE, 'dev');
});

test('describeModeRestriction names what each mode cannot do', () => {
  assert.match(describeModeRestriction('dev'), /cannot: refine or create a user story/);
  assert.match(describeModeRestriction('po'), /cannot: use the coding agent/);
});

test('readModeDefault falls back to dev when nothing was ever written', async () => {
  const fs = new FakeFsPort();
  assert.equal(await readModeDefault(fs, '/store/mode.json'), 'dev');
});

test('writeModeDefault then readModeDefault round-trips po', async () => {
  const fs = new FakeFsPort();
  await writeModeDefault(fs, '/store/mode.json', 'po');
  assert.equal(await readModeDefault(fs, '/store/mode.json'), 'po');
});
