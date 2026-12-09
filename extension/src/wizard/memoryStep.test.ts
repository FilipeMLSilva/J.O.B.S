import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MEMORY_SETTINGS, writeMemorySettings } from './memoryStep.js';
import { FakeFsPort } from './fakePorts.js';

test('DEFAULT_MEMORY_SETTINGS never records .env or secrets by default', () => {
  assert.ok(DEFAULT_MEMORY_SETTINGS.neverRecordGlobs.includes('**/.env'));
  assert.ok(DEFAULT_MEMORY_SETTINGS.neverRecordGlobs.some((g) => g.includes('secrets')));
});

test('writeMemorySettings persists exactly what was passed', async () => {
  const fs = new FakeFsPort();
  const settings = { ...DEFAULT_MEMORY_SETTINGS, recordChat: false };
  await writeMemorySettings(fs, '/store/memory.json', settings);
  const written = JSON.parse(await fs.readFile('/store/memory.json'));
  assert.equal(written.recordChat, false);
  assert.equal(written.recordFiles, true);
});
