// integration, M4: the sidebar and Settings show "locally built from edited source" when this is the build made
// from edited source, and the exposed state comes from the folder's marker (`isExposedNow()`), not from the setting that
// can lag when VS Code refused to write it.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { LOCAL_BUILD_MARKER, isLocalBuildVersion } from '../expose/core.js';
import { buildSettingsHtml, exposedMarkerHtml, exposedMarkerText } from '../wizard/settingsHtml.js';
import { buildDefs, type SettingState, type SettingsStore } from '../wizard/settingsModel.js';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf8'));
const defs = buildDefs(pkg.contributes.configuration);
const store: SettingsStore = {
  read: (key: string): SettingState => ({ value: key === 'jobs.expose.enabled' ? false : undefined, userSet: false, overridden: false }),
  write: async () => {},
};

test('M4: a version made from edited source is a local build, a shipped one is not', () => {
  assert.ok(isLocalBuildVersion('1.1.1-local.3') && !isLocalBuildVersion('1.1.1'));
});

test('M4: Settings shows the local-build mark, and shows the exposed marker from the folder even when the setting says false', () => {
  assert.match(buildSettingsHtml(defs, store, undefined, { exposed: true, localBuild: true }), new RegExp(`exposed-marker[^>]*>Exposed mechanism: test environment; ${LOCAL_BUILD_MARKER}`));
  assert.ok(!buildSettingsHtml(defs, store, undefined, { exposed: true }).includes(LOCAL_BUILD_MARKER), 'the shipped build: no local-build mark');
  assert.ok(buildSettingsHtml(defs, store, undefined, { exposed: true }).includes('<p class="exposed-marker" role="status">'), 'marker from isExposedNow() although jobs.expose.enabled reads false');
  assert.ok(buildSettingsHtml(defs, store, undefined, { exposed: false, localBuild: true }).includes('<div id="exposed-slot"></div>'), 'not exposed: the slot is empty');
  assert.equal(exposedMarkerText(true), `Exposed mechanism: test environment; ${LOCAL_BUILD_MARKER}`);
  assert.equal(exposedMarkerHtml(false, true), '<div id="exposed-slot"></div>');
});

test('M4: Settings asks isExposedNow(), not the jobs.expose.enabled setting', () => {
  const read = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8');
  assert.match(read('wizard/settingsPanel.ts'), /exposed: isExposedNow\(\)/);
  assert.doesNotMatch(read('extension.ts'), /get<boolean>\('enabled', false\)/);
});
